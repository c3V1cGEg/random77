import type { RunEvent } from "../../shared/events.js";
import type { RunRecord } from "../../shared/run.js";
import type { RepairProbe, RepairView } from "../../shared/repair.js";
import { ScenarioTargetSchema, type Scenario, type ScenarioTarget } from "../../shared/scenario.js";
import type { RunManager } from "../runs/manager.js";
import { redact, truncate } from "../security/index.js";
import type { ScenarioRepository } from "./repository.js";
import { validateScenario } from "./validator.js";

/**
 * Adaptive replay (§7, T26). After a replay could not find a step's target, Claude Code may propose
 * a new target for that step; a human approves or rejects it. Only the target of a step whose
 * target could not be resolved changes:
 * - a failed assertion is a result and is never repaired;
 * - no step, check, expected value, URL, role, profile or secret changes, so a repair cannot skip
 *   a check or broaden what the replay may do;
 * - refs and positional targets are refused.
 * Proposals and decisions are events of the replay run, recorded apart from its steps; an approved
 * repair becomes a new, approved scenario revision. The replayed revision never changes.
 */

/** Locator failures a repair may address; the codes the replay engine records as `ERROR:<code>`. */
export const REPAIRABLE_CODES = ["TARGET_MISSING", "TARGET_AMBIGUOUS", "TARGET_NOT_VISIBLE", "CONTAINER_MISSING", "CONTAINER_AMBIGUOUS", "REF_TARGET"] as const;
const REPAIRABLE = new Set<string>(REPAIRABLE_CODES);
/** Steps whose target is what a check reads: a new target changes what is checked. */
const CHECK_OPS = new Set(["assert", "wait", "capture"]);
const MAX_RATIONALE = 1000;

export type RepairErrorCode = "NOT_REPLAY" | "NOT_FINISHED" | "STEP_NOT_FOUND" | "NOT_REPAIRABLE" | "INVALID_TARGET" | "PENDING" | "REPAIR_NOT_FOUND" | "DECIDED" | "STALE";

export class RepairError extends Error {
  constructor(
    message: string,
    readonly code: RepairErrorCode,
  ) {
    super(message);
    this.name = "RepairError";
  }
}

/** A step the replay could not run because its target did not resolve to exactly one element. */
export interface RepairableFailure {
  caseId: string;
  caseTitle: string;
  stepId: string;
  op: string;
  role?: string;
  /** The step as replayed: its intent. */
  step: Record<string, unknown>;
  code: string;
  message: string;
  diagnostics: Record<string, unknown>;
  evidence: string[];
  /** Event of the failure in the replay run. */
  seq: number;
  /** The step's target is what a check reads. */
  changesCheck: boolean;
}

type Located = { caseId: string; caseTitle: string; step: Record<string, unknown> & { id: string; op: string; target?: ScenarioTarget; role?: string } };

function findStep(s: Scenario, stepId: string): Located | undefined {
  for (const c of s.cases) {
    const st = c.steps.find((x) => x.id === stepId);
    if (st) return { caseId: c.id, caseTitle: c.title, step: st as Located["step"] };
  }
  const st = s.cleanup.steps.find((x) => x.id === stepId);
  return st ? { caseId: "cleanup", caseTitle: "Cleanup", step: st as Located["step"] } : undefined;
}

/** Replaces the target of one step in a copy of a scenario document. */
function withTarget(doc: Scenario, stepId: string, target: ScenarioTarget): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(doc)) as Scenario;
  for (const st of [...copy.cases.flatMap((c) => c.steps), ...copy.cleanup.steps]) if (st.id === stepId) (st as { target?: ScenarioTarget }).target = target;
  return copy as unknown as Record<string, unknown>;
}

export type { RepairProbe, RepairView };

