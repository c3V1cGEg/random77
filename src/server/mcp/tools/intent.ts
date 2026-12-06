import type { Locator, Page } from "playwright";
import { z } from "zod";
import type { App } from "../../app.js";
import { ToolError } from "./runtime.js";
import { buildLocator, isAriaRole, type RefInfo, type Target } from "../../browser/index.js";
import { redact, safeUrlForLog } from "../../security/index.js";

/**
 * Structured intent of a recorded action or assertion (replay decision RD3). Stored in the event's
 * `data.intent`; the scenario recorder builds steps from it. A snapshot ref is evidence only: the
 * element it pointed to is described by a semantic target that works without the snapshot.
 */
export interface Intent {
  v: 1;
  tool: string;
  /** Semantic target (never a ref). */
  target?: Omit<Target, "ref">;
  /** The snapshot ref the agent used, kept as evidence. */
  ref?: string;
  /** Why the target cannot be replayed as recorded. */
  targetIssue?: "unresolved" | "ambiguous" | "positional";
  args?: Record<string, unknown>;
}

export const REDACTED_VALUE = "[REDACTED]";

/** Builds an intent; resolve the target with `describeElement` before the action changes the page. */
export function newIntent(tool: string, args?: Record<string, unknown>): Intent {
  const clean = args ? sanitizeArgs(args) : undefined;
  return { v: 1, tool, ...(clean && Object.keys(clean).length ? { args: clean } : {}) };
}

function sanitizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    if (k === "url" && typeof v === "string") out[k] = safeUrlForLog(v);
    else if (typeof v === "string") out[k] = redact(v);
    else if (Array.isArray(v)) out[k] = v.map((x) => (typeof x === "string" ? redact(x) : x));
    else out[k] = v;
  }
  return out;
}

export const VAR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * What an entered value is, for replay (RD3): fixed (the default), a run parameter, a variable
 * captured earlier with browser_capture, a generated value, or a secret from the environment.
 */
export const InputKindSchema = z
  .object({
    kind: z.enum(["fixed", "param", "var", "generated", "secret"]),
    name: z.string().regex(VAR_NAME).optional(),
    rule: z.enum(["text", "email", "id", "number", "date"]).optional(),
  })
  .strict()
  .refine((i) => !["param", "var", "secret"].includes(i.kind) || i.name !== undefined, { message: "input: name is required for param, var and secret" })
  .refine((i) => i.kind !== "generated" || i.rule !== undefined, { message: "input: rule is required for generated" })
  .describe("Replay: what the value is (default fixed).");
export type InputKind = z.infer<typeof InputKindSchema>;

/** A `var` input must name a variable captured earlier in the run. */
export function checkInput(app: App, runId: string, input: InputKind): void {
  // A sealed value is a credential the agent never saw: it is not typed into a page (§6.7).
  if (input.kind === "var" && input.name && app.vault.isSealed(runId, input.name))
    throw new ToolError(`variable '${input.name}' is sealed and cannot be typed into a page`, "BLOCKED", "SEALED_VARIABLE", "Sealed values are for API requests only.", "POLICY");
  if (input.kind === "var" && input.name && !(input.name in app.runs.variables(runId)))
    throw new ToolError(`variable '${input.name}' has not been captured in this run`, "ERROR", "INVALID_ARGS", "Capture it first with browser_capture, or declare the input as fixed or param.");
}

/** Marks a value as not storable: secrets, password fields and values that look like credentials. */
export async function protectValue(intent: Intent, key: string, value: string, loc: Locator | undefined, secret = false): Promise<void> {
  let sensitive = secret || redact(value) !== value;
  if (!sensitive && loc) {
    const a = await loc
      .evaluate((el) => ({ type: el.getAttribute("type"), autocomplete: el.getAttribute("autocomplete") }), undefined, { timeout: 1_000 })
      .catch(() => ({ type: null, autocomplete: null }));
    sensitive = a.type === "password" || /password|one-time-code/i.test(a.autocomplete ?? "");
  }
  if (sensitive) intent.args = { ...intent.args, [key]: REDACTED_VALUE, redacted: true };
}

/**
 * Describes the target semantically. A role/label/testId/text/placeholder target is kept as given
 * (positional `nth` is flagged). A ref is replaced by the role and accessible name its snapshot gave
 * the element, or its test ID or placeholder, provided that describes exactly one element on the page.
 */
export async function describeElement(intent: Intent, page: Page, target: Target, loc: Locator, refInfo?: RefInfo): Promise<void> {
  if (!target.ref) {
    intent.target = target;
    if (target.nth !== undefined) intent.targetIssue = "positional";
    return;
  }
  intent.ref = target.ref;
  const candidates: Omit<Target, "ref">[] = [];
  if (refInfo?.name && isAriaRole(refInfo.role)) candidates.push({ role: refInfo.role, name: refInfo.name, exact: true });
  const attrs = await loc
    .evaluate((el) => ({ testId: el.getAttribute("data-testid"), placeholder: el.getAttribute("placeholder") }), undefined, { timeout: 1_000 })
    .catch(() => ({ testId: null, placeholder: null }));
  if (attrs.testId) candidates.push({ testId: attrs.testId });
  if (attrs.placeholder) candidates.push({ placeholder: attrs.placeholder, exact: true });
  for (const c of candidates) {
    if ((await buildLocator(page, c as Target).count().catch(() => 0)) === 1) {
      intent.target = c;
      return;
    }
  }
  if (candidates[0]) {
    intent.target = candidates[0];
    intent.targetIssue = "ambiguous";
  } else intent.targetIssue = "unresolved";
}
