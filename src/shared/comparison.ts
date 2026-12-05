/**
 * Comparison of a replay with its source run (the recorded run, or an earlier replay of the same
 * scenario), by case and by step. A result change is claimed only for a case whose assertions and
 * preconditions are equivalent in both runs; anything else is reported as not comparable, with why.
 */

export type StepOutcome = "pass" | "fail" | "not_run" | "manual";

/**
 * - `fixed`: failed in the source run, passes in the replay.
 * - `new_failure`: passed in the source run, fails in the replay.
 * - `unchanged_pass` / `unchanged_fail`: same result in both runs.
 * - `inconclusive`: equivalent case, but one side is blocked, skipped or did not run.
 * - `not_comparable`: the case's checks or preconditions differ; no regression or fix is claimed.
 * - `only_in_source` / `only_in_replay`: the case exists on one side only.
 */
export type CaseVerdict = "fixed" | "new_failure" | "unchanged_pass" | "unchanged_fail" | "inconclusive" | "not_comparable" | "only_in_source" | "only_in_replay";

export interface StepComparison {
  index: number;
  op: string;
  /** Short description of what the step does or checks. */
  label: string;
  sourceStepId?: string;
  replayStepId?: string;
  source: StepOutcome;
  replay: StepOutcome;
  /** Only for assertions of equivalent cases. */
  change?: "fixed" | "new_failure";
}

export interface InterventionRef {
  seq: number;
  stepId?: string;
  summary: string;
}

export interface CaseComparison {
  caseId: string;
  title: string;
  source?: string;
  replay?: string;
  equivalent: boolean;
  verdict: CaseVerdict;
  /** Why the case is not comparable, or why the result is inconclusive. */
  reasons: string[];
  /** Assertions of the source case that the replay does not make (removed or not reached). */
  skippedChecks: string[];
  steps: StepComparison[];
  interventions: { source: InterventionRef[]; replay: InterventionRef[] };
}

export interface RunComparison {
  sourceRun: string;
  replayRun: string;
  scenarioId: string;
  /** What the source side's steps come from: the recording of the source run, or the revision an earlier replay ran. */
  baseline: { kind: "recording"; run: string } | { kind: "revision"; revision: number };
  revision: { source?: number; replay: number; changed: boolean; changedCases: string[] };
  summary: Record<CaseVerdict, number> & { skippedChecks: number; interventions: { source: number; replay: number } };
  cases: CaseComparison[];
  /** Plain statement of what the comparison does and does not claim. */
  notes: string[];
}
