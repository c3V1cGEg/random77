import type { RunEvent } from "../../shared/events.js";
import type { RunRecord } from "../../shared/run.js";
import type { Scenario, Step } from "../../shared/scenario.js";

/**
 * The replay part of a run report, built only from the run record, its events and the scenario
 * revision it ran (read and hash-checked by the caller). Nothing is re-executed. Generated values
 * are shown redacted, captured variables by name; secrets never reach the events in the first place.
 */
export interface ReplayStepReport {
  caseId: string;
  stepId: string;
  op: string;
  role: string;
  /** What the step does, from the scenario revision. */
  description: string;
  /** The semantic target the step is written with. */
  locator?: string;
  /** What the replay resolved it to, when recorded. */
  resolved?: string;
  /** The status the step ended with (tool status, checkpoint status or not run). */
  status: string;
  expected?: string;
  observed?: string;
  evidence: string[];
  /** Events of this step. */
  seqs: number[];
}

export interface ReplayCheckpointReport {
  caseId?: string;
  stepId: string;
  instruction?: string;
  expectedState?: string;
  status: string;
  /** The human's note from the intervention, if confirmed. */
  note?: string;
  seqs: number[];
}

export interface ReplayReport {
  scenario: { id: string; revision: number; sha256: string; title?: string; available: boolean; unavailableReason?: string };
  sourceRun?: string;
  params: Record<string, string>;
  environment: { origins: string[]; notes?: string; roles: { id: string; profileId: string }[] };
  data?: { generatorVersion: number; seed: string; clock: string; namespace: string; values: { stepId: string; rule: string; value: string; detail?: string }[] };
  variables: string[];
  steps: ReplayStepReport[];
  checkpoints: ReplayCheckpointReport[];
  cleanup: { policy: string; events: { seq: number; status?: string; summary: string; stepId?: string }[] };
  interrupted?: { caseId: string; stepId: string; at: string; uncertain: boolean };
}

/** Tools that observe rather than execute a step. */
const OBSERVING = new Set(["browser_snapshot", "browser_open", "browser_screenshot", "browser_console_logs", "browser_network_errors"]);

/** First two characters, the rest masked: enough to recognise a value in the application, not to copy it. */
export function redactGenerated(v: string): string {
  return v.length <= 4 ? "••••" : `${v.slice(0, 2)}${"•".repeat(Math.min(10, v.length - 2))}`;
}

function describe(s: Step): string {
  const { id: _i, op, sourceSeq: _s, note: _n, confirmed: _c, timeoutMs: _t, role: _r, target: _g, ...rest } = s as Step & Record<string, unknown>;
  const text = JSON.stringify(rest);
  return `${op}${text === "{}" ? "" : ` ${text.length > 300 ? `${text.slice(0, 299)}…` : text}`}`;
}

