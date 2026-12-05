import { z } from "zod";
import { CaseIdSchema, RunIdSchema, ScenarioIdSchema, SessionIdSchema, SuiteIdSchema } from "./ids.js";

/**
 * Replay scenario, schema version 1 (docs/replay-decisions.md, RD1–RD10). One JSON document per
 * revision. The schema checks structure; `validateScenario` (server) adds the rules that need the
 * whole document: references, order of captures, positional targets, secrets and unsafe values.
 */
export const SCENARIO_SCHEMA_VERSION = 1;

export const NameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, "expected a name like orderId");

/**
 * A captured variable. Scope `run` keeps it for later cases and cleanup, `case` only until its case
 * ends. Only a `shared` variable may be used by a role (browser session) other than the one that
 * captured it, e.g. an ID the requester captures and the approver searches for. An `owned` variable
 * identifies data the scenario itself creates; cleanup steps that change data must target such data.
 */
export const ScenarioVariableSchema = z
  .object({
    name: NameSchema,
    type: z.enum(["string", "integer", "id"]),
    scope: z.enum(["run", "case"]).default("run"),
    shared: z.boolean().default(false),
    /** Identifies data this scenario creates (e.g. the new order's ID); only such data may be cleaned up. */
    owned: z.boolean().default(false),
  })
  .strict();
export type ScenarioVariable = z.infer<typeof ScenarioVariableSchema>;
export const StepIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/, "expected a step ID like s01");
const Text = (max: number) => z.string().min(1).max(max);

// Values (RD2) ----------------------------------------------------------------------------------

export const GENERATE_KINDS = ["text", "email", "id", "number", "date"] as const;

export const GenerateSchema = z
  .object({
    kind: z.enum(GENERATE_KINDS),
    prefix: z.string().max(40).regex(/^[A-Za-z0-9 ._-]*$/).optional(),
    length: z.number().int().min(4).max(32).optional(),
    min: z.number().int().optional(),
    max: z.number().int().optional(),
    /** date: days from today. */
    offsetDays: z.number().int().min(-3650).max(3650).optional(),
    timeZone: z.string().max(64).optional(),
    format: z.enum(["iso", "dmy", "mdy"]).optional(),
  })
  .strict()
  .refine((g) => g.min === undefined || g.max === undefined || g.min <= g.max, { message: "generate: min must not exceed max" });
export type Generate = z.infer<typeof GenerateSchema>;

export type Value =
  | { literal: string }
  | { param: string }
  | { var: string }
  | { generate: Generate }
  | { secret: string }
  | { concat: Value[] };

export const ValueSchema: z.ZodType<Value> = z.lazy(() =>
  z.union([
    z.object({ literal: z.string().max(5000) }).strict(),
    z.object({ param: NameSchema }).strict(),
    z.object({ var: NameSchema }).strict(),
    z.object({ generate: GenerateSchema }).strict(),
    z.object({ secret: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "expected an environment variable name") }).strict(),
    z.object({ concat: z.array(ValueSchema).min(2).max(10) }).strict(),
  ]),
);

// Targets (RD3, RD8) ----------------------------------------------------------------------------

export const ScenarioContainerSchema = z
  .object({
    role: z.string().max(40).optional(),
    name: z.string().max(200).optional(),
    label: z.string().max(200).optional(),
    testId: z.string().max(200).optional(),
    hasText: ValueSchema.optional(),
  })
  .strict();

/** Like a tool target, but `within.hasText` may be a value (e.g. a captured ID). `ref` is accepted only to be refused by the validator with a clear message. */
export const ScenarioTargetSchema = z
  .object({
    ref: z.string().max(40).optional(),
    role: z.string().max(40).optional(),
    name: z.string().max(200).optional(),
    label: z.string().max(200).optional(),
    testId: z.string().max(200).optional(),
    text: z.string().max(200).optional(),
    placeholder: z.string().max(200).optional(),
    exact: z.boolean().optional(),
    nth: z.number().int().min(0).max(100).optional(),
    within: ScenarioContainerSchema.optional(),
  })
  .strict();
