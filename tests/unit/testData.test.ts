import { afterEach, describe, expect, it } from "vitest";
import { DataError, GENERATOR_VERSION, TestDataProvider } from "../../src/server/replay/data.js";
import { clearSecretValues, redact, SECRET_PLACEHOLDER } from "../../src/server/security/index.js";

const CLOCK = new Date("2026-03-29T00:30:00Z");
const provider = (extra: Partial<ConstructorParameters<typeof TestDataProvider>[0]> = {}) =>
  new TestDataProvider({ seed: "seed-0001", clock: CLOCK, params: { customer: "ACME" }, secretEnv: ["APP_API_KEY", "SHORT"], env: { APP_API_KEY: "k3y-value-123", SHORT: "ab" }, ...extra });
const noVars = () => undefined;

describe("TestDataProvider", () => {
  afterEach(() => clearSecretValues());

  it("keeps literals, including boundary and negative values, exactly as written", () => {
    const p = provider();
    for (const v of ["0", "-1", "1001", "", " padded ", "1e309", "<script>"]) expect(p.resolve({ literal: v }, "s1", noVars)).toEqual({ value: v, sensitive: false });
    expect(p.data().values).toEqual([]);
  });

  it("resolves parameters, variables and concatenations; missing ones are errors", () => {
    const p = provider();
    expect(p.resolve({ param: "customer" }, "s1", noVars).value).toBe("ACME");
    expect(p.resolve({ var: "orderId" }, "s1", (n) => (n === "orderId" ? "ORD-7" : undefined)).value).toBe("ORD-7");
    expect(p.resolve({ concat: [{ literal: "Order " }, { param: "customer" }] }, "s1", noVars).value).toBe("Order ACME");
    expect(() => p.resolve({ param: "other" }, "s1", noVars)).toThrow(expect.objectContaining({ code: "PARAM_MISSING" }));
    expect(() => p.resolve({ var: "orderId" }, "s1", noVars)).toThrow(expect.objectContaining({ code: "VAR_MISSING" }));
  });

  it("generates names, email addresses and IDs that carry the run namespace and are unique within the run", () => {
    const p = provider({ emailDomain: "qa.example.test" });
    const ns = p.namespace;
    expect(ns).toMatch(/^[a-z0-9]{6}$/);
    const text = p.generate({ kind: "text", prefix: "Customer" }, "s1");
    expect(text).toMatch(new RegExp(`^Customer ${ns}-[a-z0-9]{6}$`));
    const email = p.generate({ kind: "email", prefix: "Req User", length: 8 }, "s2");
    expect(email).toMatch(new RegExp(`^requser\\.${ns}\\.[a-z0-9]{8}@qa\\.example\\.test$`));
    const id = p.generate({ kind: "id", prefix: "PO-" }, "s3");
    expect(id).toMatch(new RegExp(`^PO-${ns.toUpperCase()}[A-Z2-9]{6}$`));
    const many = new Set(Array.from({ length: 200 }, () => p.generate({ kind: "id" }, "s4")));
    expect(many.size).toBe(200);
    expect(p.data().values.slice(0, 3)).toEqual([
      { stepId: "s1", rule: "text", value: text },
      { stepId: "s2", rule: "email", value: email },
      { stepId: "s3", rule: "id", value: id },
    ]);
    expect(p.data()).toMatchObject({ generatorVersion: GENERATOR_VERSION, seed: "seed-0001", clock: CLOCK.toISOString(), namespace: ns });
  });

  it("generates numbers within the range and retries collisions within a bound", () => {
    const p = provider();
    const seen = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const n = Number(p.generate({ kind: "number", min: 10, max: 14 }, "s1"));
      expect(n).toBeGreaterThanOrEqual(10);
      expect(n).toBeLessThanOrEqual(14);
      seen.add(String(n));
    }
    expect(seen.size).toBe(5);
    expect(() => p.generate({ kind: "number", min: 10, max: 14 }, "s1")).toThrow(expect.objectContaining({ code: "NOT_UNIQUE" }));
  });

  it("never repeats a value to avoid from earlier replays", () => {
    const first = provider().generate({ kind: "id" }, "s1");
    const p = provider({ avoid: [first] });
    expect(p.generate({ kind: "id" }, "s1")).not.toBe(first);
    expect(() => provider({ avoid: ["10", "11", "12", "13", "14"] }).generate({ kind: "number", min: 10, max: 14 }, "s1")).toThrow(expect.objectContaining({ code: "NOT_UNIQUE" }));
  });

  it("computes relative dates from the reference clock's day in an explicit time zone", () => {
    const p = provider();
    // 00:30 UTC on 29 March is still 28 March in Los Angeles and already 29 March in Berlin.
    expect(p.generate({ kind: "date", timeZone: "Europe/Berlin" }, "d1")).toBe("2026-03-29");
    expect(p.generate({ kind: "date", timeZone: "America/Los_Angeles" }, "d2")).toBe("2026-03-28");
    expect(p.generate({ kind: "date", offsetDays: 3, timeZone: "Europe/Berlin", format: "dmy" }, "d3")).toBe("01/04/2026");
    expect(p.generate({ kind: "date", offsetDays: -29, format: "mdy" }, "d4")).toBe("02/28/2026");
    expect(p.data().values.find((v) => v.stepId === "d3")).toEqual({ stepId: "d3", rule: "date", value: "01/04/2026", detail: "+3d Europe/Berlin dmy" });
    expect(() => p.generate({ kind: "date", timeZone: "Mars/Olympus" }, "d5")).toThrow(DataError);
  });

  it("reproduces the same values from the same seed and clock, and different ones from another seed", () => {
    const run = (seed: string) => {
      const p = provider({ seed });
      return [p.generate({ kind: "text" }, "a"), p.generate({ kind: "email" }, "b"), p.generate({ kind: "id" }, "c"), p.generate({ kind: "number" }, "d"), p.generate({ kind: "date", offsetDays: 1 }, "e")];
    };
    expect(run("seed-0001")).toEqual(run("seed-0001"));
    expect(run("seed-0002").slice(0, 4)).not.toEqual(run("seed-0001").slice(0, 4));
    const fresh = new TestDataProvider({ params: {}, secretEnv: [] });
    expect(fresh.seed).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(fresh.namespace).not.toBe(new TestDataProvider({ params: {}, secretEnv: [] }).namespace);
  });

  it("reads secrets only from allowed environment variables, never records them, and redacts them everywhere", () => {
    const p = provider();
    expect(() => p.resolve({ secret: "HOME" }, "s1", noVars)).toThrow(expect.objectContaining({ code: "SECRET_NOT_ALLOWED" }));
    expect(() => provider({ env: {} }).resolve({ secret: "APP_API_KEY" }, "s1", noVars)).toThrow(expect.objectContaining({ code: "SECRET_MISSING" }));
    expect(() => p.resolve({ secret: "SHORT" }, "s1", noVars)).toThrow(expect.objectContaining({ code: "SECRET_TOO_SHORT" }));
    expect(redact("value k3y-value-123 here")).toBe("value k3y-value-123 here");
    const r = p.resolve({ concat: [{ literal: "key=" }, { secret: "APP_API_KEY" }] }, "s1", noVars);
    expect(r).toEqual({ value: "key=k3y-value-123", sensitive: true });
    expect(redact("value k3y-value-123 here")).toBe(`value ${SECRET_PLACEHOLDER} here`);
    expect(JSON.stringify(p.data())).not.toContain("k3y-value-123");
  });
});
