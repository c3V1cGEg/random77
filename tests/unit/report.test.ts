import { describe, expect, it } from "vitest";
import type { RunEvent } from "../../src/shared/events.js";
import type { RunRecord } from "../../src/shared/run.js";
import { buildReportData, renderMarkdown } from "../../src/server/reporting/report.js";

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  id: "r_1",
  suiteId: "s_1",
  suiteName: "Suite",
  name: "Run",
  dir: "/x",
  mode: "interactive",
  lifecycle: "stopped",
  control: "STOPPED",
  stepMode: false,
  plan: { state: "awaiting_approval", revision: 2, approvedRevision: 1 },
  strategies: [],
  sessions: [],
  cases: [
    { id: "TC-01", title: "A <b>bold</b> | case", result: "BLOCKED", note: "login\nexpired" },
    { id: "TC-02", title: "Later", result: "NOT_RUN" },
  ],
  instructions: [{ id: "i_1", text: "check it", state: "delivered", createdAt: "t", author: "lead" }],
  uncertain: [{ operationId: "op1", tool: "browser_click", reason: "timeout", at: "t" }],
  reconcileRequired: true,
  lastSeq: 2,
  createdAt: "t",
  startedAt: "t0",
  ...over,
});
const ev = (seq: number, e: Partial<RunEvent>): RunEvent => ({ seq, ts: `t${seq}`, runId: "r_1", actor: "agent", type: "note", summary: "", ...e });

describe("report builder", () => {
  it("states limitations of a stopped run and escapes untrusted text", () => {
    const data = buildReportData({
      run: run(),
      plan: "",
      events: [ev(1, { type: "case.started", caseId: "TC-01", summary: "<img src=x onerror=alert(1)>" }), ev(2, { type: "report.generated", actor: "server" })],
      generatedAt: new Date(0),
    });
    expect(data.throughSeq).toBe(1);
    expect(data.plannedNotExecuted).toEqual(["TC-02"]);
    expect(data.limitations).toEqual([
      "The run was stopped before completion; later steps were not executed.",
      "1 case(s) have no result (NOT_RUN): TC-02.",
      "1 case(s) were blocked or skipped: TC-01 (BLOCKED).",
      "1 operation(s) have an unverified outcome: op1 (browser_click).",
      "1 human instruction(s) were not acknowledged by the agent.",
      "The latest plan revision 2 was not approved.",
    ]);
    const md = renderMarkdown(data);
    expect(md).not.toMatch(/<img|<b>/);
    expect(md).toContain("A &lt;b&gt;bold&lt;/b&gt; \\| case");
    expect(md).toContain("- TC-01 blocked: login expired");
    expect(md).toContain("check it — **delivered**");
    expect(md).toContain("No cleanup was recorded.");
  });
});
