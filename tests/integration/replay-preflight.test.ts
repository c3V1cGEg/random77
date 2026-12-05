import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import type { PreflightResult } from "../../src/shared/preflight.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";

const ORIGIN = "http://127.0.0.1:9";
const PROD = "https://prod.example.test";

describe("replay preflight", () => {
  let app: App;
  let suiteId: string;

  beforeAll(async () => {
    process.env.BT_PF_SECRET = "long-enough-secret";
    process.env.BT_PF_SHORT = "abc";
    app = await startTestApp(
      testConfig({
        profiles: [{ id: "a" }, { id: "b" }, { id: "c" }],
        browser: { maxSessions: 2 },
        policy: { allowedDomains: ["127.0.0.1", "localhost", "prod.example.test"], productionDomains: ["prod.example.test"] },
        replay: { secretEnv: ["BT_PF_SECRET", "BT_PF_SHORT", "BT_PF_UNSET"] },
      }),
    );
    const c = await connectClient(app);
    suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
  });
  afterAll(async () => {
    delete process.env.BT_PF_SECRET;
    delete process.env.BT_PF_SHORT;
    await app.shutdown();
  });

  type Doc = Record<string, unknown>;
  const readOnly = (over: Doc = {}): Doc => ({
    schemaVersion: 1,
    title: "Read only",
    environment: { origins: [ORIGIN] },
    roles: [{ id: "main", profileId: "a" }],
    cases: [
      {
        id: "TC-01",
        title: "Look",
        steps: [
          { id: "s1", op: "navigate", url: { literal: `${ORIGIN}/form.html` } },
          { id: "s2", op: "assert", check: "title", expected: { literal: "Fixture Form" } },
        ],
      },
    ],
    ...over,
  });
  const fill = (value: unknown) => ({ id: "s3", op: "fill", target: { label: "Name" }, value });
  const withSteps = (over: Doc, ...steps: Doc[]): Doc => {
    const d = readOnly(over);
    (d.cases as { steps: Doc[] }[])[0]!.steps.push(...steps);
    return d;
  };
  const approved = (doc: Doc): string => {
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    app.scenarios.approve(r.meta.id, 1, "lead");
    return r.meta.id;
  };
  const failed = (pf: PreflightResult) => Object.fromEntries(pf.checks.filter((c) => c.status !== "pass").map((c) => [c.id, c.status]));

  it("passes a clean scenario and reports what the replay would do", () => {
    const id = approved(withSteps({ params: [{ name: "who", default: "Bob" }], cleanup: { policy: "best_effort", steps: [{ id: "c1", op: "click", target: { role: "button", name: "Reset" } }] } }, fill({ concat: [{ param: "who" }, { generate: { kind: "text" } }] }), { id: "s4", op: "checkpoint", instruction: "Look at the form", expectedState: "Form shown" }));
    const pf = app.replays.preflight({ scenarioId: id, params: { who: "Ada" } });
    expect(failed(pf)).toEqual({});
    expect(pf).toMatchObject({
      ok: true,
      revision: 1,
      suiteId,
      environment: { origins: [ORIGIN], production: [] },
      roles: [{ id: "main", profileId: "a", available: true }],
      params: [{ name: "who", required: true, source: "given", value: "Ada" }],
      data: { generated: [{ stepId: "s3", kind: "text" }], secrets: [] },
      checkpoints: [{ stepId: "s4", instruction: "Look at the form", expectedState: "Form shown" }],
      cleanup: { policy: "best_effort", steps: 1 },
      mutatingSteps: 2,
      gaps: [],
    });
    expect(pf.checks.map((c) => c.id)).toEqual(["scenario", "approval", "gaps", "params", "environment", "production", "roles", "secrets", "data", "cleanup", "suite", "busy"]);
  });

  it("refuses an unknown scenario, an unapproved revision and open gaps", async () => {
    expect(failed(app.replays.preflight({ scenarioId: "sc_missing00" }))).toEqual({ scenario: "fail" });
    const draft = app.scenarios.create(suiteId, { doc: withSteps({}, { id: "s3", op: "click", target: { ref: "e12" } }), createdBy: "lead" });
    expect(draft.revision.gaps.length).toBeGreaterThan(0);
    const pf = app.replays.preflight({ scenarioId: draft.meta.id });
    expect(failed(pf)).toEqual({ approval: "fail", gaps: "fail", cleanup: "warn" });
    expect(pf.gaps[0]).toMatchObject({ code: "REF_TARGET" });
    await expect(app.replays.start({ scenarioId: draft.meta.id })).rejects.toMatchObject({ code: "NOT_APPROVED", preflight: { ok: false } });
  });

  it("refuses missing and unknown parameters", async () => {
    const id = approved(readOnly({ params: [{ name: "who" }, { name: "opt", required: false }] }));
    const pf = app.replays.preflight({ scenarioId: id, params: { nope: "x" } });
    expect(failed(pf)).toEqual({ params: "fail" });
    expect(pf.checks.find((c) => c.id === "params")!.message).toMatch(/unknown parameter\(s\): nope; missing parameter who/);
    expect(pf.params).toEqual([
      { name: "who", required: true, source: "missing" },
      { name: "opt", required: false, source: "missing" },
    ]);
    await expect(app.replays.start({ scenarioId: id })).rejects.toMatchObject({ code: "MISSING_PARAMS" });
  });

  it("refuses origins outside the allowed domains and data changes on production", () => {
    expect(failed(app.replays.preflight({ scenarioId: approved(readOnly({ environment: { origins: [ORIGIN, "https://example.org"] } })) }))).toEqual({ environment: "fail" });
    const prodRead = readOnly({ environment: { origins: [PROD] } });
    (prodRead.cases as { steps: Doc[] }[])[0]!.steps[0]!.url = { literal: `${PROD}/` };
    expect(failed(app.replays.preflight({ scenarioId: approved(prodRead) }))).toEqual({ production: "warn" });
    const prodWrite = withSteps({ environment: { origins: [PROD] } }, fill({ literal: "x" }));
    (prodWrite.cases as { steps: Doc[] }[])[0]!.steps[0]!.url = { literal: `${PROD}/` };
    const pf = app.replays.preflight({ scenarioId: approved(prodWrite) });
    expect(failed(pf)).toEqual({ production: "fail", cleanup: "warn" });
    expect(pf.environment.production).toEqual([PROD]);
  });

  it("refuses unknown, shared, busy and too many profiles", () => {
    const roles = (r: { id: string; profileId: string }[]) => app.replays.preflight({ scenarioId: approved(readOnly({ roles: r })) });
    let pf = roles([{ id: "main", profileId: "zz" }]);
    expect(failed(pf)).toEqual({ roles: "fail" });
    expect(pf.roles[0]).toMatchObject({ available: false, note: "profile zz is not configured" });
    pf = roles([
      { id: "main", profileId: "a" },
      { id: "other", profileId: "a" },
    ]);
    expect(pf.checks.find((c) => c.id === "roles")).toMatchObject({ status: "fail", message: expect.stringMatching(/each role needs its own profile/) });
    pf = roles([
      { id: "main", profileId: "a" },
      { id: "x", profileId: "b" },
      { id: "y", profileId: "c" },
    ]);
    expect(pf.checks.find((c) => c.id === "roles")).toMatchObject({ status: "fail", message: "3 new session(s) needed but 0 of 2 are open" });
    const dir = app.config.profiles.find((p) => p.id === "a")!.dir;
    app.sessions.locks.acquire("a", dir, "intruder");
    try {
      pf = roles([{ id: "main", profileId: "a" }]);
      expect(pf.roles[0]).toMatchObject({ available: false, note: "profile a is in use by session intruder" });
    } finally {
      app.sessions.locks.release("a");
    }
  });

  it("refuses secrets that are not allowed, not set or too short, without showing values", () => {
    const sec = (name: string) => app.replays.preflight({ scenarioId: approved(withSteps({}, fill({ secret: name }))) });
    expect(failed(sec("BT_PF_SECRET"))).toEqual({ cleanup: "warn" });
    expect(sec("BT_PF_SECRET").data.secrets).toEqual(["BT_PF_SECRET"]);
    expect(JSON.stringify(sec("BT_PF_SECRET"))).not.toContain("long-enough-secret");
    expect(sec("HOME").checks.find((c) => c.id === "secrets")).toMatchObject({ status: "fail", message: "secret HOME is not listed in replay.secretEnv" });
    expect(sec("BT_PF_UNSET").checks.find((c) => c.id === "secrets")).toMatchObject({ status: "fail", message: "environment variable BT_PF_UNSET is not set" });
    expect(sec("BT_PF_SHORT").checks.find((c) => c.id === "secrets")).toMatchObject({ status: "fail", message: expect.stringMatching(/shorter than 4/) });
  });

  it("refuses a scenario whose suite no longer exists", async () => {
    const id = approved(readOnly());
    const store = app.runs.store;
    const original = store.listSuites.bind(store);
    store.listSuites = () => original().filter((s) => s.id !== suiteId);
    try {
      expect(failed(app.replays.preflight({ scenarioId: id }))).toEqual({ suite: "fail" });
      await expect(app.replays.start({ scenarioId: id })).rejects.toMatchObject({ code: "SUITE_NOT_FOUND" });
    } finally {
      store.listSuites = original;
    }
  });

  it("refuses invalid data settings and a busy server; MCP and HTTP give the same result", async () => {
    const id = approved(readOnly());
    expect(failed(app.replays.preflight({ scenarioId: id, data: { seed: "short" } }))).toEqual({ data: "fail" });
    expect(failed(app.replays.preflight({ scenarioId: id, data: { seed: "seed-0001", clock: "never" } }))).toEqual({ data: "fail" });
    await expect(app.replays.start({ scenarioId: id, data: { seed: "x" } })).rejects.toMatchObject({ code: "INVALID_DATA" });

    const other = await connectClient(app);
    try {
      expect(failed(app.replays.preflight({ scenarioId: id }))).toEqual({ busy: "fail" });
      const mcp = await other.call("scenario_preflight", { scenario: id });
      expect(mcp).toMatchObject({ status: "OK", ready: false, preflight: { ok: false, checks: expect.arrayContaining([expect.objectContaining({ id: "busy", status: "fail" })]) } });
    } finally {
      await other.call("test_run_finish", { run: other.run });
      await other.close();
    }

    const url = `${app.url}api/scenarios/${id}/preflight`;
    const headers = { Cookie: `bt_ui=${encodeURIComponent(app.uiSecret)}`, "Content-Type": "application/json" };
    expect((await fetch(url, { method: "POST", headers, body: "{}" })).status).toBe(403);
    const res = await fetch(url, { method: "POST", headers: { ...headers, "x-ui-token": app.uiSecret }, body: JSON.stringify({ params: {} }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { preflight: PreflightResult };
    expect(body.preflight).toEqual(app.replays.preflight({ scenarioId: id }));
    expect(body.preflight.ok).toBe(true);
    const bad = await fetch(`${app.url}api/scenarios/sc_missing00/preflight`, { method: "POST", headers: { ...headers, "x-ui-token": app.uiSecret }, body: "{}" });
    expect(bad.status).toBe(404);
  });
});
