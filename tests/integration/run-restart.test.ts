import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("restart recovery and resumption", () => {
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let app2: App | undefined;
  beforeAll(async () => {
    fx = await startFixtureServer();
  });
  afterAll(async () => {
    await app2?.shutdown();
    await fx.close();
  });

  it("resumes a selected unfinished run after restart without duplicating completed steps", async () => {
    const config = testConfig();
    const app1 = await startTestApp(config);
    const a = await connectClient(app1, undefined, { run: false });
    const done = (await a.call("test_run_start", { name: "Done", suite: "Restart", mode: "autonomous" })).run;
    await a.call("test_run_finish", { run: done, outcome: "ok" });
    const { run, suite } = await a.call("test_run_start", { name: "Resume me", suite: "Restart", mode: "autonomous" });
    await a.call("test_run_event", { run, type: "plan", plan: "# Plan", cases: [{ id: "TC-01", title: "Fill" }, { id: "TC-02", title: "Submit" }] });
    expect((await a.call("browser_open", { run, sessionId: "s1", profileId: "default", url: `${fx.url}form.html` })).status).toBe("OK");
    await a.call("test_run_event", { run, type: "case_start", caseId: "TC-01" });
    expect((await a.call("browser_fill", { run, sessionId: "s1", target: { label: "Name" }, value: "Ann" })).status).toBe("OK");
    await a.call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "PASS" });
    await a.call("test_run_event", { run, type: "case_start", caseId: "TC-02" });
    // An action whose outcome is unknown (e.g. a timed-out submit) is recorded as uncertain.
    app1.runs.recordTool(run, { tool: "browser_click", op: "op_uncertain1", kind: "mutation", status: "UNCERTAIN", summary: "click Submit: UNCERTAIN", sessionId: "s1", error: "operation exceeded 60000 ms" });
    const lastSeqBefore = app1.runs.store.get(run).lastSeq;
    await a.close();
    await app1.shutdown();

    app2 = await startTestApp(config);
    const b = await connectClient(app2, undefined, { run: false });
    const list = await b.call("test_run_list", {});
    expect(list.runs.map((r: { run: string }) => r.run)).toEqual([run]);
    expect(list.runs[0]).toMatchObject({ lifecycle: "interrupted", resumable: true, suiteId: suite.id });
    expect((await b.call("test_run_list", { filter: "all" })).runs).toHaveLength(2);
    expect((await b.call("test_run_attach", { run: done })).code).toBe("RUN_TERMINAL");

    const att = await b.call("test_run_attach", { run });
    expect(att).toMatchObject({
      status: "OK",
      lifecycle: "active",
      counts: { PASS: 1, NOT_RUN: 1 },
      currentCase: "TC-02",
      outstandingCases: ["TC-02"],
      sessions: [{ sessionId: "s1", profileId: "default" }],
      uncertain: [{ op: "op_uncertain1", tool: "browser_click" }],
      reconcileRequired: true,
    });
    expect(att.lastSeq).toBeGreaterThan(lastSeqBefore);

    // Live browser state did not survive: mutations are blocked until reconciled; reopening and observing is allowed.
    expect(await b.call("browser_fill", { run, sessionId: "s1", target: { label: "Name" }, value: "Bob" })).toMatchObject({ status: "BLOCKED", reason: "RECONCILE_REQUIRED" });
    expect((await b.call("browser_open", { run, sessionId: "s1", profileId: "default", url: `${fx.url}form.html` })).status).toBe("OK");
    expect((await b.call("browser_snapshot", { run, sessionId: "s1" })).status).toBe("OK");
    const rec = await b.call("test_run_event", { run, type: "reconcile", summary: "Form is empty after restart; submit did not persist, TC-02 restarts from filling the form" });
    expect(rec).toMatchObject({ status: "OK", reconcileRequired: false });
    expect((await b.call("browser_fill", { run, sessionId: "s1", target: { label: "Name" }, value: "Bob" })).status).toBe("OK");

    const evs = app2.runs.store.events(run);
    expect(evs.filter((e) => e.type === "case.result" && e.caseId === "TC-01")).toHaveLength(1);
    expect(evs.filter((e) => e.tool === "browser_fill").map((e) => [e.caseId, e.status])).toEqual([["TC-01", "OK"], ["TC-02", "BLOCKED:RECONCILE_REQUIRED"], ["TC-02", "OK"]]);
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i + 1));
    expect(evs.some((e) => e.type === "run.interrupted" && e.summary.includes("restarted"))).toBe(true);
    expect(evs.some((e) => e.type === "reconciled")).toBe(true);
    await b.call("browser_close", { sessionId: "s1" });
    await b.close();
  });
});
