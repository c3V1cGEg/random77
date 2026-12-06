import { duration } from "../../shared/duration.js";
import type { RunEvent } from "../../shared/events.js";
import { countResults, type FollowUp, type ResultCounts, type RunRecord, type TestCase } from "../../shared/run.js";
import type { Scenario } from "../../shared/scenario.js";
import { buildReplayReport, renderReplayMarkdown, type ReplayReport } from "./replayReport.js";

/**
 * Test report built only from the persisted run record and its ordered event stream (§9). Nothing
 * is re-executed or inferred: every line traces back to an event sequence number or run.json.
 */
export interface ReportInput {
  run: RunRecord;
  events: RunEvent[];
  /** Current plan Markdown (plan.md). */
  plan: string;
  generatedAt?: Date;
  /** For a replay: the scenario revision it ran, or why it could not be read. */
  scenario?: Scenario;
  scenarioUnavailable?: string;
}

export interface CaseReport {
  id: string;
  title: string;
  strategy?: string;
  /** Knowledge rule IDs the case checks. */
  rules?: string[];
  result: TestCase["result"];
  note?: string;
  retestOf?: string;
  executed: boolean;
  expected?: string;
  observed?: string;
  evidence: string[];
  /** Sessions the case acted on, as "session (role)". */
  sessions?: string[];
  firstSeq?: number;
  lastSeq?: number;
}

export interface DefectReport {
  seq: number;
  caseId?: string;
  sessionId?: string;
  role?: string;
  summary: string;
  expected?: string;
  observed?: string;
  evidence: string[];
  /** Actual agent steps of the same case that preceded the defect, in order. */
  reproSteps: { seq: number; summary: string }[];
  source: "defect" | "assertion";
  /** Knowledge rule IDs the defect or assertion is about. */
  rules?: string[];
}

export interface JsonReport {
  format: "browser-testing-report";
  version: 1;
  generatedAt: string;
  /** The report covers events up to and including this sequence number. */
  throughSeq: number;
  run: {
    id: string;
    name: string;
    suiteId: string;
    suiteName: string;
    task?: string;
    environment?: string;
    skillVersion?: string;
    mode: string;
    lifecycle: string;
    control: string;
    startedAt: string;
    endedAt?: string;
    outcome?: string;
    strategies: string[];
    plan: { state: string; revision: number; approvedRevision?: number };
    /** Approved knowledge revision the run was planned with. */
    knowledge?: { revision: string; state: string };
  };
  counts: ResultCounts;
  sessions: RunRecord["sessions"];
  cases: CaseReport[];
  plannedNotExecuted: string[];
  defects: DefectReport[];
  timeline: RunEvent[];
  notes: RunEvent[];
  instructions: RunRecord["instructions"];
  interventions: RunEvent[];
  controls: RunEvent[];
  planRevisions: RunEvent[];
  reconciliation: RunEvent[];
  cleanup: RunEvent[];
  unresolvedUncertain: RunRecord["uncertain"];
  limitations: string[];
  /** Replays only: scenario, source run, environment, steps as executed, test data, checkpoints, cleanup. */
  replay?: ReplayReport;
  /** Recommended follow-up tests; none of them was run. */
  followUps: FollowUp[];
}

/** Events that carry no information for a reader of the report. */
const TIMELINE_SKIP = new Set<string>(["report.generated", "instruction.delivered"]);

const failedAssertion = (e: RunEvent) => e.type === "assertion" && (e.status ?? "").startsWith("FAIL");

