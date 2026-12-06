import { afterEach, describe, expect, it } from "vitest";
import { Vault, VaultError, jwtClaims, valueForms } from "../../src/server/api/auth/vault.js";
import { clearSecretValues, isSecretRegistered, registerSecretValue, scrubSecrets } from "../../src/server/security/index.js";

const O = "https://api.test.example";
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${b64('{"alg":"none"}')}.${b64(JSON.stringify(claims))}.sig`;

describe("vault", () => {
  afterEach(() => clearSecretValues());

  it("registers the value with its base64, base64url and URL-encoded forms, and basic user:password", () => {
    const v = new Vault();
    v.put(O, "approver", { kind: "basic", user: "ann", value: "pa ss/word+1" });
    for (const f of valueForms("pa ss/word+1")) expect(isSecretRegistered(f)).toBe(true);
    expect(isSecretRegistered(Buffer.from("ann:pa ss/word+1").toString("base64"))).toBe(true);
    expect(scrubSecrets(`Authorization: Basic ${Buffer.from("ann:pa ss/word+1").toString("base64")}`)).not.toContain(Buffer.from("ann:pa ss/word+1").toString("base64"));
    expect(scrubSecrets("q=pa%20ss%2Fword%2B1")).toBe("q=[REDACTED_SECRET]");
  });

  it("shows state, expiry and only the allowed claims; expiry from the JWT", () => {
    let now = 1_000_000;
    const v = new Vault(() => now);
    expect(v.status(O, "approver")).toEqual({ state: "missing" });
    const token = jwt({ sub: "u1", preferred_username: "approver01", scope: "orders", email: "a@x.test", secret_thing: "no", exp: 2000 });
    const st = v.put(O, "approver", { kind: "bearer", value: token });
    expect(st).toEqual({ state: "valid", expiresAt: new Date(2_000_000).toISOString(), claims: { sub: "u1", preferred_username: "approver01", email: "a@x.test", scope: "orders" } });
    expect(JSON.stringify(st)).not.toContain(token);
    expect(v.credential(O, "approver")?.value).toBe(token);
    expect(v.expiresIn("https://API.test.example:443", "approver")).toBe(1_000_000);
    now = 2_000_000;
    expect(v.status(O, "approver").state).toBe("expired");
    expect(v.credential(O, "approver")).toBeUndefined();
    expect(jwtClaims("not.a.jwt")).toBeUndefined();
  });

  it("acquiring and failed; failed drops the value", () => {
    const v = new Vault();
    v.mark(O, "a", "acquiring");
    expect(v.status(O, "a").state).toBe("acquiring");
    v.put(O, "a", { kind: "apiKey", value: "key-ABCDEF" });
    expect(v.status(O, "a").state).toBe("valid");
    v.mark(O, "a", "failed", "401 from the check");
    expect(v.status(O, "a")).toEqual({ state: "failed", error: "401 from the check" });
    expect(isSecretRegistered("key-ABCDEF")).toBe(false);
  });

  it("forget removes the value and its registration; a replaced value is released", () => {
    const v = new Vault();
    v.put(O, "a", { kind: "bearer", value: "tok-OLD-111", refreshToken: "ref-222-xyz" });
    v.put(O, "a", { kind: "bearer", value: "tok-NEW-333" });
    expect(isSecretRegistered("tok-OLD-111")).toBe(false);
    expect(isSecretRegistered("ref-222-xyz")).toBe(false);
    expect(isSecretRegistered("tok-NEW-333")).toBe(true);
    expect(v.forget(O, "a")).toBe(true);
    expect(v.status(O, "a").state).toBe("missing");
    expect(isSecretRegistered("tok-NEW-333")).toBe(false);
    expect(scrubSecrets("tok-NEW-333")).toBe("tok-NEW-333");
  });

  it("a value another holder registered stays scrubbed after forget", () => {
    const v = new Vault();
    const release = registerSecretValue("shared-VALUE-9");
    v.put(O, "a", { kind: "bearer", value: "shared-VALUE-9" });
    v.forget(O, "a");
    expect(isSecretRegistered("shared-VALUE-9")).toBe(true);
    release();
    expect(isSecretRegistered("shared-VALUE-9")).toBe(false);
  });

  it("endRun removes the run's sealed variables and run-scoped credentials, not the others", () => {
    const v = new Vault();
    expect(v.seal("r1", "loginToken", "sealed-TOKEN-1")).toEqual({ name: "loginToken", sealed: true });
    v.seal("r2", "other", "sealed-TOKEN-2");
    v.put(O, "runScoped", { kind: "bearer", value: "run-CRED-1", runId: "r1" });
    v.put(O, "shared", { kind: "bearer", value: "shared-CRED-1" });
    expect(v.isSealed("r1", "loginToken")).toBe(true);
    expect(v.sealedNames("r1")).toEqual(["loginToken"]);
    v.endRun("r1");
    expect(v.sealedValue("r1", "loginToken")).toBeUndefined();
    expect(isSecretRegistered("sealed-TOKEN-1")).toBe(false);
    expect(v.status(O, "runScoped").state).toBe("missing");
    expect(isSecretRegistered("run-CRED-1")).toBe(false);
    expect(v.sealedValue("r2", "other")).toBe("sealed-TOKEN-2");
    expect(v.status(O, "shared").state).toBe("valid");
    v.clear();
    expect(isSecretRegistered("shared-CRED-1")).toBe(false);
    expect(isSecretRegistered("sealed-TOKEN-2")).toBe(false);
  });

  it("refuses short values and bad origins", () => {
    const v = new Vault();
    expect(() => v.put(O, "a", { kind: "apiKey", value: "abc" })).toThrow(VaultError);
    expect(() => v.seal("r", "x", "12")).toThrow(VaultError);
    expect(() => v.status("not an origin", "a")).toThrow(VaultError);
  });
});
