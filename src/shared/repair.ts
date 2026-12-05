import type { ScenarioTarget } from "./scenario.js";

// Adaptive replay: a target Claude Code proposed for a replayed step whose target was not found, and the human's decision.

/** Whether a proposed target matched exactly one element when it was proposed (read-only). */
export interface RepairProbe {
  matches: number;
  ok: boolean;
  url?: string;
  note?: string;
}

export interface RepairView {
  /** Sequence number of the proposal event in the replay run. */
  id: number;
  state: "proposed" | "approved" | "rejected";
  scenarioId: string;
  /** The revision the replay ran. */
  baseRevision: number;
  caseId: string;
  stepId: string;
  op: string;
  failure: { code: string; message: string; seq: number };
  before: ScenarioTarget;
  after: ScenarioTarget;
  rationale: string;
  proposedBy: string;
  proposedAt: string;
  changesCheck: boolean;
  probe?: RepairProbe;
  decidedBy?: string;
  decidedAt?: string;
  note?: string;
  /** The approved revision the repair was saved as. */
  revision?: number;
}