export function buildReportData(input: ReportInput): JsonReport {
  const { run } = input;
  const events = input.events.filter((e) => e.type !== "report.generated");
  const byCase = new Map<string, RunEvent[]>();
  for (const e of events) if (e.caseId) byCase.set(e.caseId, [...(byCase.get(e.caseId) ?? []), e]);

  const cases: CaseReport[] = run.cases.map((c) => {
    const evs = byCase.get(c.id) ?? [];
    const checks = evs.filter((e) => e.type === "assertion" || e.type === "defect");
    // Prefer the failing check; otherwise the last check the case recorded.
    const decisive = checks.find((e) => e.type === "defect" || failedAssertion(e)) ?? checks.at(-1);
    const executed = evs.some((e) => e.type !== "case.result") || c.result !== "NOT_RUN";
    return {
      id: c.id,
      title: c.title,
      ...(c.strategy ? { strategy: c.strategy } : {}),
      ...(c.rules?.length ? { rules: c.rules } : {}),
      result: c.result,
      ...(c.note ? { note: c.note } : {}),
      ...(c.retestOf ? { retestOf: c.retestOf } : {}),
      executed,
      ...(decisive?.expected ? { expected: decisive.expected } : {}),
      ...((decisive?.actual ?? (decisive?.type === "defect" ? decisive.summary : undefined)) ? { observed: decisive!.actual ?? decisive!.summary } : {}),
      evidence: unique(evs.flatMap((e) => e.evidence ?? [])),
      ...(() => {
        const who = unique(evs.filter((e) => e.sessionId).map((e) => (e.role ? `${e.sessionId} (${e.role})` : e.sessionId!)));
        return who.length ? { sessions: who } : {};
      })(),
      ...(evs.length ? { firstSeq: evs[0]!.seq, lastSeq: evs.at(-1)!.seq } : {}),
    };
  });

  const defects: DefectReport[] = events
    .filter((e) => e.type === "defect" || failedAssertion(e))
    .map((e) => ({
      seq: e.seq,
      ...(e.caseId ? { caseId: e.caseId } : {}),
      ...(e.sessionId ? { sessionId: e.sessionId } : {}),
      ...(e.role ? { role: e.role } : {}),
      summary: e.summary,
      ...(e.expected ? { expected: e.expected } : {}),
      ...(e.actual ? { observed: e.actual } : {}),
      evidence: e.evidence ?? [],
      reproSteps: events
        .filter((s) => s.seq < e.seq && (s.actor === "agent" || s.actor === "replay") && s.type === "action" && (e.caseId ? s.caseId === e.caseId : true) && s.status !== "BLOCKED")
        .slice(e.caseId ? 0 : -10)
        .map((s) => ({ seq: s.seq, summary: `${s.summary}${typedText(s)}` })),
      source: e.type === "defect" ? ("defect" as const) : ("assertion" as const),
      ...(e.rules?.length ? { rules: e.rules } : {}),
    }));

  const limitations: string[] = [];
  if (run.lifecycle === "stopped") limitations.push("The run was stopped before completion; later steps were not executed.");
  if (run.lifecycle === "active" || run.lifecycle === "interrupted") limitations.push(`The run is ${run.lifecycle}; this report covers only the events recorded so far.`);
  const notRun = cases.filter((c) => c.result === "NOT_RUN");
  if (notRun.length) limitations.push(`${notRun.length} case(s) have no result (NOT_RUN): ${notRun.map((c) => c.id).join(", ")}.`);
  const blocked = cases.filter((c) => c.result === "BLOCKED" || c.result === "SKIPPED");
  if (blocked.length) limitations.push(`${blocked.length} case(s) were blocked or skipped: ${blocked.map((c) => `${c.id} (${c.result})`).join(", ")}.`);
  if (run.uncertain.length) limitations.push(`${run.uncertain.length} operation(s) have an unverified outcome: ${run.uncertain.map((u) => `${u.operationId} (${u.tool})`).join(", ")}.`);
  const pending = run.instructions.filter((i) => i.state !== "acknowledged");
  if (pending.length) limitations.push(`${pending.length} human instruction(s) were not acknowledged by the agent.`);
  if (run.mode === "interactive" && run.plan.revision > 0 && run.plan.approvedRevision !== run.plan.revision)
    limitations.push(`The latest plan revision ${run.plan.revision} was not approved.`);

  const replay = buildReplayReport(run, events, input.scenario, input.scenarioUnavailable);
  if (replay && !replay.scenario.available) limitations.push(`The scenario revision could not be read (${replay.scenario.unavailableReason}); replay steps are shown from the events only.`);
  const ofType = (...types: string[]) => events.filter((e) => types.includes(e.type));
  return {
    format: "browser-testing-report",
    version: 1,
    generatedAt: (input.generatedAt ?? new Date()).toISOString(),
    throughSeq: events.at(-1)?.seq ?? 0,
    run: {
      id: run.id,
      name: run.name,
      suiteId: run.suiteId,
      suiteName: run.suiteName,
      ...(run.task ? { task: run.task } : {}),
      ...(run.environment ? { environment: run.environment } : {}),
      ...(run.skillVersion ? { skillVersion: run.skillVersion } : {}),
      mode: run.mode,
      lifecycle: run.lifecycle,
      control: run.control,
      startedAt: run.startedAt,
      ...(run.endedAt ? { endedAt: run.endedAt } : {}),
      ...(run.outcome ? { outcome: run.outcome } : {}),
      strategies: unique([...run.strategies, ...run.cases.flatMap((c) => (c.strategy ? [c.strategy] : []))]),
      plan: { ...run.plan },
      ...(run.knowledge ? { knowledge: { ...run.knowledge } } : {}),
    },
    counts: countResults(run.cases),
    sessions: run.sessions,
    cases,
    plannedNotExecuted: cases.filter((c) => !c.executed).map((c) => c.id),
    defects,
    timeline: events.filter((e) => !TIMELINE_SKIP.has(e.type)),
    notes: ofType("note"),
    instructions: run.instructions,
    interventions: ofType("intervention"),
    controls: ofType("control"),
    planRevisions: ofType("plan.revised", "plan.approved", "plan.changes_requested"),
    reconciliation: ofType("uncertain", "reconciled"),
    cleanup: ofType("cleanup", "session.closed"),
    unresolvedUncertain: run.uncertain,
    limitations,
    ...(replay ? { replay } : {}),
    followUps: run.followUps ?? [],
  };
}

