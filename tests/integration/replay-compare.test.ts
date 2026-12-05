import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import type { RunComparison } from "../../src/shared/comparison.js";
import type { Scenario } from "../../src/shared/scenario.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/** Source run versus replay: fixed and new failures only where checks and preconditions are equivalent. */
describe("run comparison of a replay with its source run", () => {
  let fx: FixtureServer;
  let app: App;
  let sourceRun: string;
  let scenarioId: string;
  let replay1: string;
  const get = async (p: string) => {
    const r = await fetch(`${app.url}api/${p}`, { headers: { Cookie: `bt_ui=${encodeURIComponent(app.uiSecret)}` } });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const compare = async (runId: string, withRun?: string) => (await get(`runs/${runId}/compare${withRun ? `?with=${withRun}` : ""}`)).body.comparison as RunComparison;
  const byCase = (c: RunComparison) => Object.fromEntries(c.cases.map((x) => [x.caseId, x]));
  const post = (p: string) => fetch(`${fx.origin}/api/${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Cmp", amount: 3 }) });

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig());
    await post("requests"); // REQ-1001
    await post("requests"); // REQ-1002
    const c = await connectClient(app);
    sourceRun = c.run;
    const s = { sessionId: "main" };
    const ev = (type: string, a: Record<string, unknown>) => c.call("test_run_event", { run: c.run, type, ...a });
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}form.html` });
    await ev("case_start", { caseId: "TC-01", title: "First request is approved" });
    await c.call("browser_navigate", { ...s, url: `${fx.url}approval/request.html?id=REQ-1001` });
    expect((await c.call("browser_assert", { ...s, check: "exactText", target: { testId: "status" }, expected: "approved" })).passed).toBe(false);
    await ev("case_result", { caseId: "TC-01", result: "FAIL", summary: "still pending" });
    await ev("case_start", { caseId: "TC-02", title: "Second request is pending" });
    await c.call("browser_navigate", { ...s, url: `${fx.url}approval/request.html?id=REQ-1002` });
    expect((await c.call("browser_assert", { ...s, check: "exactText", target: { testId: "status" }, expected: "pending" })).passed).toBe(true);
    await ev("case_result", { caseId: "TC-02", result: "PASS" });
    await ev("case_start", { caseId: "TC-03", title: "Form keeps the name" });
    await c.call("browser_navigate", { ...s, url: `${fx.url}form.html` });
    await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "Ada" });
    expect((await c.call("browser_assert", { ...s, check: "value", target: { label: "Name" }, expected: "Ada" })).passed).toBe(true);
    await ev("case_result", { caseId: "TC-03", result: "PASS" });
    await c.call("test_run_finish", { run: c.run });
    const rec = await c.call("scenario_record", { run: c.run });
    // The recorder keeps no query strings and leaves the failed check out of the draft: the reviewer
    // adds both back in r2, which stays equivalent to what the source run did.
    expect((rec.gaps as { code: string }[]).map((g) => g.code)).toEqual(["QUERY_DROPPED", "QUERY_DROPPED"]);
    scenarioId = rec.scenario as string;
    await c.close();
    const r1 = structuredClone(app.scenarios.read(scenarioId, 1).scenario) as Scenario;
    expect(r1.cases[0]!.steps.map((x) => x.op)).toEqual(["navigate"]);
    for (const [i, cs] of r1.cases.slice(0, 2).entries()) {
      const nav = cs.steps.find((x) => x.op === "navigate")!;
      if (nav.op === "navigate") nav.url = { literal: `${fx.url}approval/request.html?id=REQ-100${i + 1}` };
    }
    r1.cases[0]!.steps.push({ id: "a1", op: "assert", check: "exactText", target: { testId: "status" }, expected: { literal: "approved" } });
    expect(app.scenarios.addRevision(scenarioId, { doc: r1, note: "add the request IDs back", createdBy: "lead" }).revision.gaps).toEqual([]);
    app.scenarios.approve(scenarioId, 2, "lead");
    // Between the runs, the application changes: the first request gets approved, and so does the second.
    await post("requests/REQ-1001/approve");
    await post("requests/REQ-1002/approve");
    const h = await app.replays.start({ scenarioId });
    replay1 = h.runId;
    expect((await h.done).cases.map((x) => x.result)).toEqual(["PASS", "FAIL", "PASS"]);
  }, 60_000);
  afterAll(async () => {
    await app?.shutdown();
    await fx?.close();
  });

  it("equivalent cases: a fixed failure, a new failure and an unchanged pass, by case and by step", async () => {
    const cmp = await compare(replay1);
    expect(cmp).toMatchObject({ sourceRun, replayRun: replay1, scenarioId, baseline: { kind: "recording", run: sourceRun }, revision: { replay: 2, changed: false, changedCases: [] } });
    const c = byCase(cmp);
    expect(c["TC-01"]).toMatchObject({ equivalent: true, verdict: "fixed", source: "FAIL", replay: "PASS", skippedChecks: [] });
    expect(c["TC-02"]).toMatchObject({ equivalent: true, verdict: "new_failure", source: "PASS", replay: "FAIL" });
    expect(c["TC-03"]).toMatchObject({ equivalent: true, verdict: "unchanged_pass" });
    expect(c["TC-01"]!.steps.map((s) => [s.op, s.source, s.replay, s.change ?? null])).toEqual([
      ["navigate", "pass", "pass", null],
      ["assert", "fail", "pass", "fixed"],
    ]);
    expect(c["TC-02"]!.steps.find((s) => s.op === "assert")).toMatchObject({ source: "pass", replay: "fail", change: "new_failure" });
    expect(cmp.summary).toMatchObject({ fixed: 1, new_failure: 1, unchanged_pass: 1, not_comparable: 0, skippedChecks: 0 });
    expect(cmp.notes[0]).toMatch(/only for cases whose checks and preconditions are equivalent/);
    // Comparing reads recorded evidence only: both runs keep their events.
    expect(app.runs.store.events(sourceRun).length).toBe(app.runs.store.get(sourceRun).lastSeq);
  });

  it("non-equivalent cases: changed or removed checks and changed preconditions are not comparable, and no regression is claimed", async () => {
    const doc = structuredClone(app.scenarios.read(scenarioId, 2).scenario) as Scenario;
    const tc2 = doc.cases.find((x) => x.id === "TC-02")!;
    tc2.steps = tc2.steps.filter((x) => x.op !== "assert"); // the failing check is dropped
    const tc3 = doc.cases.find((x) => x.id === "TC-03")!;
    for (const st of tc3.steps) {
      if (st.op === "fill") st.value = { literal: "Bea" };
      if (st.op === "assert") st.expected = { literal: "Bea" };
    }
    doc.cases.push({ id: "TC-04", title: "New case", steps: [{ id: "n1", op: "navigate", url: { literal: `${fx.url}form.html` } }] });
    const r2 = app.scenarios.addRevision(scenarioId, { doc, note: "drop the pending check, use another name", createdBy: "lead" });
    app.scenarios.approve(scenarioId, r2.revision.revision, "lead");
    const replay2 = (await (await app.replays.start({ scenarioId, revision: 3 })).done).id;

    const cmp = await compare(replay2);
    const c = byCase(cmp);
    expect(c["TC-01"]).toMatchObject({ equivalent: true, verdict: "fixed" });
    // TC-02 now passes only because its check is gone: not a fix.
    expect(c["TC-02"]).toMatchObject({ equivalent: false, verdict: "not_comparable", source: "PASS", replay: "PASS", steps: [] });
    expect(c["TC-02"]!.skippedChecks).toHaveLength(1);
    expect(c["TC-02"]!.reasons.join(" ")).toMatch(/1 check\(s\) of the source run are not in the replayed revision/);
    expect(c["TC-03"]).toMatchObject({ equivalent: false, verdict: "not_comparable" });
    expect(c["TC-03"]!.reasons.join(" ")).toMatch(/not in the replayed revision.*adds 1 check/);
    expect(c["TC-04"]).toMatchObject({ verdict: "only_in_replay", equivalent: false });
    expect(cmp.summary).toMatchObject({ fixed: 1, new_failure: 0, not_comparable: 2, only_in_replay: 1, skippedChecks: 2 });
    expect(cmp.revision).toMatchObject({ replay: 3, changed: true, changedCases: ["TC-02", "TC-03", "TC-04"] });

    // Against the earlier replay (revision 2): the baseline is that revision and its recorded outcomes.
    const vs1 = await compare(replay2, replay1);
    expect(vs1).toMatchObject({ baseline: { kind: "revision", revision: 2 }, revision: { source: 2, replay: 3, changed: true } });
    expect(byCase(vs1)["TC-01"]).toMatchObject({ verdict: "unchanged_pass", equivalent: true });
    expect(byCase(vs1)["TC-02"]).toMatchObject({ verdict: "not_comparable", source: "FAIL", replay: "PASS" });
    expect(vs1.summary.fixed + vs1.summary.new_failure).toBe(0);
  });

  it("refuses comparisons that make no sense", async () => {
    expect((await get(`runs/${sourceRun}/compare`)).body).toMatchObject({ code: "NOT_A_REPLAY" });
    expect((await get(`runs/${replay1}/compare?with=r_nope1234`)).status).toBe(404);
    const other = await connectClient(app);
    await other.call("test_run_finish", { run: other.run });
    await other.close();
    const r = await get(`runs/${replay1}/compare?with=${other.run}`);
    expect(r).toMatchObject({ status: 409, body: { code: "NOT_COMPARABLE" } });
    expect((await fetch(`${app.url}api/runs/${replay1}/compare`)).status).toBe(401);
  });
});
