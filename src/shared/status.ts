import { z } from "zod";

/** Case result statuses (decision D1). */
export const CaseResultSchema = z.enum(["PASS", "FAIL", "BLOCKED", "SKIPPED", "NOT_RUN"]);
export type CaseResult = z.infer<typeof CaseResultSchema>;

/** Run lifecycle, independent of MCP client sessions. */
export const RunLifecycleSchema = z.enum(["active", "interrupted", "stopped", "completed"]);
export type RunLifecycle = z.infer<typeof RunLifecycleSchema>;

/** Run-control gate states (§5, §9). */
export const ControlStateSchema = z.enum(["RUNNING", "PAUSE_REQUESTED", "PAUSED", "STOPPED", "REPLAN_REQUIRED"]);
export type ControlState = z.infer<typeof ControlStateSchema>;

export const PlanStateSchema = z.enum(["none", "awaiting_approval", "approved", "changes_requested"]);
export type PlanState = z.infer<typeof PlanStateSchema>;

/** `replay`: the run replays an approved scenario revision; its plan is the scenario (RD6). */
export const RunModeSchema = z.enum(["interactive", "autonomous", "replay"]);
export type RunMode = z.infer<typeof RunModeSchema>;

/** `replay`: the deterministic replay executor (RD10). */
export const ActorSchema = z.enum(["agent", "human", "server", "replay"]);
export type Actor = z.infer<typeof ActorSchema>;

export const InstructionStateSchema = z.enum(["queued", "delivered", "acknowledged"]);
export type InstructionState = z.infer<typeof InstructionStateSchema>;

/** Compact tool result status codes. BLOCKED is never a failed assertion. */
export const ToolStatusSchema = z.enum([
  "OK", // operation completed
  "FAILED", // assertion evaluated and did not hold
  "ERROR", // tool/browser/validation error (not an application verdict)
  "BLOCKED", // run control or policy prevented the operation; no side effects
  "DIALOG_PENDING", // a JavaScript dialog suspended the operation
  "TIMEOUT", // bounded wait elapsed
  "UNCERTAIN", // outcome unknown; reconcile before further mutations
]);
export type ToolStatus = z.infer<typeof ToolStatusSchema>;

/** Reasons accompanying BLOCKED results. */
export const BlockReasonSchema = z.enum([
  "PAUSE_REQUESTED",
  "PAUSED",
  "STOPPED",
  "REPLAN_REQUIRED",
  "PLAN_NOT_APPROVED",
  "NOT_ATTACHED",
  "RUN_NOT_ACTIVE",
  "INSTRUCTIONS_PENDING",
  "RECONCILE_REQUIRED",
  "DIALOG_PENDING",
  "POLICY",
  "SHUTTING_DOWN",
  "AUTH_REQUIRED",
]);
export type BlockReason = z.infer<typeof BlockReasonSchema>;
