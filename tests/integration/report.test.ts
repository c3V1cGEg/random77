import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import type { JsonReport } from "../../src/server/reporting/report.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("report generation from the recorded run", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let run: string;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app, { run: false });
    run = (await c.call("test_run_start", { name: "Request form | validation", suite: "Reports", mode: "autonomous", environment: "local fixture", task: "Check the request form" })).run;
    const s = { run, sessionId: "req" };
    await c.call("test_run_event", {
      run,
      type: "plan",
      plan: "# Plan\n- TC-01 valid request\n- TC-02 amount limit\n- TC-03 approval",
      cases: [
        { id: "TC-01", title: "Valid request is saved", strategy: "happy-path" },
        { id: "TC-02", title: "Amount above 1000 is rejected", strategy: "boundary" },
        { id: "TC-03", title: "Approver sees the request", strategy: "multi-user" },
      ],
    });
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}form.html` });
    await c.call("test_run_event", { run, type: "case_start", caseId: "TC-01" });
    await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "Ann" });
    await c.call("browser_fill", { ...s, target: { label: "Amount" }, value: "10" });
    await c.call("browser_select_option", { ...s, target: { label: "Kind" }, values: ["travel"] });
    await c.call("browser_click", { ...s, target: { role: "button", name: "Submit" } });
    await c.call("browser_assert", { ...s, check: "text", target: { testId: "result" }, expected: "Saved: Ann / 10 / travel" });
    await c.call("browser_screenshot", { ...s, name: "TC-01-saved" });
    await c.call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "PASS" });
    await c.call("test_run_event", { run, type: "case_start", caseId: "TC-02" });
    await c.call("browser_fill", { ...s, target: { label: "Amount" }, value: "5000" });
    await c.call("browser_click", { ...s, target: { role: "button", name: "Submit" } });
    await c.call("browser_assert", { ...s, check: "text", target: { role: "alert" }, expected: "Amount must not exceed 1000" });
    await c.call("test_run_event", { run, type: "defect", summary: "Limit error has the wrong wording", expected: "error 'Amount must not exceed 1000'", actual: "error 'Amount must be between 1 and 1000'" });
    await c.call("test_run_event", { run, type: "case_result", caseId: "TC-02", result: "FAIL", summary: "wrong error wording" });
    app.runs.addNote(run, "Seen before | in prod", "lead", 3);
    const ins = app.runs.addInstruction(run, "Also try 1000 exactly", "lead");
    await c.call("test_run_read", { run, what: "instructions" });
    await c.call("test_run_event", { run, type: "acknowledge", instructionIds: [ins.id], summary: "Will add it as a retest" });
    await c.call("test_run_event", { run, type: "case_start", caseId: "TC-02-R1", retestOf: "TC-02" });
    await c.call("test_run_event", { run, type: "case_result", caseId: "TC-02-R1", result: "PASS", summary: "1000 accepted" });
    await c.call("test_run_event", { run, type: "cleanup", summary: "Deleted the request created by TC-01", cleanupStatus: "partial" });
    await c.call("browser_close", { run, sessionId: "req" });
    await c.call("test_run_finish", { run, outcome: "1 defect" });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("writes report.md and report.json that match the recorded events, after the run finished", async () => {
    const before = app.runs.store.events(run);
    const res = await c.call("test_run_report", { run, json: true });
    expect(res).toMatchObject({ status: "OK", relativePath: "report.md", throughSeq: before.at(-1)!.seq, counts: { PASS: 2, FAIL: 1, NOT_RUN: 1 }, defects: 2 });
    const dir = app.runs.store.runDir(run);
    expect(res.path).toBe(path.join(dir, "report.md"));
    const md = fs.readFileSync(res.path, "utf8");
    const data = JSON.parse(fs.readFileSync(res.jsonPath, "utf8")) as JsonReport;

    // Nothing re-executed: only the report.generated event was added.
    const after = app.runs.store.events(run);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((e) => e.type)).toEqual(["report.generated"]);

    // Timeline = every recorded event (minus delivery bookkeeping), in order.
    const expectSeqs = before.filter((e) => e.type !== "instruction.delivered").map((e) => e.seq);
    expect(data.timeline.map((e) => e.seq)).toEqual(expectSeqs);
    const mdSeqs = [...md.split("## Actual execution timeline")[1]!.split("### Planned")[0]!.matchAll(/^- #(\d+) /gm)].map((m) => Number(m[1]));
    expect(mdSeqs).toEqual(expectSeqs);

    expect(md).toContain("**2 passed, 1 failed, 0 blocked, 0 skipped, 1 not run**");
    expect(md).toContain("| Suite | Reports");
    expect(md).toContain("| Environment | local fixture |");
    expect(md).toContain("# Test report: Request form | validation");
    expect(data.run.strategies).toEqual(["happy-path", "boundary", "multi-user"]);

    // Cases: expected/observed from recorded checks; evidence as relative links that exist.
    const tc1 = data.cases.find((x) => x.id === "TC-01")!;
    expect(tc1).toMatchObject({ result: "PASS", executed: true, expected: expect.stringContaining("Saved: Ann / 10 / travel") });
    expect(tc1.evidence).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, tc1.evidence[0]!))).toBe(true);
    expect(md).toContain(`](<${tc1.evidence[0]}>)`);
    expect(data.plannedNotExecuted).toEqual(["TC-03"]);
    expect(md.split("### Planned but not executed")[1]!.split("## Human")[0]).toContain("- TC-03: Approver sees the request (NOT_RUN)");
    // Layout: failures before the timeline; only recorded facts; a duration; times of day in the timeline.
    expect(md.indexOf("## Defects and blocked cases")).toBeLessThan(md.indexOf("## Actual execution timeline"));
    expect(md).not.toContain("not recorded |");
    expect(md).toMatch(/\| Ended \| \S+ \(duration [\d.]+ (ms|s)\) \|/);
    expect(md).toMatch(/^- #1 \d\d:\d\d:\d\d\.\d{3} \*\*/m);

    // Defects: failed assertion + reported defect, with the executed steps of the case as repro.
    expect(data.defects.map((d) => [d.source, d.caseId])).toEqual([["assertion", "TC-02"], ["defect", "TC-02"]]);
    const defect = data.defects[1]!;
    expect(defect).toMatchObject({ expected: "error 'Amount must not exceed 1000'", observed: "error 'Amount must be between 1 and 1000'" });
    expect(data.defects[0]!.observed).toContain("Amount must be between 1 and 1000");
    expect(defect.reproSteps.map((s) => s.summary)).toEqual([expect.stringMatching(/fill.*Amount/i), expect.stringMatching(/click.*Submit/i)]);
    expect(md).toMatch(/Steps to reproduce \(as executed\):\n\n1\. .*Amount.*\n2\. .*Submit/);

    // Human input, retests and cleanup.
    expect(md).toContain("(about #3)");
    expect(md).toContain("Seen before | in prod");
    expect(md).toMatch(/Also try 1000 exactly — \*\*acknowledged\*\*.*agent response: Will add it as a retest/);
    expect(md).toContain("- TC-02-R1 retested TC-02 (original result FAIL, unchanged): PASS");
    expect(md).toMatch(/cleanup \[partial\]: Deleted the request created by TC-01/);
    expect(md).toContain("session closed");
    expect(data.limitations).toEqual(["1 case(s) have no result (NOT_RUN): TC-03."]);
    expect(md).not.toMatch(/<script|<img/i);

    // Readable through the run file API and regenerable later.
    expect((await c.call("test_run_read", { run, what: "file", path: "report.md" })).text).toContain("# Test report");
    const again = await c.call("test_run_report", { run });
    expect(again.throughSeq).toBe(res.throughSeq);
  });
});
