import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("plan approval workflow", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let run: string;
  const fill = (value: string) => c.call("browser_fill", { run, sessionId: "s1", target: { label: "Name" }, value });
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app, undefined, { run: false });
    run = (await c.call("test_run_start", { name: "Interactive", suite: "Plans", mode: "interactive" })).run;
  });
  afterAll(async () => {
    await c.call("browser_close", { sessionId: "s1" });
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("an unapproved plan blocks browser mutations; observing is allowed", async () => {
    expect((await c.call("browser_open", { run, sessionId: "s1", profileId: "default", url: `${fx.url}form.html` })).status).toBe("OK");
    expect((await c.call("browser_snapshot", { run, sessionId: "s1" })).status).toBe("OK");
    const noPlan = await fill("a");
    expect(noPlan).toMatchObject({ status: "BLOCKED", reason: "PLAN_NOT_APPROVED" });
    expect(noPlan.hint).toContain("test_run_event");

    const r1 = await c.call("test_run_event", { run, type: "plan", plan: "# Plan r1\n- TC-01 fill", cases: [{ id: "TC-01", title: "Fill" }] });
    expect(r1).toMatchObject({ status: "OK", plan: { state: "awaiting_approval", revision: 1 } });
    expect((await fill("a")).reason).toBe("PLAN_NOT_APPROVED");

    // The agent waits; the human approves in the UI.
    const waiting = c.call("test_run_wait_for_resume", { run, timeoutMs: 10_000 });
    await new Promise((r) => setTimeout(r, 200));
    app.runs.decidePlan(run, "approve", 1);
    expect(await waiting).toMatchObject({ status: "OK" });
    expect((await fill("a")).status).toBe("OK");
  });

  it("a material plan revision requires re-approval (REPLAN_REQUIRED) and revisions are kept", async () => {
    const r2 = await c.call("test_run_event", { run, type: "plan", plan: "# Plan r2\n- TC-01\n- TC-02 delete account", cases: [{ id: "TC-01", title: "Fill" }, { id: "TC-02", title: "Delete" }] });
    expect(r2).toMatchObject({ plan: { state: "awaiting_approval", revision: 2 }, control: "REPLAN_REQUIRED" });
    expect((await c.call("test_run_status", { run })).control).toBe("REPLAN_REQUIRED");
    expect(await fill("b")).toMatchObject({ status: "BLOCKED", reason: "REPLAN_REQUIRED" });
    expect((await c.call("browser_snapshot", { run, sessionId: "s1" })).status).toBe("OK");
    expect(() => app.runs.control(run, "resume")).toThrow(/approved/);

    // Stale revisions cannot be decided; the human asks for changes instead.
    expect(() => app.runs.decidePlan(run, "approve", 1)).toThrow(/not current/);
    app.runs.decidePlan(run, "request_changes", 2, "Do not delete real accounts");
    expect((await fill("b")).status).toBe("BLOCKED");
    const ins = (await c.call("test_run_read", { run, what: "instructions" })).instructions.at(-1);
    expect(ins.text).toContain("Do not delete real accounts");
    await c.call("test_run_event", { run, type: "acknowledge", instructionIds: [ins.id], summary: "TC-02 will use a disposable account" });
    expect((await c.call("test_run_event", { run, type: "plan", plan: "# Plan r3\n- TC-02 uses a disposable account" })).plan.revision).toBe(3);
    expect((await fill("b")).reason).toBe("REPLAN_REQUIRED");

    app.runs.decidePlan(run, "approve", 3);
    expect(app.runs.store.get(run)).toMatchObject({ control: "RUNNING", plan: { state: "approved", revision: 3, approvedRevision: 3 } });
    expect((await fill("c")).status).toBe("OK");

    const dir = app.runs.store.runDir(run);
    expect([1, 2, 3].map((n) => fs.readFileSync(path.join(dir, `plan.r${n}.md`), "utf8").split("\n")[0])).toEqual(["# Plan r1", "# Plan r2", "# Plan r3"]);
    expect(fs.readFileSync(path.join(dir, "plan.md"), "utf8")).toContain("# Plan r3");
    const evs = app.runs.store.events(run, { types: ["plan.revised", "plan.approved", "plan.changes_requested"] });
    expect(evs.map((e) => `${e.type}:${e.data?.revision}`)).toEqual(["plan.revised:1", "plan.approved:1", "plan.revised:2", "plan.changes_requested:2", "plan.revised:3", "plan.approved:3"]);
    expect(evs.find((e) => e.type === "plan.approved")!.actor).toBe("human");
  });

  it("autonomous runs approve plans automatically, including an initial plan", async () => {
    const d = await connectClient(app, undefined, { run: false });
    const st = await d.call("test_run_start", { name: "Auto", suite: "Plans", mode: "autonomous", plan: "# Auto plan" });
    expect(st.plan).toEqual({ state: "approved", revision: 1 });
    expect(fs.existsSync(path.join(app.runs.store.runDir(st.run), "plan.r1.md"))).toBe(true);
    expect((await d.call("test_run_event", { run: st.run, type: "plan", plan: "# Auto r2" })).plan).toEqual({ state: "approved", revision: 2 });
    expect(app.runs.store.get(st.run).control).toBe("RUNNING");
    // An interactive run with an initial plan awaits approval.
    const st2 = await d.call("test_run_start", { name: "Interactive with plan", suite: "Plans", plan: "# Initial" });
    expect(st2.plan).toEqual({ state: "awaiting_approval", revision: 1 });
    await d.close();
  });
});
