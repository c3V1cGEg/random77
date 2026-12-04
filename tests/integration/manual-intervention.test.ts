import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("manual intervention and reconciliation", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let run: string;
  const s = () => ({ run, sessionId: "s1" });
  const nameRef = (snap: string) => /textbox "Name" \[ref=(s\d+(?:f\d+)?e\d+)\]/.exec(snap)![1]!;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app, undefined, { run: false });
    run = (await c.call("test_run_start", { name: "Intervention", suite: "Manual", mode: "autonomous" })).run;
  });
  afterAll(async () => {
    await c.call("browser_close", { sessionId: "s1" });
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("pause → manual change → resume: refs invalidated, re-observation and reconcile required, intervention recorded", async () => {
    await c.call("browser_open", { ...s(), profileId: "default", url: `${fx.url}form.html` });
    await c.call("test_run_event", { run, type: "case_start", caseId: "TC-01", title: "Amount validation" });
    const ref = nameRef((await c.call("browser_snapshot", s())).snapshot);
    expect((await c.call("browser_fill", { ...s(), target: { ref }, value: "Ann" })).status).toBe("OK");
    await c.call("browser_fill", { ...s(), target: { label: "Amount" }, value: "5000" });
    await c.call("browser_select_option", { ...s(), target: { label: "Kind" }, values: ["travel"] });
    await c.call("browser_click", { ...s(), target: { role: "button", name: "Submit" } });
    const failed = await c.call("browser_assert", { ...s(), check: "text", target: { testId: "result" }, expected: "Saved: Ann / 5000 / travel" });
    expect(failed.status).toBe("FAILED");

    // The human pauses, fixes the form by hand and records it.
    app.runs.control(run, "pause");
    expect(app.runs.store.get(run).control).toBe("PAUSED");
    const page = app.sessions.page("s1");
    await page.page.fill("#amount", "500");
    await page.page.click("button[type=submit]");
    const ev = app.runs.intervene(run, "Changed amount to 500 and submitted manually");
    expect(ev).toMatchObject({ type: "intervention", actor: "human", data: { sessions: ["s1"], source: "user-reported" } });
    expect(app.refs.isValid("s1", page.pageId, ref)).toBe(false);
    app.runs.control(run, "resume");

    // Mutations are blocked until the agent re-observes and reconciles; observing is allowed.
    const blocked = await c.call("browser_fill", { ...s(), target: { label: "Name" }, value: "Bob" });
    expect(blocked).toMatchObject({ status: "BLOCKED", reason: "RECONCILE_REQUIRED" });
    expect(blocked.detail ?? blocked.hint ?? "").toMatch(/manual intervention|reconcile/);
    const seen = await c.call("browser_assert", { ...s(), check: "text", target: { testId: "result" }, expected: "Saved: Ann / 500 / travel" });
    expect(seen.status).toBe("OK");
    await c.call("test_run_event", { run, type: "reconcile", summary: "Form was submitted manually with amount 500; nothing else changed" });
    expect(app.runs.store.get(run).reconcileRequired).toBe(false);

    // Refs from before the intervention stay invalid; a fresh snapshot works.
    expect(await c.call("browser_fill", { ...s(), target: { ref }, value: "Bob" })).toMatchObject({ code: "STALE_REF" });
    const fresh = nameRef((await c.call("browser_snapshot", s())).snapshot);
    expect((await c.call("browser_fill", { ...s(), target: { ref: fresh }, value: "Bob" })).status).toBe("OK");

    const types = app.runs.store.events(run).map((e) => e.type);
    expect(types.indexOf("intervention")).toBeGreaterThan(types.indexOf("assertion"));
    expect(types.indexOf("reconciled")).toBeGreaterThan(types.indexOf("intervention"));
  });

  it("a failure is never converted to a pass; a retest is a separate linked case", async () => {
    const pass = await c.call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "PASS", summary: "works after manual fix" });
    expect(pass).toMatchObject({ status: "ERROR", code: "CASE_HAS_FAILURES" });
    expect(app.runs.store.get(run).cases.find((x) => x.id === "TC-01")!.result).toBe("NOT_RUN");
    expect((await c.call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "FAIL", summary: "amount 5000 was not rejected" })).status).toBe("OK");
    expect(await c.call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "PASS" })).toMatchObject({ code: "RESULT_FINAL" });
    expect(await c.call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "SKIPPED" })).toMatchObject({ code: "RESULT_FINAL" });

    expect(await c.call("test_run_event", { run, type: "case_start", caseId: "TC-01", retestOf: "TC-01" })).toMatchObject({ code: "INVALID_ARGS" });
    expect((await c.call("test_run_event", { run, type: "case_start", caseId: "TC-01-R1", retestOf: "TC-01" })).status).toBe("OK");
    expect((await c.call("test_run_event", { run, type: "case_result", caseId: "TC-01-R1", result: "PASS", summary: "valid amount accepted" })).status).toBe("OK");
    const cases = app.runs.store.get(run).cases;
    expect(cases.find((x) => x.id === "TC-01")!.result).toBe("FAIL");
    expect(cases.find((x) => x.id === "TC-01-R1")).toMatchObject({ result: "PASS", retestOf: "TC-01", title: "Retest: Amount validation" });
    const res = app.runs.store.events(run, { types: ["case.result"] }).at(-1)!;
    expect(res).toMatchObject({ caseId: "TC-01-R1", data: { retestOf: "TC-01" } });
  });
});
