import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import type { AppConfig } from "../../src/server/config/index.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/** A replay interrupted by an application restart continues only after a human reconciled, and never retries. */
describe("replay interruption and recovery", () => {
  let fx: FixtureServer;
  const apps: App[] = [];
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const until = async (cond: () => boolean, ms = 10_000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error("condition not reached");
      await delay(20);
    }
  };
  const boot = async (config: AppConfig) => {
    const app = await startTestApp(config);
    apps.push(app);
    return app;
  };
  const scenario = async (app: App, cases: unknown[], variables: unknown[] = []) => {
    const c = await connectClient(app);
    const suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
    const doc = { schemaVersion: 1, title: "Recovery", environment: { origins: [fx.origin] }, roles: [{ id: "main", profileId: "default" }], variables, cases };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    app.scenarios.approve(r.meta.id, 1, "lead");
    return r.meta.id;
  };
  const reconcile = async (app: App, runId: string, summary: string) => {
    const r = await fetch(`${app.url}api/runs/${runId}/reconcile`, {
      method: "POST",
      headers: { Cookie: `bt_ui=${encodeURIComponent(app.uiSecret)}`, "Content-Type": "application/json", "x-ui-token": app.uiSecret },
      body: JSON.stringify({ summary }),
    });
    return r.status;
  };

  beforeAll(async () => {
    fx = await startFixtureServer();
  });
  afterAll(async () => {
    for (const a of apps) await a.shutdown();
    await fx.close();
  });

  it("a restart mid-replay: the replay is interrupted, resumes only after reconciliation, keeps finished cases, variables and data", async () => {
    const config = testConfig();
    const app1 = await boot(config);
    const page = (p: string) => ({ literal: `${fx.url}approval/${p}` });
    const scenarioId = await scenario(
      app1,
      [
        {
          id: "TC-01",
          title: "Submit a request",
          steps: [
            { id: "a1", op: "navigate", url: page("new.html") },
            { id: "a2", op: "fill", target: { label: "Title" }, value: { generate: { kind: "text", prefix: "Restart" } } },
            { id: "a3", op: "fill", target: { label: "Amount" }, value: { literal: "7" } },
            { id: "a4", op: "click", target: { role: "button", name: "Submit request" } },
            { id: "a5", op: "capture", name: "requestId", source: "text", target: { testId: "created" }, pattern: "Request (REQ-\\d+) created", type: "id" },
          ],
        },
        { id: "TC-02", title: "Manual step", steps: [{ id: "cp", op: "checkpoint", instruction: "Look at the request", expectedState: "It is there" }] },
        {
          id: "TC-03",
          title: "Check the request",
          steps: [
            { id: "c1", op: "navigate", url: { concat: [page("request.html?id="), { var: "requestId" }] } },
            { id: "c2", op: "assert", check: "exactText", target: { testId: "status" }, expected: { literal: "pending" } },
            { id: "c3", op: "navigate", url: page("new.html") },
            { id: "c4", op: "fill", target: { label: "Title" }, value: { generate: { kind: "text", prefix: "Restart" } } },
          ],
        },
      ],
      [{ name: "requestId", type: "id" }],
    );
    const h = await app1.replays.start({ scenarioId });
    await until(() => app1.replays.checkpoints.waiting(h.runId) === "cp");
    const before = app1.runs.store.get(h.runId).replay!;
    expect(before.position).toEqual({ caseId: "TC-02", stepId: "cp" });
    expect(before.vars!.requestId).toMatchObject({ value: expect.stringMatching(/^REQ-\d+$/), role: "main", stepId: "a5" });
    await app1.shutdown();
    await h.done;

    const app2 = await boot(config);
    const rec = app2.runs.store.get(h.runId);
    expect(rec.lifecycle).toBe("interrupted");
    expect(rec.reconcileRequired).toBe(true);
    expect(rec.uncertain).toEqual([]);
    expect(rec.replay!.interrupted).toMatchObject({ caseId: "TC-02", stepId: "cp", uncertain: false });
    expect(rec.replay!.checkpoint).toBeUndefined();
    expect(rec.cases.map((c) => c.result)).toEqual(["PASS", "NOT_RUN", "NOT_RUN"]);
    expect(app2.runs.store.events(h.runId, { types: ["checkpoint"] }).map((e) => e.status)).toEqual(["waiting", "interrupted"]);

    // Not before a human reconciled the state.
    await expect(app2.replays.resume(h.runId)).rejects.toMatchObject({ code: "RECONCILE_REQUIRED" });
    expect(await reconcile(app2, h.runId, "Request is in the inbox; the manual check was not done")).toBe(200);
    const r2 = await app2.replays.resume(h.runId);
    await expect(app2.replays.resume(h.runId)).rejects.toMatchObject({ code: "NOT_RESUMABLE" });
    const fin = await r2.done;
    expect(fin.lifecycle).toBe("completed");
    expect(fin.cases.map((c) => c.result)).toEqual(["PASS", "BLOCKED", "PASS"]);
    expect(fin.cases[1]!.note).toMatch(/interrupted by an application restart at step cp; the case is not retried/);
    expect(fin.replay!.interrupted).toBeUndefined();
    const evs = app2.runs.store.events(h.runId);
    // Finished steps ran once; the variable captured before the restart was used after it.
    for (const id of ["a1", "a2", "a3", "a4", "a5", "c1", "c2", "c4"]) expect(evs.filter((e) => e.tool && e.stepId === id && e.status === "OK")).toHaveLength(1);
    expect(evs.filter((e) => e.type === "checkpoint").map((e) => e.status)).toEqual(["waiting", "interrupted"]);
    // Same seed and clock; values generated before the restart are kept and never repeated.
    const data = fin.replay!.data!;
    expect(data.seed).toBe(before.data!.seed);
    expect(data.clock).toBe(before.data!.clock);
    expect(data.values.map((v) => v.stepId)).toEqual(["a2", "c4"]);
    expect(new Set(data.values.map((v) => v.value)).size).toBe(2);
    expect(data.values[0]).toEqual(before.data!.values[0]);
  });

  it("a crash during a mutation: the operation is uncertain, never retried, and the replay continues with the next case", async () => {
    const config = testConfig({ timeouts: { navigationMs: 30_000, operationMs: 1500 } });
    const app1 = await boot(config);
    const scenarioId = await scenario(app1, [
      {
        id: "TC-01",
        title: "Slow submit",
        steps: [
          { id: "s1", op: "navigate", url: { literal: `${fx.url}form.html` } },
          { id: "s2", op: "navigate", url: { literal: `${fx.url}slow-page?ms=15000` } },
          { id: "s3", op: "fill", target: { label: "Name" }, value: { literal: "never" } },
        ],
      },
      { id: "TC-02", title: "Next", steps: [{ id: "t1", op: "navigate", url: { literal: `${fx.url}form.html` } }, { id: "t2", op: "fill", target: { label: "Name" }, value: { literal: "Ada" } }] },
    ]);
    const h = await app1.replays.start({ scenarioId });
    await until(() => app1.runs.store.get(h.runId).replay?.position?.stepId === "s2");
    await delay(200);
    await app1.shutdown();
    await h.done;

    const app2 = await boot(config);
    const rec = app2.runs.store.get(h.runId);
    expect(rec.lifecycle).toBe("interrupted");
    expect(rec.replay!.interrupted).toMatchObject({ caseId: "TC-01", stepId: "s2", uncertain: true });
    expect(rec.uncertain).toEqual([expect.objectContaining({ operationId: "replay:TC-01:s2", tool: "replay navigate", reason: expect.stringContaining("outcome is unknown") })]);
    expect(app2.runs.store.events(h.runId).some((e) => e.type === "uncertain" && e.stepId === "s2" && /never retried automatically/.test(e.summary))).toBe(true);
    // A second start does not record the interruption again.
    const n = app2.runs.store.events(h.runId).length;
    app2.replays.recover();
    expect(app2.runs.store.events(h.runId)).toHaveLength(n);

    await expect(app2.replays.resume(h.runId)).rejects.toThrow(/replay:TC-01:s2/);
    expect(await reconcile(app2, h.runId, "The slow page did not load; nothing was submitted")).toBe(200);
    const fin = await (await app2.replays.resume(h.runId)).done;
    expect(fin.cases.map((c) => c.result)).toEqual(["BLOCKED", "PASS"]);
    expect(fin.cases[0]!.note).toMatch(/step s2 with an unknown outcome; the case is not retried/);
    const evs = app2.runs.store.events(h.runId);
    const s2 = evs.filter((e) => e.tool && e.stepId === "s2");
    // The step in flight at the crash was not run again after the restart, and the rest of its case never ran.
    expect(s2.every((e) => e.seq < evs.find((x) => x.type === "run.resumed")!.seq)).toBe(true);
    expect(evs.some((e) => e.tool && e.stepId === "s3")).toBe(false);
    expect(evs.filter((e) => e.tool && e.stepId === "t2").map((e) => e.status)).toEqual(["OK"]);
  });

  it("refuses to resume a replay that was not interrupted", async () => {
    const app = apps.at(-1)!;
    const c = await connectClient(app);
    await expect(app.replays.resume(c.run)).rejects.toMatchObject({ code: "NOT_RESUMABLE" });
    await expect(app.replays.resume("nope")).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
    await c.close();
  });
});