const issuesOf = (doc: unknown) => {
  const v = validateScenario(doc);
  return v.ok ? [] : v.issues;
};
const issueKey = (i: { path: string; code: string }) => `${i.code}@${i.path}`;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class ReplayRepairs {
  constructor(
    private readonly runs: RunManager,
    private readonly scenarios: ScenarioRepository,
  ) {}

  private replayRun(runId: string): RunRecord & { replay: NonNullable<RunRecord["replay"]> } {
    if (!this.runs.store.has(runId)) throw new RepairError(`run ${runId} does not exist`, "NOT_REPLAY");
    const run = this.runs.store.get(runId);
    if (!run.replay) throw new RepairError(`run ${runId} is not a replay; only a replay's failed targets can be repaired`, "NOT_REPLAY");
    return run as RunRecord & { replay: NonNullable<RunRecord["replay"]> };
  }

  private finishedReplay(runId: string) {
    const run = this.replayRun(runId);
    if (run.lifecycle !== "completed" && run.lifecycle !== "stopped") throw new RepairError(`replay ${runId} is ${run.lifecycle}; repairs are proposed after it has finished`, "NOT_FINISHED");
    return run;
  }

  /** Steps of a finished replay whose target could not be resolved, with their intent and diagnostics; other failures are listed as not repairable. */
  failures(runId: string): { scenarioId: string; revision: number; repairable: RepairableFailure[]; notRepairable: { caseId?: string; stepId?: string; reason: string }[] } {
    const run = this.finishedReplay(runId);
    const { scenario } = this.scenarios.read(run.replay.scenarioId, run.replay.scenarioRevision);
    const repairable: RepairableFailure[] = [];
    const notRepairable: { caseId?: string; stepId?: string; reason: string }[] = [];
    for (const e of this.runs.store.events(runId)) {
      if (e.actor !== "replay" || !e.stepId || !e.status) continue;
      const code = e.status.startsWith("ERROR:") ? e.status.slice(6) : undefined;
      if (code && REPAIRABLE.has(code)) {
        const at = findStep(scenario, e.stepId);
        if (!at) continue;
        repairable.push({
          caseId: at.caseId,
          caseTitle: at.caseTitle,
          stepId: e.stepId,
          op: at.step.op,
          ...(at.step.role ? { role: at.step.role } : {}),
          step: at.step,
          code,
          message: e.actual ?? e.summary,
          diagnostics: (e.data?.diagnostics as Record<string, unknown>) ?? {},
          evidence: e.evidence ?? [],
          seq: e.seq,
          changesCheck: CHECK_OPS.has(at.step.op),
        });
      } else if (e.type === "assertion" && /^FAIL/.test(e.status)) {
        notRepairable.push({ ...(e.caseId ? { caseId: e.caseId } : {}), stepId: e.stepId, reason: "the assertion failed: that is a result of the replay, not a locator problem, and is never repaired" });
      }
    }
    return { scenarioId: run.replay.scenarioId, revision: run.replay.scenarioRevision, repairable, notRepairable };
  }

  /** Records a proposed target for a failed step as an event of the replay run. Nothing else changes until a human approves it. */
  /**
   * Checks a proposed target without recording anything: the step must have a target failure in the
   * replay, the target must be semantic, differ from the one that failed and keep the scenario valid,
   * and no other repair of the step may be waiting.
   */
  check(runId: string, stepId: string, rawTarget: unknown): { failure: RepairableFailure; scenarioId: string; revision: number; target: ScenarioTarget } {
    const f = this.failures(runId);
    const failure = f.repairable.filter((x) => x.stepId === stepId).at(-1);
    if (!failure) {
      const why = f.notRepairable.find((x) => x.stepId === stepId)?.reason;
      throw new RepairError(why ? `step ${stepId}: ${why}` : `step ${stepId} has no target failure in replay ${runId}; only steps whose target could not be found or was ambiguous can be repaired`, why ? "NOT_REPAIRABLE" : "STEP_NOT_FOUND");
    }
    const parsed = ScenarioTargetSchema.safeParse(rawTarget);
    if (!parsed.success) throw new RepairError(`invalid target: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`.slice(0, 500), "INVALID_TARGET");
    const target = parsed.data;
    if (target.ref) throw new RepairError("a snapshot ref cannot be replayed; give role and name, label, test ID, text or placeholder", "INVALID_TARGET");
    if (target.nth !== undefined) throw new RepairError("a positional target (nth) is not a repair; scope the target with within instead", "INVALID_TARGET");
    const before = (failure.step.target ?? {}) as ScenarioTarget;
    if (sameJson(before, target)) throw new RepairError("the proposed target is the one that failed", "INVALID_TARGET");
    const { scenario } = this.scenarios.read(f.scenarioId, f.revision);
    this.checkDocument(scenario, stepId, target);
    if (this.list(runId).some((r) => r.state === "proposed" && r.stepId === stepId)) throw new RepairError(`a repair of step ${stepId} is already waiting for the human`, "PENDING");
    return { failure, scenarioId: f.scenarioId, revision: f.revision, target };
  }

  /** Records a proposed target for a failed step as an event of the replay run. Nothing else changes until a human approves it. */
  propose(runId: string, input: { stepId: string; target: unknown; rationale: string; proposedBy: string; probe?: RepairProbe }): RepairView {
    const { failure, scenarioId, revision, target } = this.check(runId, input.stepId, input.target);
    const before = (failure.step.target ?? {}) as ScenarioTarget;
    const rationale = truncate(redact(input.rationale.trim()), MAX_RATIONALE);
    const ev = this.runs.event(runId, {
      type: "repair.proposed",
      actor: "agent",
      summary: truncate(redact(`repair proposed for step ${input.stepId}: ${rationale}`), 400),
      caseId: failure.caseId,
      stepId: input.stepId,
      ...(failure.role ? { sessionId: failure.role } : {}),
      expected: truncate(JSON.stringify(target), 400),
      actual: truncate(failure.message, 400),
      data: {
        repair: {
          scenarioId,
          baseRevision: revision,
          op: failure.op,
          failure: { code: failure.code, message: truncate(failure.message, 400), seq: failure.seq },
          before,
          after: target,
          rationale,
          proposedBy: truncate(redact(input.proposedBy), 100),
          changesCheck: failure.changesCheck,
          ...(input.probe ? { probe: input.probe } : {}),
        },
      },
    });
    return this.get(runId, ev.seq);
  }

  /** The repair applied to `scenario` must not add any validation issue. */
  private checkDocument(scenario: Scenario, stepId: string, target: ScenarioTarget): Record<string, unknown> {
    const doc = withTarget(scenario, stepId, target);
    const before = new Set(issuesOf(scenario).map(issueKey));
    const added = issuesOf(doc).filter((i) => !before.has(issueKey(i)));
    if (added.length) throw new RepairError(`the repaired scenario would not be valid: ${added.map((i) => `${i.code} at ${i.path}: ${i.message}`).join("; ")}`.slice(0, 600), "INVALID_TARGET");
    return doc;
  }

  list(runId: string): RepairView[] {
    this.replayRun(runId);
    const events = this.runs.store.events(runId, { types: ["repair.proposed", "repair.approved", "repair.rejected"] });
    const out = new Map<number, RepairView>();
    for (const e of events) {
      if (e.type === "repair.proposed") {
        const v = viewOf(e);
        if (v) out.set(e.seq, v);
        continue;
      }
      const d = e.data?.decision as { repair: number; by: string; note?: string; revision?: number } | undefined;
      const v = d && out.get(d.repair);
      if (!v) continue;
      Object.assign(v, { state: e.type === "repair.approved" ? "approved" : "rejected", decidedBy: d.by, decidedAt: e.ts, ...(d.note ? { note: d.note } : {}), ...(d.revision ? { revision: d.revision } : {}) });
    }
    return [...out.values()];
  }

  get(runId: string, repairId: number): RepairView {
    const r = this.list(runId).find((x) => x.id === repairId);
    if (!r) throw new RepairError(`replay ${runId} has no repair ${repairId}`, "REPAIR_NOT_FOUND");
    return r;
  }

  /**
   * The human approves a repair: the target change is applied to the scenario's latest revision and
   * saved as a new, approved revision. Refused when the latest revision is not approved or its step
   * changed since the replayed revision, so a repair never overwrites someone else's edit.
   */
  approve(runId: string, repairId: number, by: string, note?: string): { repair: RepairView; revision: number } {
    const r = this.pending(runId, repairId);
    const latest = this.scenarios.read(r.scenarioId);
    if (latest.revision.state !== "approved") throw new RepairError(`revision ${latest.revision.revision} of the scenario is a draft; review it before approving repairs`, "STALE");
    const base = this.scenarios.read(r.scenarioId, r.baseRevision);
    const was = findStep(base.scenario, r.stepId);
    const now = findStep(latest.scenario, r.stepId);
    if (!was || !now || !sameJson(was.step, now.step)) throw new RepairError(`step ${r.stepId} changed after revision ${r.baseRevision}; the repair no longer applies`, "STALE");
    const doc = this.checkDocument(latest.scenario, r.stepId, r.after);
    const who = truncate(redact(by), 100);
    const why = note?.trim() ? truncate(redact(note.trim()), MAX_RATIONALE) : undefined;
    const saved = this.scenarios.addRevision(r.scenarioId, {
      doc,
      createdBy: `${r.proposedBy} (repair approved by ${who})`.slice(0, 100),
      note: truncate(`Repair of step ${r.stepId} from replay ${runId}: ${r.rationale}${why ? ` — ${why}` : ""}`, 1000),
    });
    this.scenarios.approve(r.scenarioId, saved.revision.revision, who);
    this.runs.event(runId, {
      type: "repair.approved",
      actor: "human",
      summary: truncate(`repair of step ${r.stepId} approved by ${who}; saved as revision ${saved.revision.revision}${why ? `: ${why}` : ""}`, 400),
      caseId: r.caseId,
      stepId: r.stepId,
      data: { decision: { repair: repairId, by: who, revision: saved.revision.revision, ...(why ? { note: why } : {}) } },
    });
    return { repair: this.get(runId, repairId), revision: saved.revision.revision };
  }

  reject(runId: string, repairId: number, by: string, note: string): RepairView {
    const r = this.pending(runId, repairId);
    const who = truncate(redact(by), 100);
    const why = truncate(redact(note.trim()), MAX_RATIONALE);
    this.runs.event(runId, {
      type: "repair.rejected",
      actor: "human",
      summary: truncate(`repair of step ${r.stepId} rejected by ${who}: ${why}`, 400),
      caseId: r.caseId,
      stepId: r.stepId,
      data: { decision: { repair: repairId, by: who, note: why } },
    });
    return this.get(runId, repairId);
  }

  private pending(runId: string, repairId: number): RepairView {
    const r = this.get(runId, repairId);
    if (r.state !== "proposed") throw new RepairError(`repair ${repairId} was already ${r.state}`, "DECIDED");
    return r;
  }
}

function viewOf(e: RunEvent): RepairView | undefined {
  const d = e.data?.repair as Omit<RepairView, "id" | "state" | "caseId" | "stepId" | "proposedAt"> | undefined;
  if (!d || !e.stepId) return undefined;
  return { id: e.seq, state: "proposed", caseId: e.caseId ?? "", stepId: e.stepId, proposedAt: e.ts, ...d };
}