export type ScenarioTarget = z.infer<typeof ScenarioTargetSchema>;

// Steps -----------------------------------------------------------------------------------------

export const SCENARIO_OPS = ["navigate", "click", "fill", "select", "press", "wait", "assert", "capture", "switch_session", "screenshot", "checkpoint", "dialog"] as const;
export type ScenarioOp = (typeof SCENARIO_OPS)[number];

export const CHECKS = ["visible", "hidden", "enabled", "disabled", "checked", "unchecked", "text", "exactText", "value", "count", "url", "title"] as const;

/** A check of the page state after a checkpoint, like an assert step. */
export const PostconditionSchema = z
  .object({ check: z.enum(CHECKS), target: ScenarioTargetSchema.optional(), expected: z.union([ValueSchema, z.number()]).optional() })
  .strict();

const stepBase = {
  id: StepIdSchema,
  /** Role whose session the step runs in; defaults to the case's (or scenario's) first role. */
  role: SessionIdSchema.optional(),
  note: z.string().max(500).optional(),
  /** A human confirmed this step as recorded (needed for positional targets). */
  confirmed: z.boolean().optional(),
  /** Source event in the recorded run. */
  sourceSeq: z.number().int().min(1).optional(),
  timeoutMs: z.number().int().min(0).max(120_000).optional(),
};

const step = <O extends ScenarioOp, T extends z.ZodRawShape>(op: O, shape: T) => z.object({ op: z.literal(op), ...stepBase, ...shape }).strict();

export const StepSchema = z.discriminatedUnion("op", [
  step("navigate", { url: ValueSchema }),
  step("click", { target: ScenarioTargetSchema, double: z.boolean().optional() }),
  step("fill", { target: ScenarioTargetSchema, value: ValueSchema }),
  step("select", { target: ScenarioTargetSchema, values: z.array(ValueSchema).min(1).max(20) }),
  step("press", { key: z.string().min(1).max(40), target: ScenarioTargetSchema.optional() }),
  step("wait", { check: z.enum(CHECKS), target: ScenarioTargetSchema.optional(), expected: z.union([ValueSchema, z.number()]).optional() }),
  step("assert", { check: z.enum(CHECKS), target: ScenarioTargetSchema.optional(), expected: z.union([ValueSchema, z.number()]).optional() }),
  step("capture", {
    name: NameSchema,
    source: z.enum(["text", "value", "url"]),
    target: ScenarioTargetSchema.optional(),
    pattern: z.string().min(1).max(200).optional(),
    type: z.enum(["string", "integer", "id"]).default("string"),
  }),
  step("switch_session", {}),
  step("screenshot", { name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "expected a plain file name without path") }),
  /**
   * A manual step: the replay waits with the browsers open until a human did it and confirmed. Then
   * the postconditions are checked, and the human supplies the values of `provides`.
   */
  step("checkpoint", {
    instruction: Text(500),
    expectedState: Text(500),
    postconditions: z.array(PostconditionSchema).max(10).optional(),
    provides: z.array(NameSchema).max(10).optional(),
  }),
  /** Answers the JavaScript dialog the previous step opened. */
  step("dialog", {
    action: z.enum(["accept", "dismiss"]),
    promptText: ValueSchema.optional(),
    expectType: z.enum(["alert", "confirm", "prompt", "beforeunload"]).optional(),
    expectMessage: ValueSchema.optional(),
  }),
]);
export type Step = z.infer<typeof StepSchema>;

// Scenario --------------------------------------------------------------------------------------

export const ScenarioRoleSchema = z
  .object({
    /** Role name, also the replay session ID, e.g. requester. */
    id: SessionIdSchema,
    profileId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
    description: z.string().max(300).optional(),
  })
  .strict();