/**
 * What a fill or select step typed, from its structured intent, so a reader of the report can repeat
 * the steps of a defect. Event summaries never contain the value (they go to the live UI); the report
 * does. Redacted values stay redacted, and a value from a parameter, variable, generated data or a
 * secret is named by its source, not shown (replays keep those values protected).
 */
export function typedText(e: RunEvent): string {
  const intent = (e.data as { intent?: { tool?: string; args?: Record<string, unknown> } } | undefined)?.intent;
  if (!intent || !["browser_fill", "browser_select"].includes(intent.tool ?? "")) return "";
  const args = intent.args ?? {};
  const quote = (v: string) => JSON.stringify(v.length > 60 ? `${v.slice(0, 59)}…` : v);
  const input = args.input as { kind?: string; name?: string; rule?: string } | undefined;
  if (args.redacted || input?.kind === "secret") return " — typed [REDACTED]";
  if (input?.kind === "generated") return ` — typed generated ${input.rule ?? "data"}`;
  if (input?.kind === "param" || input?.kind === "var") return ` — typed ${input.kind} ${input.name ?? ""}`.trimEnd();
  if (typeof args.value === "string") return ` — typed ${quote(args.value)}`;
  if (Array.isArray(args.values)) return ` — selected ${args.values.map((v) => quote(String(v))).join(", ")}`;
  return "";
}

/** The time of an event; the date too when it is not the day of the first event. */
function clock(ts: string, first: string): string {
  return ts.slice(0, 10) === first.slice(0, 10) ? ts.slice(11, 23) : ts.replace("T", " ").slice(0, 23);
}

export { duration };

