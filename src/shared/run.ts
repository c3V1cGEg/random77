import { z } from "zod";
import { RuleIdSchema } from "./knowledge.js";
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
    /** IDs of the knowledge rules the case checks. */
    rules: z.array(RuleIdSchema).max(20).optional(),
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
/** A generated value as used in a replay. Secrets are never listed. */
export const RealizedValueSchema = z
  .object({
    stepId: z.string(),
    rule: z.enum(["text", "email", "id", "number", "date"]),
    value: z.string().max(200),
    /** Date rule that produced it (dates only), e.g. "+3d Europe/Berlin iso". */
    detail: z.string().max(120).optional(),
  })
  .strict();
export type RealizedValue = z.infer<typeof RealizedValueSchema>;

export const ReplayDataSchema = z
  .object({
    generatorVersion: z.number().int().min(1),
    /** Seed and reference clock: a replay with the same two generates the same values. */
    seed: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    clock: z.string(),
    /** Namespace in generated names, email addresses and IDs. */
    namespace: z.string().regex(/^[a-z0-9]{4,12}$/),
    values: z.array(RealizedValueSchema).max(1000).default([]),
  })
  .strict();
export type ReplayData = z.infer<typeof ReplayDataSchema>;

/** A captured replay variable as persisted with the run. */
export const ReplayVarSchema = z
  .object({ value: z.string().max(500).optional(), reason: z.string().max(500).optional(), role: z.string(), caseId: z.string().optional(), stepId: z.string() })
  .strict();
export type ReplayVar = z.infer<typeof ReplayVarSchema>;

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
    /** The checkpoint the replay is waiting at for a human. */
    checkpoint: z
      .object({
        caseId: z.string(),
        stepId: z.string(),
        role: z.string(),
        instruction: z.string().max(500),
        expectedState: z.string().max(500),
        provides: z.array(z.string()).default([]),
        since: z.string(),
        until: z.string(),
      })
      .strict()
      .optional(),
    /** Test data of the replay: what reproduces its generated values, and the values it generated. */
    data: ReplayDataSchema.optional(),
    /** Variables captured so far (values read from the page and validated; never secrets), so a resumed replay keeps them. */
    vars: z.record(z.string(), ReplayVarSchema).optional(),
    /** Where an application restart interrupted the replay; set at startup, cleared when the replay resumes. */
    interrupted: z
      .object({ caseId: z.string(), stepId: z.string(), at: z.string(), /** The step changes data and its outcome is unknown. */ uncertain: z.boolean() })
      .strict()
      .optional(),
  })
  .strict();
export type ReplayInfo = z.infer<typeof ReplayInfoSchema>;

/** A follow-up test the agent recommends after a run (plan 003 §11). It is never started automatically. */
export const FollowUpSchema = z
  .object({
    rules: z.array(RuleIdSchema).max(20).default([]),
    test: z.string().trim().min(1).max(500),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export type FollowUp = z.infer<typeof FollowUpSchema>;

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
    /** The API spec revisions the run uses (plan 004 §8.2); a run keeps its revision when a newer one appears. */
    apiSpecs: z
      .array(z.object({ id: z.string(), revision: z.string(), version: z.string().optional(), sha256: z.string(), sourceUrl: z.string().optional() }).strict())
      .optional(),
    /** Mutation requests sent and not yet settled (plan 004 §5.6); after a restart each one is UNCERTAIN. */
    inFlight: z.array(z.object({ operationId: z.string(), tool: z.string(), summary: z.string(), at: z.string() }).strict()).default([]),
    reconcileRequired: z.boolean().default(false),
    lastSeq: z.number().int().nonnegative(),
    createdAt: z.string(),
    startedAt: z.string(),
    endedAt: z.string().optional(),
    outcome: z.string().max(2000).optional(),
    resumeOf: z.string().optional(),
    replay: ReplayInfoSchema.optional(),
    /** The approved knowledge revision the run was planned with (full commit ID). */
    knowledge: z.object({ revision: z.string().regex(/^[0-9a-f]{40,64}$/), state: z.string().max(32) }).strict().optional(),
    /** Recommended follow-up tests for the report; the last list given to test_run_report. */
    followUps: z.array(FollowUpSchema).max(20).optional(),
    /** Set while a human selects the run as evidence for knowledge extraction. Selecting starts nothing. */
    extraction: z.object({ selectedAt: z.string(), by: z.string().max(64) }).strict().optional(),
  })
  .strict();
export type RunRecord = z.infer<typeof RunRecordSchema>;

export type ResultCounts = Record<z.infer<typeof CaseResultSchema>, number>;

export function countResults(cases: { result: z.infer<typeof CaseResultSchema> }[]): ResultCounts {
  const counts: ResultCounts = { PASS: 0, FAIL: 0, BLOCKED: 0, SKIPPED: 0, NOT_RUN: 0 };
  for (const c of cases) counts[c.result]++;
  return counts;
}