export function buildReplayReport(run: RunRecord, events: RunEvent[], scenario: Scenario | undefined, unavailableReason?: string): ReplayReport | undefined {
  const info = run.replay;
  if (!info) return undefined;
  const byStep = new Map<string, RunEvent[]>();
  for (const e of events) {
    if (!e.stepId) continue;
    const k = `${e.caseId ?? "cleanup"}/${e.stepId}`;
    byStep.set(k, [...(byStep.get(k) ?? []), e]);
  }
  const defaultRole = scenario?.roles[0]?.id ?? "";

  const stepReport = (caseId: string, s: Step): ReplayStepReport => {
    const evs = byStep.get(`${caseId}/${s.id}`) ?? [];
    // The step's own outcome: its checkpoint event, else the last tool call that is not an observation, else what the replay noted.
    const main =
      s.op === "checkpoint"
        ? evs.filter((e) => e.type === "checkpoint").at(-1)
        : (evs.filter((e) => e.tool && !OBSERVING.has(e.tool)).at(-1) ?? evs.filter((e) => e.type === "action" && e.actor === "replay").at(-1) ?? evs.filter((e) => e.type === "observation").at(-1));
    const intent = (main?.data as { intent?: { target?: unknown } } | undefined)?.intent;
    const target = (s as { target?: unknown }).target;
    const failedCheck = evs.find((e) => e.expected !== undefined || e.actual !== undefined);
    const shown = main?.expected !== undefined || main?.actual !== undefined ? main : failedCheck;
    return {
      caseId,
      stepId: s.id,
      op: s.op,
      role: s.role ?? defaultRole,
      description: describe(s),
      ...(target ? { locator: JSON.stringify(target) } : {}),
      ...(intent?.target && JSON.stringify(intent.target) !== JSON.stringify(target) ? { resolved: JSON.stringify(intent.target) } : {}),
      status: main?.status ?? (evs.length ? "recorded" : "not run"),
      ...(shown?.expected !== undefined ? { expected: shown.expected } : {}),
      ...(shown?.actual !== undefined ? { observed: shown.actual } : {}),
      evidence: [...new Set(evs.flatMap((e) => e.evidence ?? []))],
      seqs: evs.map((e) => e.seq),
    };
  };

  const steps: ReplayStepReport[] = scenario ? scenario.cases.flatMap((c) => c.steps.map((s) => stepReport(c.id, s))) : [];
  const cleanupSteps = scenario ? scenario.cleanup.steps.map((s) => stepReport("cleanup", s)) : [];

  // Checkpoints: from the scenario when available, from the events otherwise.
  const cpSteps = scenario ? scenario.cases.flatMap((c) => c.steps.filter((s) => s.op === "checkpoint").map((s) => ({ caseId: c.id, step: s }))) : [];
  const cpEvents = events.filter((e) => e.type === "checkpoint" || (e.type === "intervention" && e.stepId));
  const cpIds = scenario ? cpSteps.map((x) => `${x.caseId}/${x.step.id}`) : [...new Set(cpEvents.filter((e) => e.type === "checkpoint").map((e) => `${e.caseId ?? "cleanup"}/${e.stepId}`))];
  const checkpoints: ReplayCheckpointReport[] = cpIds.map((key) => {
    const [caseId, stepId] = key.split("/") as [string, string];
    const s = cpSteps.find((x) => x.caseId === caseId && x.step.id === stepId)?.step as (Step & { op: "checkpoint" }) | undefined;
    const evs = cpEvents.filter((e) => (e.caseId ?? "cleanup") === caseId && e.stepId === stepId);
    const note = evs.filter((e) => e.type === "intervention").at(-1);
    const noteText = (note?.data as { note?: unknown } | undefined)?.note;
    return {
      caseId,
      stepId,
      ...(s ? { instruction: s.instruction, expectedState: s.expectedState } : {}),
      status: evs.filter((e) => e.type === "checkpoint").at(-1)?.status ?? "not reached",
      ...(typeof noteText === "string" ? { note: noteText } : note ? { note: note.summary } : {}),
      seqs: evs.map((e) => e.seq),
    };
  });

  return {
    scenario: {
      id: info.scenarioId,
      revision: info.scenarioRevision,
      sha256: info.sha256,
      ...(scenario ? { title: scenario.title } : {}),
      available: scenario !== undefined,
      ...(scenario ? {} : { unavailableReason: unavailableReason ?? "the scenario revision could not be read" }),
    },
    ...(info.replayOf ? { sourceRun: info.replayOf } : {}),
    params: info.params ?? {},
    environment: { origins: scenario?.environment.origins ?? [], ...(scenario?.environment.notes ? { notes: scenario.environment.notes } : {}), roles: (scenario?.roles ?? []).map((r) => ({ id: r.id, profileId: r.profileId })) },
    ...(info.data
      ? {
          data: {
            generatorVersion: info.data.generatorVersion,
            seed: info.data.seed,
            clock: info.data.clock,
            namespace: info.data.namespace,
            values: info.data.values.map((v) => ({ stepId: v.stepId, rule: v.rule, value: redactGenerated(v.value), ...(v.detail ? { detail: v.detail } : {}) })),
          },
        }
      : {}),
    variables: Object.keys(info.vars ?? {}).sort(),
    steps: [...steps, ...cleanupSteps],
    checkpoints,
    cleanup: {
      policy: scenario?.cleanup.policy ?? "unknown",
      events: events.filter((e) => e.type === "cleanup").map((e) => ({ seq: e.seq, ...(e.status ? { status: e.status } : {}), summary: e.summary, ...(e.stepId ? { stepId: e.stepId } : {}) })),
    },
    ...(info.interrupted ? { interrupted: info.interrupted } : {}),
  };
}