/** Markdown report (follows the skill's references/templates/report.md structure). */
export function renderMarkdown(r: JsonReport): string {
  const L: string[] = [];
  const run = r.run;
  L.push(`# Test report: ${inline(run.name)}`, "");
  L.push(`Generated ${r.generatedAt} from the recorded run events #1–#${r.throughSeq}; no test steps were re-executed.`, "");
  L.push("| | |", "|---|---|");
  L.push(`| Suite | ${cell(run.suiteName)} (\`${run.suiteId}\`) |`);
  L.push(`| Run | \`${run.id}\` |`);
  if (run.task) L.push(`| Task | ${cell(run.task)} |`);
  // Facts that were not recorded are left out, so the header shows only what is known.
  if (run.environment) L.push(`| Environment | ${cell(run.environment)} |`);
  if (run.skillVersion) L.push(`| Skill version | ${cell(run.skillVersion)} |`);
  L.push(`| Mode | ${run.mode} |`);
  L.push(`| Plan | revision ${run.plan.revision} (${run.plan.state}${run.plan.approvedRevision ? `, approved revision ${run.plan.approvedRevision}` : ""}) |`);
  L.push(`| Status | ${run.lifecycle}${run.control !== "RUNNING" && run.lifecycle !== "completed" ? ` (${run.control})` : ""} |`);
  L.push(`| Started | ${run.startedAt} |`);
  L.push(`| Ended | ${run.endedAt ? `${run.endedAt} (duration ${duration(run.startedAt, run.endedAt)})` : "not ended"} |`);
  if (run.outcome) L.push(`| Outcome | ${cell(run.outcome)} |`);
  if (run.knowledge) L.push(`| Knowledge | approved revision \`${run.knowledge.revision.slice(0, 12)}\`${run.knowledge.state !== "ready" ? ` (${run.knowledge.state})` : ""} |`);
  if (run.strategies.length) L.push(`| Strategies | ${cell(run.strategies.join(", "))} |`);
  L.push("");

  const c = r.counts;
  L.push("## Summary", "");
  L.push(`**${c.PASS} passed, ${c.FAIL} failed, ${c.BLOCKED} blocked, ${c.SKIPPED} skipped, ${c.NOT_RUN} not run** (${r.cases.length} cases, ${r.defects.length} defect(s) or failed assertion(s)).`, "");
  if (r.sessions.length) {
    L.push("Browser sessions:", "");
    for (const s of r.sessions) L.push(`- \`${s.sessionId}\`: profile \`${s.profileId}\`${s.role ? `, role ${inline(s.role)}` : ""}`);
    L.push("");
  }

  if (r.replay) L.push(...renderReplayMarkdown(r.replay, { inline, cell, link }));

  L.push("## Cases", "");
  if (!r.cases.length) L.push("No cases were recorded.", "");
  else {
    L.push("| Case ID | Title | Expected | Observed | Result | Evidence |", "|---|---|---|---|---|---|");
    for (const k of r.cases)
      L.push(
        `| ${k.id}${k.retestOf ? ` (retest of ${k.retestOf})` : ""} | ${cell(k.title)}${k.strategy ? ` _(${cell(k.strategy)})_` : ""}${k.rules ? `<br>rules: ${k.rules.join(", ")}` : ""} | ${cell(k.expected ?? "")} | ${cell(k.observed ?? k.note ?? "")} | ${k.result}${r.sessions.length > 1 && k.sessions ? `<br>_${cell(k.sessions.join(", "))}_` : ""} | ${k.evidence.map(link).join("<br>")} |`,
      );
    L.push("");
  }

  // Failures come right after the cases, before the long timeline (as in Allure and the Playwright HTML report).
  L.push("## Defects and blocked cases", "");
  if (!r.defects.length && !r.cases.some((k) => k.result === "BLOCKED")) L.push("No defects, failed assertions or blocked cases were recorded.", "");
  for (const d of r.defects) {
    L.push(`### #${d.seq}${d.caseId ? ` ${d.caseId}` : ""}: ${inline(d.summary)}`, "");
    L.push(`Source: ${d.source === "defect" ? "defect reported by the agent" : "failed assertion"}${d.sessionId ? `; session ${d.sessionId}` : ""}${d.role ? `, role ${inline(d.role)}` : ""}.`, "");
    if (d.reproSteps.length) {
      L.push("Steps to reproduce (as executed):", "");
      d.reproSteps.forEach((s, i) => L.push(`${i + 1}. ${inline(s.summary)} (#${s.seq})`));
      L.push("");
    }
    L.push(`- Expected: ${inline(d.expected ?? "not recorded")}`, `- Observed: ${inline(d.observed ?? "not recorded")}`);
    if (d.rules) L.push(`- Rules: ${d.rules.join(", ")}`);
    if (d.evidence.length) L.push(`- Evidence: ${d.evidence.map(link).join(", ")}`);
    L.push("");
  }
  for (const k of r.cases.filter((x) => x.result === "BLOCKED")) L.push(`- ${k.id} blocked${k.note ? `: ${inline(k.note)}` : ""}`);
  if (r.cases.some((x) => x.result === "BLOCKED")) L.push("");

  L.push("## Actual execution timeline", "");
  if (r.timeline.length) L.push(`Times are UTC, on ${r.timeline[0]!.ts.slice(0, 10)} unless a date is shown.`, "");
  if (!r.timeline.length) L.push("No events were recorded.", "");
  for (const e of r.timeline) {
    const who = [e.caseId, e.sessionId && `session ${e.sessionId}`, e.role && `role ${e.role}`, e.pageId && `page ${e.pageId}`].filter(Boolean).join(", ");
    let line = `- #${e.seq} ${clock(e.ts, r.timeline[0]!.ts)} **${e.actor}** ${e.type}${e.status ? ` [${e.status}]` : ""}${who ? ` (${inline(who)})` : ""}: ${inline(e.summary)}`;
    if (e.expected !== undefined || e.actual !== undefined) line += ` — expected: ${inline(e.expected ?? "—")}; observed: ${inline(e.actual ?? "—")}`;
    if (e.refSeq) line += ` (about #${e.refSeq})`;
    if (e.evidence?.length) line += ` — ${e.evidence.map(link).join(", ")}`;
    L.push(line);
  }
  L.push("");

  L.push("### Planned but not executed", "");
  const planned = r.cases.filter((k) => !k.executed);
  if (!planned.length) L.push("Every planned case has recorded activity.", "");
  else {
    for (const k of planned) L.push(`- ${k.id}: ${inline(k.title)} (${k.result})`);
    L.push("", "These cases were planned (see plan.md) but no steps were recorded for them.", "");
  }

  L.push("## Human interventions and retests", "");
  const section = (title: string, evs: RunEvent[], empty: string) => {
    L.push(`### ${title}`, "");
    if (!evs.length) L.push(empty);
    for (const e of evs) L.push(`- #${e.seq} ${e.ts} ${e.actor}${e.status ? ` [${e.status}]` : ""}: ${inline(e.summary)}${e.refSeq ? ` (about #${e.refSeq})` : ""}${e.evidence?.length ? ` — ${e.evidence.map(link).join(", ")}` : ""}`);
    L.push("");
  };
  section("Notes", r.notes, "No notes.");
  L.push("### Instructions", "");
  if (!r.instructions.length) L.push("No instructions.");
  for (const i of r.instructions)
    L.push(`- ${i.id} from ${inline(i.author)} at ${i.createdAt}: ${inline(i.text)} — **${i.state}**${i.acknowledgedAt ? ` at ${i.acknowledgedAt}` : ""}${i.response ? `; agent response: ${inline(i.response)}` : ""}`);
  L.push("");
  section("Manual interventions", r.interventions, "No manual interventions.");
  section("Control transitions", r.controls, "No control transitions.");
  section("Plan revisions", r.planRevisions, "No plan was recorded.");
  section("Uncertain operations and reconciliation", r.reconciliation, "No uncertain operations.");
  L.push("### Retests", "");
  const retests = r.cases.filter((k) => k.retestOf);
  if (!retests.length) L.push("No retests.");
  for (const k of retests) {
    const orig = r.cases.find((o) => o.id === k.retestOf);
    L.push(`- ${k.id} retested ${k.retestOf} (original result ${orig?.result ?? "unknown"}, unchanged): ${k.result}`);
  }
  L.push("");

  L.push("## Cleanup and remaining work", "");
  if (!r.cleanup.length) L.push("No cleanup was recorded.");
  for (const e of r.cleanup) L.push(`- #${e.seq} ${e.type === "cleanup" ? `cleanup${e.status ? ` [${e.status}]` : ""}` : "session closed"}: ${inline(e.summary)}`);
  L.push("", "### Limitations", "");
  if (!r.limitations.length) L.push("None recorded.");
  for (const l of r.limitations) L.push(`- ${inline(l)}`);
  L.push("");

  L.push("## Recommended Follow-up Tests", "");
  if (!r.followUps.length) L.push("No follow-up tests are recommended.", "");
  else {
    L.push("These tests were not run. They do not change the results above. Run one only when a human asks.", "");
    L.push("| Rules | Proposed test | Reason |", "|---|---|---|");
    for (const f of r.followUps) L.push(`| ${f.rules.join(", ") || "—"} | ${cell(f.test)} | ${cell(f.reason)} |`);
    L.push("");
  }
  return L.join("\n");
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

/** One-line text: no raw HTML, no line breaks. */
function inline(s: string): string {
  return s.replace(/\r?\n+/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").trim();
}

function cell(s: string): string {
  return inline(s).replace(/\|/g, "\\|");
}

/** Relative evidence link; the report sits in the run folder root. */
function link(rel: string): string {
  const safe = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  return `[${cell(safe.split("/").pop() ?? safe)}](<${safe.replace(/[<>]/g, "")}>)`;
}
