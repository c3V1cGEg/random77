import { z } from "zod";
import { CaseResultSchema, ControlStateSchema, InstructionStateSchema, PlanStateSchema, RunLifecycleSchema, RunModeSchema } from "./status.js";

export const CaseSchema = z
  .object({
    id: z.string(),
    title: z.string().max(300),
    strategy: z.string().max(64).optional(),
    result: CaseResultSchema,
    note: z.string().max(1000).optional(),
    /** A retest is its own case; the original result is never changed. */
    retestOf: z.string().optional(),
  })
  .strict();
export type TestCase = z.infer<typeof CaseSchema>;

export const InstructionSchema = z
  .object({
    id: z.string(),
    text: z.string().max(4000),
    state: InstructionStateSchema,
    createdAt: z.string(),
    author: z.string().max(64),
    deliveredAt: z.string().optional(),
    acknowledgedAt: z.string().optional(),
    response: z.string().max(1000).optional(),
  })
  .strict();
export type Instruction = z.infer<typeof InstructionSchema>;

export const UncertainOperationSchema = z
  .object({ operationId: z.string(), tool: z.string(), sessionId: z.string().optional(), reason: z.string(), at: z.string() })
  .strict();
export type UncertainOperation = z.infer<typeof UncertainOperationSchema>;

/** What a replay run replays (RD4, RD6): the exact scenario revision, its source run and the parameters. */
export const ReplayInfoSchema = z
  .object({
    scenarioId: z.string(),
    scenarioRevision: z.number().int().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    /** The run the scenario was recorded from. */
    replayOf: z.string().optional(),
    /** Non-secret run parameters. */
    params: z.record(z.string(), z.string().max(500)).default({}),
    /** Next step to execute. */
    position: z.object({ caseId: z.string(), stepId: z.string() }).strict().optional(),
  })
  .strict();
export type ReplayInfo = z.infer<typeof ReplayInfoSchema>;

/** Persisted run metadata (`run.json`). */
export const RunRecordSchema = z
  .object({
    id: z.string(),
    suiteId: z.string(),
    suiteName: z.string(),
    name: z.string(),
    task: z.string().max(4000).optional(),
    dir: z.string(),
    mode: RunModeSchema,
    lifecycle: RunLifecycleSchema,
    control: ControlStateSchema,
    stepMode: z.boolean(),
    plan: z.object({ state: PlanStateSchema, revision: z.number().int().nonnegative(), approvedRevision: z.number().int().nonnegative().optional() }).strict(),
    strategies: z.array(z.string()).default([]),
    skillVersion: z.string().optional(),
    environment: z.string().max(200).optional(),
    sessions: z
      .array(z.object({ sessionId: z.string(), profileId: z.string(), role: z.string().optional(), entryUrl: z.string().max(2048).optional() }).strict())
      .default([]),
    cases: z.array(CaseSchema).default([]),
    currentCaseId: z.string().optional(),
    instructions: z.array(InstructionSchema).default([]),
    uncertain: z.array(UncertainOperationSchema).default([]),
    reconcileRequired: z.boolean().default(false),
    lastSeq: z.number().int().nonnegative(),
    createdAt: z.string(),
    startedAt: z.string(),
    endedAt: z.string().optional(),
    outcome: z.string().max(2000).optional(),
    resumeOf: z.string().optional(),
    replay: ReplayInfoSchema.optional(),
  })
  .strict();
export type RunRecord = z.infer<typeof RunRecordSchema>;

export type ResultCounts = Record<z.infer<typeof CaseResultSchema>, number>;

export function countResults(cases: { result: z.infer<typeof CaseResultSchema> }[]): ResultCounts {
  const counts: ResultCounts = { PASS: 0, FAIL: 0, BLOCKED: 0, SKIPPED: 0, NOT_RUN: 0 };
  for (const c of cases) counts[c.result]++;
  return counts;
}
