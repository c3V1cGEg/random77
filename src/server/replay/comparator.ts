import type { CaseComparison, CaseVerdict, InterventionRef, RunComparison, StepComparison, StepOutcome } from "../../shared/comparison.js";
import type { RunEvent } from "../../shared/events.js";
import type { RunRecord } from "../../shared/run.js";
import { StepSchema, type Scenario, type Step } from "../../shared/scenario.js";
import { truncate } from "../security/index.js";
import type { RunStore } from "../runs/store.js";
import { recordScenario } from "./recorder.js";
import type { ScenarioRepository } from "./repository.js";

export type CompareErrorCode = "RUN_NOT_FOUND" | "NOT_A_REPLAY" | "NO_SOURCE" | "NOT_COMPARABLE";

export class CompareError extends Error {
  constructor(
    message: string,
    readonly code: CompareErrorCode,
  ) {
    super(message);
  }
}

/** Step fields that do not change what a step does or checks. */
const COSMETIC = new Set(["id", "note", "confirmed", "sourceSeq", "timeoutMs"]);
/** Steps that check the page; everything else is a precondition of the checks after it. */
const isCheck = (s: Step) => s.op === "assert" || (s.op === "checkpoint" && (s.postconditions?.length ?? 0) > 0);
/** Tools that observe rather than execute a step; a step's own outcome is the last event of another tool. */
const OBSERVING = new Set(["browser_snapshot", "browser_open", "browser_screenshot", "browser_console_logs", "browser_network_errors"]);

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  return v;
}

