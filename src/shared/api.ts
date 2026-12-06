import { z } from "zod";
import { ControlStateSchema, RunLifecycleSchema, PlanStateSchema } from "./status.js";
import { RunRecordSchema } from "./run.js";
import { RunEventSchema } from "./events.js";

/** HTTP API contracts shared by server and UI. */
export const RunSummarySchema = z
  .object({
    id: z.string(),
    suiteId: z.string(),
    name: z.string(),
    lifecycle: RunLifecycleSchema,
    control: ControlStateSchema,
    plan: PlanStateSchema,
    startedAt: z.string(),
    endedAt: z.string().optional(),
    counts: z.record(z.string(), z.number()),
    executing: z.boolean(),
    attached: z.boolean(),
    resumable: z.boolean(),
    /** Set for a replay run: the scenario revision it replays and the run it was recorded from. */
    replay: z.object({ scenarioId: z.string(), revision: z.number().int(), replayOf: z.string().optional() }).strict().optional(),
  })
  .strict();
export type RunSummary = z.infer<typeof RunSummarySchema>;

export const SuiteSummarySchema = z
  .object({ id: z.string(), name: z.string(), latestStatus: z.string(), lastRunAt: z.string(), runCount: z.number().int(), latestRunId: z.string().optional(), latestCounts: z.record(z.string(), z.number()).optional() })
  .strict();
export type SuiteSummary = z.infer<typeof SuiteSummarySchema>;

export const RunDetailSchema = z
  .object({ run: RunRecordSchema, plan: z.string(), executing: z.boolean(), attached: z.boolean(), pendingDialog: z.unknown().optional() })
  .strict();
export type RunDetail = z.infer<typeof RunDetailSchema>;

export const ControlActionSchema = z.enum(["pause", "resume", "step", "stop", "step_mode_on", "step_mode_off"]);
export type ControlAction = z.infer<typeof ControlActionSchema>;

export const ControlRequestSchema = z.object({ action: ControlActionSchema }).strict();
export const NoteRequestSchema = z.object({ text: z.string().min(1).max(4000), refSeq: z.number().int().positive().optional(), author: z.string().max(64).optional() }).strict();
export const InstructionRequestSchema = z.object({ text: z.string().min(1).max(4000), author: z.string().max(64).optional() }).strict();
export const PlanDecisionSchema = z.object({ decision: z.enum(["approve", "request_changes"]), revision: z.number().int().positive(), comment: z.string().max(4000).optional() }).strict();
/** The human's reconciliation after an operation with an unknown outcome (e.g. in a paused replay). */
export const ReconcileRequestSchema = z.object({ summary: z.string().min(1).max(2000), operationIds: z.array(z.string().max(32)).max(20).optional() }).strict();
export const ExtractionRequestSchema = z.object({ include: z.boolean(), author: z.string().max(64).optional() }).strict();
export const InterventionRequestSchema = z.object({ description: z.string().min(1).max(4000), sessionId: z.string().optional() }).strict();

export const SseEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("event"), event: RunEventSchema }),
  z.object({ kind: z.literal("run"), run: RunSummarySchema }),
]);
export type SseMessage = z.infer<typeof SseEventSchema>;

/** The report of a run, built from its saved events on request; `saved` is the last report written to the run folder. */
export interface RunReport {
  markdown: string;
  throughSeq: number;
  counts: Record<string, number>;
  files: string[];
  saved?: { at: string; throughSeq: number; stale: boolean };
}

/** One page of the runs selected for knowledge extraction; `next` is the cursor of the next page. */
export interface SelectedRuns {
  total: number;
  runs: { id: string; suite: string; name: string; selectedAt: string; outcome?: string; counts: Record<string, number> }[];
  next?: number;
}

/** The knowledge view of the UI (plan 003 §12): repository, branch, and the runs selected as evidence. */
export interface KnowledgeView {
  state: string;
  reason?: string;
  note?: string;
  repoPath?: string;
  remote?: string;
  approvedRef?: string;
  revision?: string;
  rules?: number;
  application?: string;
  errors?: string[];
  branch?: {
    name?: string;
    writable: boolean;
    writeRefused?: string;
    uncommitted: string[];
    rules: { id: string; title: string; change: string; path: string; from?: string }[];
    affected: { id: string; links: { to: string; type: string }[] }[];
    validation: { ok: boolean; errors: string[]; warnings: string[] };
    upstream?: { behind: number; commits: string[]; overlapping: string[]; hint?: string };
    prDescription: string;
  };
  selected: SelectedRuns;
}

export interface KnowledgeSearchResult {
  state: string;
  total: number;
  /** Rules that contain every word of a query with two or more words. */
  allWords?: number;
  rules: { id: string; title: string; kind: string; scope: string; tags: string[]; summary: string }[];
}
