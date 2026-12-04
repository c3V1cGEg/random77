import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("run-coordination tools", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("start → plan → cases → browser events → finish", async () => {
    const st = await c.call("test_run_start", { name: "Form checks", suite: "Forms", mode: "autonomous", strategies: ["happy-path"] });
    expect(st).toMatchObject({ status: "OK", suite: { name: "Forms" }, plan: { state: "none", revision: 0 } });
    expect(st.run).toMatch(/^r_/);
    expect(st.ui).toContain(`/runs/${st.run}`);
    const run = st.run as string;

    const plan = await c.call("test_run_event", { run, type: "plan", plan: "# Plan\n- TC-01 fill name", cases: [{ id: "TC-01", title: "Fill name" }, { id: "TC-02", title: "Submit" }] });
    expect(plan).toMatchObject({ status: "OK", plan: { state: "approved", revision: 1 } });
    expect((await c.call("test_run_event", { run, type: "case_start", caseId: "TC-01" })).status).toBe("OK");
    await c.call("browser_open", { run, sessionId: "default", profileId: "default", url: `${fx.url}form.html` });
    await c.call("browser_fill", { run, sessionId: "default", target: { label: "Name" }, value: "Ann" });
    await c.call("test_run_event", { run, type: "defect", summary: "Name keeps trailing spaces", expected: "trimmed", actual: "'Ann '" });
    await c.call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "FAIL", summary: "trailing spaces kept" });

    const status = await c.call("test_run_status", { run });
    expect(status).toMatchObject({ lifecycle: "active", control: "RUNNING", counts: { FAIL: 1, NOT_RUN: 1 }, outstandingCases: ["TC-02"], attached: true });
    expect(status.currentCase).toBeUndefined();

    const evs = await c.call("test_run_read", { run, what: "events" });
    expect(evs.events.map((e: { type: string }) => e.type)).toEqual(["run.started", "run.attached", "plan.revised", "case.started", "session.opened", "action", "defect", "case.result"]);
    const fill = evs.events.find((e: { tool?: string }) => e.tool === "browser_fill");
    expect(fill.caseId).toBe("TC-01");
    expect(evs.events.find((e: { type: string }) => e.type === "defect")).toMatchObject({ caseId: "TC-01", status: "DEFECT", expected: "trimmed" });

    const fin = await c.call("test_run_finish", { run, outcome: "1 defect" });
    expect(fin).toMatchObject({ status: "OK", lifecycle: "completed", counts: { FAIL: 1, NOT_RUN: 1 } });
    // Terminal: not reopened, and browser tools are blocked for it.
    expect((await c.call("test_run_attach", { run })).code).toBe("RUN_TERMINAL");
    expect((await c.call("test_run_event", { run, type: "note", summary: "late" })).code).toBe("RUN_TERMINAL");
    expect(await c.call("browser_snapshot", { run, sessionId: "default" })).toMatchObject({ status: "BLOCKED", reason: "RUN_NOT_ACTIVE" });
    expect((await c.call("test_run_list", {})).runs.some((r: { run: string }) => r.run === run)).toBe(false);
    expect((await c.call("test_run_list", { filter: "all" })).runs.some((r: { run: string }) => r.run === run)).toBe(true);
    await c.call("browser_close", { sessionId: "default" });
  });

  it("requires a valid run for browser tools", async () => {
    const r = await c.client.callTool({ name: "browser_snapshot", arguments: { sessionId: "default" } });
    expect(r.isError).toBe(true);
    expect(await c.call("browser_snapshot", { run: "r_doesnotexist", sessionId: "default" })).toMatchObject({ status: "BLOCKED", reason: "RUN_NOT_ACTIVE" });
  });

  it("paginates events, cases, plan text and files", async () => {
    const { run } = await c.call("test_run_start", { name: "Paging", suite: "Forms", plan: "x".repeat(25_000) });
    for (let i = 0; i < 12; i++) await c.call("test_run_event", { run, type: "note", summary: `note ${i}` });
    const seqs: number[] = [];
    let after = 0;
    for (;;) {
      const p = await c.call("test_run_read", { run, what: "events", afterSeq: after, limit: 5 });
      seqs.push(...p.events.map((e: { seq: number }) => e.seq));
      if (!p.nextAfterSeq) break;
      after = p.nextAfterSeq;
    }
    // run.started, plan.revised (initial plan), run.attached, 12 notes
    expect(seqs).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    const notes = await c.call("test_run_read", { run, what: "events", types: ["note"], limit: 3 });
    expect(notes.events).toHaveLength(3);
    expect(notes.nextAfterSeq).toBe(6);

    const p1 = await c.call("test_run_read", { run, what: "plan" });
    expect(p1).toMatchObject({ state: "awaiting_approval", revision: 1, total: 25_000, nextOffset: 20_000 });
    const p2 = await c.call("test_run_read", { run, what: "plan", offset: p1.nextOffset });
    expect(p2.text).toHaveLength(5000);
    expect(p2.nextOffset).toBeUndefined();

    expect((await c.call("test_run_read", { run, what: "file", path: "steps.jsonl", limit: 1 })).text).toHaveLength(100);
    expect((await c.call("test_run_read", { run, what: "file", path: "../../etc/passwd.txt" })).code).toBe("INVALID_PATH");
    expect((await c.call("test_run_read", { run, what: "file", path: "screenshots/a.png" })).code).toBe("INVALID_ARGS");

    const listed = await c.call("test_run_list", { limit: 1 });
    expect(listed.runs).toHaveLength(1);
    expect(listed.nextOffset).toBe(1);
  });

  it("waits for resume outside the browser queue, bounded", async () => {
    const { run } = await c.call("test_run_start", { name: "Pausing", mode: "autonomous" });
    app.runs.gate(run).pause();
    const t0 = Date.now();
    const timedOut = await c.call("test_run_wait_for_resume", { run, timeoutMs: 1000 });
    expect(timedOut).toMatchObject({ status: "TIMEOUT", control: "PAUSED" });
    expect(Date.now() - t0).toBeLessThan(3000);

    // While one client waits, other tools (including browser_list) stay responsive.
    const waiting = c.call("test_run_wait_for_resume", { run, timeoutMs: 20_000 });
    const other = await connectClient(app, undefined, { run: false });
    expect((await other.call("browser_list", {})).status).toBe("OK");
    expect((await other.call("test_run_status", { run })).control).toBe("PAUSED");
    expect((await c.call("browser_snapshot", { run, sessionId: "default" })).reason).toBe("PAUSED");
    app.runs.gate(run).resume();
    expect(await waiting).toMatchObject({ status: "OK", control: "RUNNING" });
    await other.close();
  });

  it("attach and detach an unfinished run", async () => {
    const { run } = await c.call("test_run_start", { name: "Attachable", suite: "Forms" });
    expect((await c.call("test_run_detach", { run })).status).toBe("OK");
    expect((await c.call("test_run_status", { run })).attached).toBe(false);
    const other = await connectClient(app, undefined, { run: false });
    const att = await other.call("test_run_attach", { run });
    expect(att).toMatchObject({ status: "OK", run, lifecycle: "active", attached: true });
    expect(att.hint).toContain("do not repeat");
    expect((await other.call("test_run_list", { suiteId: att.suite.id })).runs.map((r: { run: string }) => r.run)).toContain(run);
    await other.close();
  });
});
