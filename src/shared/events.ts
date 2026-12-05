import { z } from "zod";
import { ActorSchema } from "./status.js";

export const EVENT_TYPES = [
  "run.started",
  "run.attached",
  "run.detached",
  "run.interrupted",
  "run.resumed",
  "run.finished",
  "plan.revised",
  "plan.approved",
  "plan.changes_requested",
  "case.started",
  "case.result",
  "action",
  "assertion",
  "observation",
  "screenshot",
  "evidence",
  "defect",
  "dialog.opened",
  "dialog.resolved",
  "session.opened",
  "session.closed",
  "control",
  "note",
  "instruction.queued",
  "instruction.delivered",
  "instruction.acknowledged",
  "intervention",
  "uncertain",
  "reconciled",
  "cleanup",
  "report.generated",
  "capture",
  "checkpoint",
  "repair.proposed",
  "repair.approved",
  "repair.rejected",
] as const;
export const EventTypeSchema = z.enum(EVENT_TYPES);
export type EventType = z.infer<typeof EventTypeSchema>;

export const MAX_SUMMARY_CHARS = 500;

/** One persisted timeline event: the single source of truth for live timeline and reports (§9). */
export const RunEventSchema = z
  .object({
    seq: z.number().int().positive(),
    ts: z.string(),
    runId: z.string(),
    type: EventTypeSchema,
    actor: ActorSchema,
    summary: z.string().max(MAX_SUMMARY_CHARS),
    status: z.string().max(32).optional(),
    caseId: z.string().optional(),
    stepId: z.string().optional(),
    sessionId: z.string().optional(),
    pageId: z.string().optional(),
    role: z.string().optional(),
    operationId: z.string().optional(),
    tool: z.string().optional(),
    expected: z.string().max(2000).optional(),
    actual: z.string().max(2000).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    evidence: z.array(z.string()).optional(),
    refSeq: z.number().int().positive().optional(),
    /** IDs of the knowledge rules an assertion, defect or observation is about. */
    rules: z.array(z.string().max(64)).max(20).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type RunEvent = z.infer<typeof RunEventSchema>;
export type NewRunEvent = Omit<RunEvent, "seq" | "ts" | "runId">;
