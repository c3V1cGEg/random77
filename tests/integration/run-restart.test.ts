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
      // The profile is not authorized to reopen automatically: the agent is told to reopen it.
      sessions: [{ session: "s1", profile: "default", state: "closed", reopen: expect.stringContaining("browser_open") }],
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

  it("reopens authorized sessions at their entry URL after restart and attributes events to session roles", async () => {
    const config = testConfig({ profiles: [{ id: "requester", role: "Requester", reopenAfterRestart: true }, { id: "approver", role: "Approver" }] });
    const app1 = await startTestApp(config);
    const a = await connectClient(app1, undefined, { run: false });
    const { run } = await a.call("test_run_start", { name: "Two users", suite: "Restart roles", mode: "autonomous" });
    await a.call("test_run_event", { run, type: "plan", plan: "# Plan", cases: [{ id: "TC-01", title: "Requester and approver" }] });
    expect((await a.call("browser_open", { run, sessionId: "req", profileId: "requester", url: `${fx.url}form.html?token=secret` })).status).toBe("OK");
    expect((await a.call("browser_open", { run, sessionId: "appr", profileId: "approver", url: `${fx.url}index.html` })).status).toBe("OK");
    await a.call("test_run_event", { run, type: "case_start", caseId: "TC-01" });
    expect((await a.call("browser_fill", { run, sessionId: "req", target: { label: "Name" }, value: "Ann" })).status).toBe("OK");
    expect((await a.call("browser_screenshot", { run, sessionId: "appr", name: "approver-home" })).status).toBe("OK");
    expect((await a.call("browser_assert", { run, sessionId: "appr", check: "title", expected: "Fixture Home" })).status).toBe("OK");
    const evs1 = app1.runs.store.events(run);
    expect(evs1.find((e) => e.tool === "browser_fill")).toMatchObject({ sessionId: "req", role: "Requester" });
    expect(evs1.find((e) => e.tool === "browser_screenshot")).toMatchObject({ sessionId: "appr", role: "Approver" });
    expect(evs1.find((e) => e.tool === "browser_assert")).toMatchObject({ sessionId: "appr", role: "Approver" });
    // The persisted association keeps the entry URL without its query.
    expect(app1.runs.store.get(run).sessions.find((s) => s.sessionId === "req")?.entryUrl).toBe(`${fx.url}form.html`);
    await a.call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "PASS" });
    const report = await a.call("test_run_report", { run });
    expect(report.status).toBe("OK");
    const md = (await import("node:fs")).readFileSync(app1.runs.store.runDir(run) + "/report.md", "utf8");
    expect(md).toContain("req (Requester), appr (Approver)");
    await a.close();
    await app1.shutdown();

    const app = await startTestApp(config);
    try {
      const b = await connectClient(app, undefined, { run: false });
      const att = await b.call("test_run_attach", { run });
      expect(att.reconcileRequired).toBe(true);
      expect(att.sessions).toEqual([
        { session: "req", profile: "requester", role: "Requester", state: "reopened", url: `${fx.url}form.html`, title: "Fixture Form", verify: true },
        { session: "appr", profile: "approver", role: "Approver", state: "closed", reopen: expect.stringContaining("browser_open") },
      ]);
      expect(app.sessions.has("req")).toBe(true);
      expect(app.sessions.has("appr")).toBe(false);
      const reopened = app.runs.store.events(run).find((e) => e.type === "session.opened" && e.status === "reopened");
      expect(reopened).toMatchObject({ actor: "server", sessionId: "req", role: "Requester" });
      expect(reopened!.summary).toContain("not yet verified");
      // Reopening does not lift the reconcile block: identity and state must be verified first.
      expect(await b.call("browser_fill", { run, sessionId: "req", target: { label: "Name" }, value: "Bob" })).toMatchObject({ status: "BLOCKED", reason: "RECONCILE_REQUIRED" });
      // A second attach leaves the already-open session alone.
      expect((await b.call("test_run_attach", { run })).sessions[0]).toMatchObject({ session: "req", state: "open" });
      await b.close();
    } finally {
      await app.shutdown();
    }
  });
});