/** A URL value without its query string and fragment: literal text from the first `?` or `#` on is dropped. */
function withoutQuery(v: unknown): unknown {
  const cut = (t: string) => t.split(/[?#]/)[0]!;
  const o = v as { literal?: unknown; concat?: unknown[] } | undefined;
  if (typeof o?.literal === "string") return { literal: cut(o.literal) };
  if (Array.isArray(o?.concat)) {
    const parts: unknown[] = [];
    for (const p of o.concat) {
      const lit = (p as { literal?: unknown }).literal;
      if (typeof lit === "string" && /[?#]/.test(lit)) {
        parts.push({ literal: cut(lit) });
        break;
      }
      parts.push(p);
    }
    return parts.length === 1 ? parts[0] : { concat: parts };
  }
  return v;
}

/**
 * What a step does or checks, independent of its ID, notes and source reference. `stripQuery`
 * compares a navigation by origin and path only: the recorder never stores query strings, so a
 * revision that adds the query back to a recorded navigation still does what the source run did.
 */
function stepKey(s: Step, stripQuery = false, defaultRole?: string): string {
  const parsed = StepSchema.safeParse(s);
  const step = { ...((parsed.success ? parsed.data : s) as Record<string, unknown>) };
  if (defaultRole && step.role === undefined) step.role = defaultRole;
  if (stripQuery && step.op === "navigate") step.url = withoutQuery(step.url);
  return JSON.stringify(canonical(Object.fromEntries(Object.entries(step).filter(([k]) => !COSMETIC.has(k)))));
}

function label(s: Step): string {
  const { id: _i, op, sourceSeq: _s, note: _n, confirmed: _c, timeoutMs: _t, ...rest } = s as Step & Record<string, unknown>;
  return truncate(`${op} ${JSON.stringify(rest)}`, 200);
}

function outcome(status: string | undefined): StepOutcome {
  if (status === undefined || status === "waiting" || status === "interrupted") return "not_run";
  if (status === "OK" || status === "passed") return "pass";
  return "fail";
}

const caseOutcome = (r: string | undefined) => (r === "PASS" ? "pass" : r === "FAIL" ? "fail" : "other");

/** Step outcomes of a run that executed scenario steps (a replay), by case and step ID. */
function replayOutcomes(events: RunEvent[]): Map<string, StepOutcome> {
  const out = new Map<string, StepOutcome>();
  for (const e of events) {
    if (!e.stepId) continue;
    const key = `${e.caseId ?? "cleanup"}/${e.stepId}`;
    if (e.type === "checkpoint") out.set(key, e.status === "passed" ? "manual" : outcome(e.status));
    else if (e.tool && !OBSERVING.has(e.tool)) out.set(key, outcome(e.status));
  }
  return out;
}

function interventions(events: RunEvent[], caseId: string): InterventionRef[] {
  return events.filter((e) => e.type === "intervention" && e.caseId === caseId).map((e) => ({ seq: e.seq, ...(e.stepId ? { stepId: e.stepId } : {}), summary: truncate(e.summary, 300) }));
}

/** Parameters a step reads. */
function paramsOf(s: Step): string[] {
  return [...JSON.stringify(s).matchAll(/"param":"([A-Za-z][A-Za-z0-9_]*)"/g)].map((m) => m[1]!);
}

export interface CompareInput {
  source: RunRecord;
  sourceEvents: RunEvent[];
  replay: RunRecord;
  replayEvents: RunEvent[];
  /** The revision the replay ran. */
  scenario: Scenario;
  /** The revision the source ran, when the source is itself a replay. */
  sourceScenario?: Scenario;
}

/**
 * Compares a replay with its source run. A case is equivalent when both sides make the same checks
 * after the same preconditions (the same steps in the same order, ignoring IDs and notes, with the
 * same parameter values); only then is a fix or a new failure claimed.
 */
export function compareRuns(input: CompareInput): RunComparison {
  const { source, replay, scenario } = input;
  if (!replay.replay) throw new CompareError(`run ${replay.id} is not a replay`, "NOT_A_REPLAY");
  const fromReplay = input.sourceScenario !== undefined;
  if (fromReplay && source.replay?.scenarioId !== replay.replay.scenarioId) throw new CompareError(`run ${source.id} did not replay scenario ${replay.replay.scenarioId}`, "NOT_COMPARABLE");
  if (!fromReplay && scenario.sourceRun !== source.id) throw new CompareError(`scenario ${scenario.id} was not recorded from run ${source.id}`, "NOT_COMPARABLE");

  // Source-side steps: what the source run did, as the recorder reads it (failed checks included), or the revision an earlier replay ran.
  const recorded = fromReplay ? undefined : recordScenario(source, input.sourceEvents, { keepFailedChecks: true });
  const baseCases = fromReplay ? input.sourceScenario!.cases : (recorded!.doc.cases as Scenario["cases"]);
  /** Recorded navigations whose query string the recorder dropped. */
  const queryDropped = new Set((recorded?.gaps ?? []).filter((g) => g.code === "QUERY_DROPPED" && g.stepId).map((g) => g.stepId!));
  // In a scenario with one role, a step without a role runs as that role.
  const onlyRole = (roles: unknown) => (Array.isArray(roles) && roles.length === 1 ? (roles[0] as { id?: string }).id : undefined);
  const baseRole = onlyRole(fromReplay ? input.sourceScenario!.roles : recorded!.doc.roles);
  const curRole = onlyRole(scenario.roles);
  const bySeq = new Map(input.sourceEvents.map((e) => [e.seq, e]));
  const sourceReplayed = fromReplay ? replayOutcomes(input.sourceEvents) : undefined;
  const sourceStatus = (caseId: string, s: Step): StepOutcome => {
    if (sourceReplayed) return sourceReplayed.get(`${caseId}/${s.id}`) ?? "not_run";
    if (s.op === "checkpoint") return "manual";
    const e = s.sourceSeq ? bySeq.get(s.sourceSeq) : undefined;
    return e ? outcome(e.status) : "not_run";
  };
  const replayStatus = replayOutcomes(input.replayEvents);
  const sp = source.replay?.params ?? {};
  const rp = replay.replay.params ?? {};
  const changedParams = fromReplay ? new Set([...new Set([...Object.keys(sp), ...Object.keys(rp)])].filter((k) => sp[k] !== rp[k])) : new Set<string>();

  const caseIds = [...new Set([...baseCases.map((c) => c.id), ...scenario.cases.map((c) => c.id)])];
  const cases: CaseComparison[] = [];
  for (const caseId of caseIds) {
    const base = baseCases.find((c) => c.id === caseId);
    const cur = scenario.cases.find((c) => c.id === caseId);
    const srcCase = source.cases.find((c) => c.id === caseId);
    const repCase = replay.cases.find((c) => c.id === caseId);
    const title = cur?.title ?? base?.title ?? srcCase?.title ?? caseId;
    const iv = { source: interventions(input.sourceEvents, caseId), replay: interventions(input.replayEvents, caseId) };
    const results = { ...(srcCase ? { source: srcCase.result } : {}), ...(repCase ? { replay: repCase.result } : {}) };
    if (!base || !cur) {
      const only: CaseVerdict = base ? "only_in_source" : "only_in_replay";
      const reason = base ? "the replayed revision has no such case" : "the source run has no such case";
      cases.push({ caseId, title, ...results, equivalent: false, verdict: only, reasons: [reason], skippedChecks: base ? base.steps.filter(isCheck).map(label) : [], steps: [], interventions: iv });
      continue;
    }

    const reasons: string[] = [];
    const baseKeys = base.steps.map((s) => stepKey(s, false, baseRole));
    const curKeys = cur.steps.map((s, i) => {
      const b = base.steps[i];
      return stepKey(s, b !== undefined && b.op === "navigate" && queryDropped.has(b.id), curRole);
    });
    const baseChecks = base.steps.filter(isCheck).map((s) => stepKey(s, false, baseRole));
    const curChecks = cur.steps.filter(isCheck).map((s) => stepKey(s, false, curRole));
    const removed = base.steps.filter((s, i) => isCheck(s) && !curChecks.includes(baseKeys[i]!));
    const added = cur.steps.filter((s, i) => isCheck(s) && !baseChecks.includes(curKeys[i]!));
    if (removed.length) reasons.push(`${removed.length} check(s) of the source run are not in the replayed revision`);
    if (added.length) reasons.push(`the replayed revision adds ${added.length} check(s)`);
    const sameSteps = baseKeys.length === curKeys.length && baseKeys.every((k, i) => k === curKeys[i]);
    if (!sameSteps && !removed.length && !added.length) reasons.push("the preconditions differ: steps were added, removed, reordered or changed");
    const params = [...new Set(cur.steps.flatMap(paramsOf))].filter((p) => changedParams.has(p));
    if (params.length) reasons.push(`parameter value(s) differ: ${params.join(", ")}`);
    const equivalent = reasons.length === 0;

    const steps: StepComparison[] = [];
    if (equivalent)
      cur.steps.forEach((c, i) => {
        const b = base.steps[i]!;
        const so = sourceStatus(caseId, b);
        const ro = replayStatus.get(`${caseId}/${c.id}`) ?? "not_run";
        const change = isCheck(c) && so === "fail" && ro === "pass" ? "fixed" : isCheck(c) && so === "pass" && ro === "fail" ? "new_failure" : undefined;
        steps.push({ index: i, op: c.op, label: label(c), sourceStepId: b.id, replayStepId: c.id, source: so, replay: ro, ...(change ? { change } : {}) });
      });
    // Checks of the source run the replay does not make: removed from the revision, or not reached.
    const skipped = equivalent ? steps.filter((s, i) => isCheck(cur.steps[i]!) && s.source !== "not_run" && s.replay === "not_run").map((s) => s.label) : removed.map(label);

    let verdict: CaseVerdict;
    const so = caseOutcome(srcCase?.result);
    const ro = caseOutcome(repCase?.result);
    if (!equivalent) verdict = "not_comparable";
    else if (so === "other" || ro === "other") {
      verdict = "inconclusive";
      reasons.push(`results are ${srcCase?.result ?? "missing"} and ${repCase?.result ?? "missing"}; only PASS and FAIL are compared`);
    } else if (so === ro) verdict = so === "pass" ? "unchanged_pass" : "unchanged_fail";
    else verdict = so === "fail" ? "fixed" : "new_failure";
    if (equivalent && skipped.length) reasons.push(`${skipped.length} check(s) did not run in the replay`);
    cases.push({ caseId, title, ...results, equivalent, verdict, reasons, skippedChecks: skipped, steps, interventions: iv });
  }

  const verdicts: CaseVerdict[] = ["fixed", "new_failure", "unchanged_pass", "unchanged_fail", "inconclusive", "not_comparable", "only_in_source", "only_in_replay"];
  const summary = {
    ...(Object.fromEntries(verdicts.map((v) => [v, cases.filter((c) => c.verdict === v).length])) as Record<CaseVerdict, number>),
    skippedChecks: cases.reduce((n, c) => n + c.skippedChecks.length, 0),
    interventions: { source: cases.reduce((n, c) => n + c.interventions.source.length, 0), replay: cases.reduce((n, c) => n + c.interventions.replay.length, 0) },
  };
  const changedCases = cases.filter((c) => c.verdict === "not_comparable" || c.verdict === "only_in_source" || c.verdict === "only_in_replay").map((c) => c.caseId);
  const sourceRev = source.replay?.scenarioRevision;
  return {
    sourceRun: source.id,
    replayRun: replay.id,
    scenarioId: replay.replay.scenarioId,
    baseline: fromReplay ? { kind: "revision", revision: sourceRev! } : { kind: "recording", run: source.id },
    revision: { ...(fromReplay ? { source: sourceRev! } : {}), replay: replay.replay.scenarioRevision, changed: fromReplay ? sourceRev !== replay.replay.scenarioRevision : changedCases.length > 0, changedCases },
    summary,
    cases,
    notes: [
      "A fix or a new failure is claimed only for cases whose checks and preconditions are equivalent in both runs.",
      "Cases that are not comparable keep their own results; a difference there is not a regression.",
      ...(summary.interventions.source || summary.interventions.replay ? ["Manual interventions are listed per case; a case passed through a manual step is not automated evidence."] : []),
    ],
  };
}

/** Loads both runs and the scenario revisions, then compares. `sourceId` defaults to the run the scenario was recorded from. */
export function compareStored(store: RunStore, repo: ScenarioRepository, replayId: string, sourceId?: string): RunComparison {
  const get = (id: string) => {
    try {
      return store.get(id);
    } catch {
      throw new CompareError(`run ${id} not found`, "RUN_NOT_FOUND");
    }
  };
  const replay = get(replayId);
  if (!replay.replay) throw new CompareError(`run ${replayId} is not a replay`, "NOT_A_REPLAY");
  const sid = sourceId ?? replay.replay.replayOf;
  if (!sid) throw new CompareError(`replay ${replayId} has no source run; give one to compare with`, "NO_SOURCE");
  const source = get(sid);
  const scenario = repo.read(replay.replay.scenarioId, replay.replay.scenarioRevision).scenario;
  const sourceScenario = source.replay ? repo.read(source.replay.scenarioId, source.replay.scenarioRevision).scenario : undefined;
  return compareRuns({ source, sourceEvents: store.events(source.id), replay, replayEvents: store.events(replay.id), scenario, ...(sourceScenario ? { sourceScenario } : {}) });
}