export const ScenarioParamSchema = z
  .object({
    name: NameSchema,
    description: z.string().max(300).optional(),
    default: z.string().max(500).optional(),
    required: z.boolean().optional(),
  })
  .strict();

export const ScenarioCaseSchema = z
  .object({
    id: CaseIdSchema,
    title: Text(300),
    steps: z.array(StepSchema).min(1).max(500),
  })
  .strict();

export const ScenarioSchema = z
  .object({
    schemaVersion: z.literal(SCENARIO_SCHEMA_VERSION),
    id: ScenarioIdSchema,
    suiteId: SuiteIdSchema,
    revision: z.number().int().min(1),
    title: Text(300),
    description: z.string().max(4000).optional(),
    sourceRun: RunIdSchema.optional(),
    skillVersion: z.string().max(32).optional(),
    environment: z
      .object({
        /** Origins the replay needs; all must be allowed by the server's policy. */
        origins: z.array(z.string().url().max(300)).min(1).max(20),
        notes: z.string().max(2000).optional(),
      })
      .strict(),
    roles: z.array(ScenarioRoleSchema).min(1).max(10),
    params: z.array(ScenarioParamSchema).max(50).default([]),
    /** Variables the scenario captures, with their types. */
    variables: z.array(ScenarioVariableSchema).max(50).default([]),
    cases: z.array(ScenarioCaseSchema).min(1).max(200),
    cleanup: z
      .object({
        policy: z.enum(["none", "best_effort", "required"]),
        steps: z.array(StepSchema).max(100).default([]),
      })
      .strict()
      .default({ policy: "none", steps: [] }),
  })
  .strict();
export type Scenario = z.infer<typeof ScenarioSchema>;
export type ScenarioInput = z.input<typeof ScenarioSchema>;

// Repository metadata (RD4, RD5, RD9) -----------------------------------------------------------

/** Something the recorder or validator could not turn into a reliable step. Blocks approval. */
export const ScenarioGapSchema = z
  .object({
    code: z.string().regex(/^[A-Z_]{2,40}$/),
    message: z.string().max(500),
    path: z.string().max(200).optional(),
    stepId: StepIdSchema.optional(),
    sourceSeq: z.number().int().min(1).optional(),
  })
  .strict();
export type ScenarioGap = z.infer<typeof ScenarioGapSchema>;

export const RevisionStateSchema = z.enum(["draft", "approved"]);

export const ScenarioRevisionMetaSchema = z
  .object({
    revision: z.number().int().min(1),
    state: RevisionStateSchema,
    createdAt: z.string(),
    createdBy: z.string().max(100),
    /** SHA-256 of the revision file, so a replay run can reference exactly what it ran. */
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    gaps: z.array(ScenarioGapSchema).max(500),
    /** Gaps of the previous revision that the author of this one marked as resolved without changing the step. */
    resolvedGaps: z.array(ScenarioGapSchema).max(500).optional(),
    note: z.string().max(1000).optional(),
    approvedAt: z.string().optional(),
    approvedBy: z.string().max(100).optional(),
  })
  .strict();
export type ScenarioRevisionMeta = z.infer<typeof ScenarioRevisionMetaSchema>;

export const ScenarioMetaSchema = z
  .object({
    id: ScenarioIdSchema,
    suiteId: SuiteIdSchema,
    title: Text(300),
    sourceRun: RunIdSchema.optional(),
    createdAt: z.string(),
    revisions: z.array(ScenarioRevisionMetaSchema).min(1),
  })
  .strict();
export type ScenarioMeta = z.infer<typeof ScenarioMetaSchema>;

/** What a replay run records about the scenario it ran. */
export const ScenarioRefSchema = z.object({ scenarioId: ScenarioIdSchema, revision: z.number().int().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type ScenarioRef = z.infer<typeof ScenarioRefSchema>;
