import { describe, expect, it } from "vitest";
import type { RunEvent } from "../../src/shared/events.js";
import type { RunRecord } from "../../src/shared/run.js";
import { buildReportData, duration, renderMarkdown } from "../../src/server/reporting/report.js";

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
  inFlight: [],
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

  it("ends with Recommended Follow-up Tests: none recommended", () => {
    const md = renderMarkdown(buildReportData({ run: run(), plan: "", events: [], generatedAt: new Date(0) }));
    const at = md.indexOf("## Recommended Follow-up Tests");
    expect(at).toBeGreaterThan(md.indexOf("### Limitations"));
    expect(md.slice(at)).toBe("## Recommended Follow-up Tests\n\nNo follow-up tests are recommended.\n");
    expect(buildReportData({ run: run(), plan: "", events: [] }).followUps).toEqual([]);
  });

  it("lists recommended follow-up tests with rule IDs, and rule links and the knowledge revision", () => {
    const data = buildReportData({
      run: run({
        cases: [{ id: "TC-01", title: "Total", result: "FAIL", rules: ["BR-001"] }],
        knowledge: { revision: "abcdef0123456789abcdef0123456789abcdef01", state: "ready" },
        followUps: [
          { rules: ["BR-001", "UX-TABLE-003"], test: "Sort the order table | by total", reason: "The total was wrong after a discount" },
          { rules: [], test: "Retry with a second user", reason: "Not in scope" },
        ],
      }),
      plan: "",
      events: [ev(1, { type: "defect", caseId: "TC-01", summary: "Wrong total", expected: "10", actual: "12", rules: ["BR-001"] })],
      generatedAt: new Date(0),
    });
    expect(data.run.knowledge?.revision).toMatch(/^abcdef/);
    expect(data.cases[0]!.rules).toEqual(["BR-001"]);
    expect(data.defects[0]!.rules).toEqual(["BR-001"]);
    expect(data.followUps).toHaveLength(2);
    const md = renderMarkdown(data);
    expect(md).toContain("| Knowledge | approved revision `abcdef012345` |");
    expect(md).toContain("Total<br>rules: BR-001");
    expect(md).toContain("- Rules: BR-001");
    const tail = md.slice(md.indexOf("## Recommended Follow-up Tests"));
    expect(tail).toContain("These tests were not run.");
    expect(tail).toContain("| BR-001, UX-TABLE-003 | Sort the order table \\| by total | The total was wrong after a discount |");
    expect(tail).toContain("| — | Retry with a second user | Not in scope |");
    expect(tail.trimEnd().split("\n").at(-1)).toMatch(/^\| — \| Retry/);
  });

  it("writes durations a human can read", () => {
    const t = (ms: number) => duration("2026-01-01T00:00:00.000Z", new Date(Date.parse("2026-01-01T00:00:00.000Z") + ms).toISOString());
    expect([t(850), t(2_900), t(245_000), t(3_725_000), duration("2026-01-01T00:00:01Z", "2026-01-01T00:00:00Z"), duration("t0", "t1")]).toEqual(["850 ms", "2.9 s", "4 min 05 s", "1 h 02 min", "0 ms", "unknown"]);
  });

  it("defect steps to reproduce show what was typed; redacted and replay inputs stay protected", () => {
    const fill = (seq: number, args: Record<string, unknown>, tool = "browser_fill"): RunEvent =>
      ev(seq, { type: "action", caseId: "TC-01", status: "OK", tool, summary: `step ${seq}`, data: { intent: { tool, args } } });
    const events = [
      fill(1, { value: "100" }),
      fill(2, { value: "[REDACTED]", redacted: true }),
      fill(3, { value: "x", input: { kind: "generated", rule: "email" } }),
      fill(4, { value: "42", input: { kind: "param", name: "amount" } }),
      fill(5, { values: ["Rush", "Gift"] }, "browser_select"),
      ev(6, { type: "action", caseId: "TC-01", status: "OK", tool: "browser_click", summary: "step 6" }),
      ev(7, { type: "defect", caseId: "TC-01", summary: "quantity 100 accepted" }),
    ];
    const data = buildReportData({ run: run(), events, plan: "" });
    expect(data.defects[0]!.reproSteps.map((s) => s.summary)).toEqual([
      'step 1 — typed "100"',
      "step 2 — typed [REDACTED]",
      "step 3 — typed generated email",
      "step 4 — typed param amount",
      'step 5 — selected "Rush", "Gift"',
      "step 6",
    ]);
    // The timeline keeps the event text as recorded.
    expect(data.timeline[0]!.summary).toBe("step 1");
  });
});