/** Markdown for the replay sections; `inline`, `cell` and `link` are the report's own escapers. */
export function renderReplayMarkdown(r: ReplayReport, fmt: { inline: (s: string) => string; cell: (s: string) => string; link: (rel: string) => string }): string[] {
  const { inline, cell, link } = fmt;
  const L: string[] = [];
  L.push("## Replay", "");
  L.push("| | |", "|---|---|");
  L.push(`| Scenario | ${r.scenario.title ? `${cell(r.scenario.title)} ` : ""}(\`${r.scenario.id}\`) |`);
  L.push(`| Revision | r${r.scenario.revision} (sha256 \`${r.scenario.sha256.slice(0, 12)}…\`) |`);
  L.push(`| Source run | ${r.sourceRun ? `\`${r.sourceRun}\`` : "none (written by hand)"} |`);
  L.push(`| Environment | ${cell(r.environment.origins.join(", ") || "not available")}${r.environment.notes ? ` — ${cell(r.environment.notes)}` : ""} |`);
  L.push(`| Roles | ${cell(r.environment.roles.map((x) => `${x.id} → profile ${x.profileId}`).join(", ") || "not available")} |`);
  L.push(`| Parameters | ${cell(Object.entries(r.params).map(([k, v]) => `${k}=${v}`).join(", ") || "none")} |`);
  L.push(`| Captured variables | ${cell(r.variables.join(", ") || "none")} (values not shown) |`);
  L.push("");
  if (!r.scenario.available) L.push(`> The scenario revision is not available (${inline(r.scenario.unavailableReason ?? "unknown")}); steps are listed from the events only.`, "");
  if (r.interrupted) L.push(`> The replay was interrupted at ${r.interrupted.caseId}/${r.interrupted.stepId} at ${r.interrupted.at}${r.interrupted.uncertain ? "; that step's outcome is unknown" : ""}.`, "");

  L.push("### Steps as executed", "");
  if (!r.steps.length) L.push("No steps can be listed without the scenario revision; see the timeline.", "");
  else {
    L.push("| Case | Step | Role | Operation | Locator | Status | Expected | Observed | Evidence |", "|---|---|---|---|---|---|---|---|---|");
    for (const s of r.steps)
      L.push(
        `| ${s.caseId} | ${s.stepId} | ${cell(s.role)} | ${cell(s.description)} | ${cell(s.locator ?? "")}${s.resolved ? `<br>_resolved: ${cell(s.resolved)}_` : ""} | ${cell(s.status)} | ${cell(s.expected ?? "")} | ${cell(s.observed ?? "")} | ${s.evidence.map(link).join("<br>")}${s.seqs.length ? ` (#${s.seqs.join(", #")})` : ""} |`,
      );
    L.push("");
  }

  L.push("### Generated test data", "");
  if (!r.data) L.push("No test data was generated.", "");
  else {
    L.push(`Generator v${r.data.generatorVersion}, seed \`${r.data.seed}\`, clock ${r.data.clock}, namespace \`${r.data.namespace}\`. The same seed and clock generate the same values; values are shown redacted.`, "");
    for (const v of r.data.values) L.push(`- ${v.stepId} ${v.rule}${v.detail ? ` (${inline(v.detail)})` : ""}: ${v.value}`);
    L.push("");
  }

  L.push("### Checkpoints", "");
  if (!r.checkpoints.length) L.push("No checkpoints.", "");
  for (const c of r.checkpoints)
    L.push(`- ${c.caseId}/${c.stepId} **${c.status}**${c.instruction ? `: ${inline(c.instruction)}` : ""}${c.expectedState ? ` (expected: ${inline(c.expectedState)})` : ""}${c.note ? ` — human note: ${inline(c.note)}` : ""}${c.seqs.length ? ` (#${c.seqs.join(", #")})` : ""}`);
  if (r.checkpoints.length) L.push("");

  L.push("### Replay cleanup", "");
  L.push(`Policy: ${r.cleanup.policy.replace("_", " ")}.`, "");
  for (const e of r.cleanup.events) L.push(`- #${e.seq}${e.status ? ` [${e.status}]` : ""}: ${inline(e.summary)}`);
  if (r.cleanup.events.length) L.push("");
  return L;
}
