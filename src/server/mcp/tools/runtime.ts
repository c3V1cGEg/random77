import type { NewRunEvent } from "../../../shared/events.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { errors as pwErrors } from "playwright";
import type { App } from "../../app.js";
import type { Admission, OperationContext, OperationKind, SettledOutcome } from "../../execution/index.js";
import { SessionError } from "../../browser/index.js";
import { PolicyError, redact, scrubOutgoing, truncate } from "../../security/index.js";
import { ID_PREFIX, newId } from "../../../shared/ids.js";
import type { BlockReason, ToolStatus } from "../../../shared/status.js";
import { ToolResultSchema, type ToolResult } from "../../../shared/tools.js";
import type { Intent } from "./intent.js";

export interface ToolDeps {
  app: App;
  /** Transport identity of the calling MCP client (not a run or browser session ID). */
  clientSessionId: () => string | undefined;
}

/** Error raised by tool logic with an explicit tool status and actionable hint. */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly status: ToolStatus = "ERROR",
    readonly code?: string,
    readonly hint?: string,
    readonly reason?: BlockReason,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

/**
 * Binding between browser operations and test runs (gate admission, event recording). The
 * default binding admits everything; the run manager replaces it (§5, §6).
 */
export interface RunBinding {
  admit(runId: string | undefined, kind: OperationKind, clientId: string | undefined, tool?: string): Admission;
  onAdmitted(runId: string | undefined, kind: OperationKind): void;
  onSettled(runId: string | undefined, kind: OperationKind): void;
  recordTool(runId: string | undefined, rec: ToolRecord): void;
  /** Records a non-tool timeline event (e.g. a dialog opening) for a run. */
  recordEvent(runId: string | undefined, ev: NewRunEvent): void;
  /** Absolute artifact directory for evidence of a run (or the ad-hoc directory without a run). */
  artifactDir(runId: string | undefined): string;
}

export interface ToolRecord {
  tool: string;
  op: string;
  kind: OperationKind;
  status: ToolStatus;
  summary: string;
  sessionId?: string;
  pageId?: string;
  durationMs?: number;
  evidence?: string[];
  reason?: BlockReason;
  code?: string;
  expected?: string;
  actual?: string;
  error?: string;
  /** Structured intent for replay (RD3); only recorded for actions and assertions. */
  intent?: Intent;
  /** Extra structured event data (e.g. a captured variable). */
  data?: Record<string, unknown>;
  /** IDs of the knowledge rules the operation checks. */
  rules?: string[];
}

export function permissiveBinding(artifactRoot: string): RunBinding {
  return {
    admit: () => ({ ok: true }),
    onAdmitted: () => {},
    onSettled: () => {},
    recordTool: () => {},
    recordEvent: () => {},
    artifactDir: () => `${artifactRoot}/adhoc`,
  };
}

const MAX_ERROR = 400;

export function cleanError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  // Playwright messages carry multi-line call logs; keep the first meaningful line only.
  const first = msg.split("\n").find((l) => l.trim() && !l.startsWith("Call log")) ?? msg;
  return truncate(redact(first.replace(/\u001b\[[0-9;]*m/g, "").trim()), MAX_ERROR);
}

/** A Playwright timeout that happened after the input was sent, according to its call log. */
export function isDispatchedTimeout(e: unknown): boolean {
  return e instanceof pwErrors.TimeoutError && /performing \w+ action|\w+ action done|waiting for scheduled navigations/.test(e.message);
}

/** Maps any thrown error to a compact, actionable result (§6 structured error model). */
export function errorResult(e: unknown, kind: OperationKind, op?: string): ToolResult {
  const base = op ? { op } : {};
  if (e instanceof ToolError) return { ...base, status: e.status, ...(e.reason ? { reason: e.reason } : {}), ...(e.code ? { code: e.code } : {}), error: cleanError(e), ...(e.hint ? { hint: e.hint } : {}) };
  if (e instanceof PolicyError) return { ...base, status: "BLOCKED", reason: "POLICY", error: cleanError(e), hint: "The target is outside the configured policy; do not try to work around it." };
  if (e instanceof SessionError) return { ...base, status: "ERROR", code: e.code, error: cleanError(e) };
  // Playwright's call log tells whether the input was already sent when the time ran out (for
  // example a click whose handler froze the page). Then the effect is unknown, not absent.
  if (kind === "mutation" && isDispatchedTimeout(e))
    return {
      ...base,
      status: "UNCERTAIN",
      error: cleanError(e),
      hint: "The input was sent but the action did not finish; its effect is unknown. Inspect the page (browser_snapshot/browser_assert) before any further mutation. Do not blindly repeat.",
    };
  if (e instanceof pwErrors.TimeoutError)
    return {
      ...base,
      status: "TIMEOUT",
      error: cleanError(e),
      hint: kind === "mutation" ? "The action did not start (target not found or not actionable). Take a fresh browser_snapshot before retrying." : "Condition not met in time. Re-check the page state.",
    };
  const msg = cleanError(e);
  if (/strict mode violation/i.test(msg))
    return { ...base, status: "ERROR", code: "AMBIGUOUS_TARGET", error: msg, hint: "Several elements match. Use a more specific role+name, scope it with within (e.g. the row that contains a known value), or use a snapshot ref." };
  if (/Target page, context or browser has been closed|Target closed/i.test(msg))
    return { ...base, status: "ERROR", code: "PAGE_CLOSED", error: msg, hint: "Restore the session with browser_open, then take a fresh snapshot." };
  return { ...base, status: "ERROR", error: msg };
}

/**
 * What an operation acts on. A browser channel (the default when `sessionId` is set) watches
 * JavaScript dialogs and recovers an unresponsive page; an API channel sends HTTP requests and has
 * neither. Both go through the same scheduler queue and run gate, so the timeline order is the real order.
 */
export type OpChannel = { kind: "browser"; sessionId: string; pageId?: string } | { kind: "api"; clientId: string };

export interface OpRequest<T> {
  tool: string;
  kind: OperationKind;
  runId?: string;
  sessionId?: string;
  pageId?: string;
  channel?: OpChannel;
  timeoutMs?: number;
  run: (ctx: OperationContext, op: string) => Promise<T>;
  /** Builds the compact OK payload and summary from the value. */
  ok?: (value: T) => Omit<ToolResult, "status"> & { status?: ToolStatus };
  summary?: (value: T | undefined, status: ToolStatus) => string;
  evidence?: (value: T) => string[] | undefined;
  onLateSettle?: (outcome: SettledOutcome<T>) => void;
  /** Intent recorded with the event; filled in by `run` while the target is resolved. */
  intent?: Intent;
  /** Extra event data from the operation's value. */
  data?: (value: T) => Record<string, unknown> | undefined;
  /** Runs after the operation's event is recorded (only when the operation returned a value). */
  after?: (value: T, result: ToolResult) => void;
  /** IDs of the knowledge rules the operation checks. */
  rules?: string[];
}

/** Scheduler reservation while a dialog suspends an operation: only dialog and lifecycle work. */
export const dialogReservation = (spec: { kind: OperationKind }) => spec.kind === "dialog" || spec.kind === "lifecycle";

function mapOutcome<T>(req: OpRequest<T>, op: string, outcome: { status: "ok"; value: T } | { status: "error"; error: Error } | { status: "abandoned" }): ToolResult {
  if (outcome.status === "ok") {
    const payload = req.ok ? req.ok(outcome.value) : {};
    return { status: "OK", op, ...payload } as ToolResult;
  }
  if (outcome.status === "error") return errorResult(outcome.error, req.kind, op);
  return { status: "UNCERTAIN", op, error: "operation was abandoned after it did not settle", hint: "Inspect the state before any further mutation." };
}

/**
 * Executes exactly one browser or API operation through the scheduler and run gate, and maps the outcome
 * to the compact tool result envelope. A JavaScript dialog raised during the operation suspends it
 * and answers DIALOG_PENDING; the final outcome is delivered later via browser_handle_dialog.
 */
export async function execute<T>(deps: ToolDeps, req: OpRequest<T>): Promise<ToolResult> {
  const { app } = deps;
  const binding = app.runBinding;
  const op = newId(ID_PREFIX.operation);
  const timeoutMs = req.timeoutMs ?? app.config.timeouts.operationMs;
  if (req.channel?.kind === "browser" && req.sessionId === undefined) req = { ...req, sessionId: req.channel.sessionId, ...(req.channel.pageId ? { pageId: req.channel.pageId } : {}) };
  const browserChannel = req.channel?.kind !== "api";
  const pageOp = browserChannel && req.sessionId !== undefined && req.kind !== "lifecycle" && req.kind !== "dialog";
  let late: ((r: ToolResult) => void) | undefined;
  let durationMs: number | undefined;
  let value: T | undefined;
  const record = (result: ToolResult, v: T | undefined, d: number | undefined) =>
    binding.recordTool(req.runId, {
      tool: req.tool,
      op,
      kind: req.kind,
      status: result.status,
      summary: truncate(req.summary ? req.summary(v, result.status) : `${req.tool} ${result.status}${result.error ? `: ${result.error}` : ""}`, 500),
      ...(req.sessionId ? { sessionId: req.sessionId } : {}),
      ...(req.pageId ? { pageId: req.pageId } : {}),
      ...(d !== undefined ? { durationMs: d } : {}),
      ...(v !== undefined && req.evidence ? { evidence: req.evidence(v) ?? [] } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(typeof result.code === "string" ? { code: result.code } : {}),
      ...(result.expected !== undefined ? { expected: String(result.expected) } : {}),
      ...(result.actual !== undefined ? { actual: String(result.actual) } : {}),
      ...(typeof result.error === "string" ? { error: result.error } : {}),
      ...(req.intent && req.runId ? { intent: req.intent } : {}),
      ...(req.rules?.length ? { rules: req.rules } : {}),
      ...(v !== undefined && req.data && req.runId && (result.status === "OK" || result.status === "FAILED") ? { data: req.data(v) ?? {} } : {}),
    });
  const started = Date.now();
  const outcome = await app.scheduler.submit<T>({
    id: op,
    kind: req.kind,
    label: req.tool,
    ...(req.runId ? { runId: req.runId } : {}),
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    timeoutMs,
    admit: () => {
      if (pageOp) {
        const d = app.dialogs.current(req.sessionId);
        if (d) return { ok: false, reason: "DIALOG_PENDING", detail: `dialog ${d.id} (${d.type}) is pending on ${d.sessionId}/${d.pageId}` };
      }
      return binding.admit(req.runId, req.kind, deps.clientSessionId(), req.tool);
    },
    onAdmitted: () => binding.onAdmitted(req.runId, req.kind),
    onSettled: () => binding.onSettled(req.runId, req.kind),
    run: async (ctx) => {
      const unwatch = pageOp
        ? app.dialogs.watch(req.sessionId!, op, (rec) => {
            if (ctx.suspended) return;
            app.dialogs.setTriggerStatus(op, "suspended");
            binding.recordEvent(req.runId, {
              type: "dialog.opened",
              actor: "server",
              summary: truncate(`${rec.type} dialog ${rec.id} opened during ${req.tool}: ${rec.message}`, 500),
              sessionId: rec.sessionId,
              pageId: rec.pageId,
              operationId: op,
              tool: req.tool,
              data: { dialogId: rec.id, dialogType: rec.type },
            });
            app.suspendedOps.set(op, new Promise<ToolResult>((r) => (late = r)));
            ctx.suspend(app.dialogs.toPayload(rec), dialogReservation as never);
          })
        : () => {};
      try {
        return await req.run(ctx, op);
      } catch (e) {
        // Input sent, no completion: if the page has stopped responding (a script loops), the session
        // is unreliable. Recover it here, still inside the queue, before any other operation runs.
        if (browserChannel && req.kind === "mutation" && req.sessionId && !ctx.suspended && isDispatchedTimeout(e)) await app.recoverIfUnresponsive(req.sessionId, req.pageId, `${op} (${req.tool})`);
        throw e;
      } finally {
        unwatch();
      }
    },
    onLateSettle: (o) => {
      const result = mapOutcome(req, op, o);
      app.dialogs.setTriggerStatus(op, o.status === "ok" ? "completed" : o.status === "error" ? "failed" : "uncertain");
      record(result, o.status === "ok" ? o.value : undefined, Date.now() - started);
      req.onLateSettle?.(o);
      late?.(result);
    },
  });
  let result: ToolResult;
  switch (outcome.status) {
    case "ok":
      value = outcome.value;
      durationMs = outcome.durationMs;
      result = mapOutcome(req, op, outcome);
      break;
    case "error":
      durationMs = outcome.durationMs;
      result = mapOutcome(req, op, outcome);
      break;
    case "blocked":
      result = { status: "BLOCKED", reason: outcome.reason, ...(outcome.detail ? { error: outcome.detail } : {}), hint: blockedHint(outcome.reason) };
      break;
    case "timeout":
      durationMs = outcome.durationMs;
      result =
        req.kind === "mutation"
          ? { status: "UNCERTAIN", op, error: `operation exceeded ${timeoutMs} ms; its effect is unknown`, hint: browserChannel ? "Inspect the page (browser_snapshot/browser_assert) before any further mutation. Do not blindly repeat." : "The request was sent; check the state with GET requests and record a reconcile event. Do not repeat the request." }
          : { status: "TIMEOUT", op, error: `operation exceeded ${timeoutMs} ms` };
      break;
    case "suspended":
      durationMs = outcome.durationMs;
      result = { status: "DIALOG_PENDING", op, ...(outcome.info as object), hint: "Call browser_handle_dialog with this dialog ID. Do not repeat the triggering action." };
      break;
  }
  record(result, value, durationMs);
  if (value !== undefined && req.after && (result.status === "OK" || result.status === "FAILED")) req.after(value, result);
  return result;
}

export function blockedHint(reason: BlockReason): string {
  switch (reason) {
    case "PAUSED":
    case "PAUSE_REQUESTED":
      return "The human paused the run. Call test_run_wait_for_resume; do not retry.";
    case "STOPPED":
      return "The run was stopped. Do not continue testing; report the outcome.";
    case "REPLAN_REQUIRED":
      return "A revised plan awaits human approval; only observations are allowed. Call test_run_wait_for_resume.";
    case "PLAN_NOT_APPROVED":
      return "Submit the plan with test_run_event(type='plan') if not done, then wait for approval with test_run_wait_for_resume.";
    case "INSTRUCTIONS_PENDING":
      return "Read pending human instructions (test_run_read what='instructions'), then acknowledge them with test_run_event(type='acknowledge') before mutating.";
    case "RECONCILE_REQUIRED":
      return "A previous operation is UNCERTAIN; inspect the state and record a reconcile event.";
    case "DIALOG_PENDING":
      return "A JavaScript dialog is pending; handle it with browser_handle_dialog first.";
    case "NOT_ATTACHED":
      return "Attach to the run with test_run_attach first.";
    default:
      return "Blocked without side effects; do not try to work around it.";
  }
}

export const MAX_RESULT_CHARS = 60_000;

export function toCallResult(r: ToolResult, tool = "tool"): CallToolResult {
  // Contract guard: every tool answers with the compact envelope (§6).
  const parsed = ToolResultSchema.safeParse(r);
  if (!parsed.success) r = { status: "ERROR", error: "internal: tool produced an invalid result envelope" };
  let text = JSON.stringify(r);
  if (text.length > MAX_RESULT_CHARS) text = JSON.stringify({ status: "ERROR", error: `result exceeded ${MAX_RESULT_CHARS} characters`, hint: "Use a scoped or paginated request." });
  // The final check: no registered secret value leaves the server, whatever filter missed it.
  text = scrubOutgoing(text, tool);
  return { content: [{ type: "text", text }], ...(r.status === "ERROR" ? { isError: true } : {}) };
}

/** Registers a tool whose handler returns a compact ToolResult; unexpected errors become ERROR. */
export interface ToolCallExtra {
  /** Aborted when the client cancels the request or disconnects. */
  signal: AbortSignal;
}

export function defineTool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>, extra: ToolCallExtra) => Promise<ToolResult>,
): void {
  server.registerTool(name, { description, inputSchema: shape }, (async (args: z.infer<z.ZodObject<S>>, extra: { signal?: AbortSignal }) => {
    try {
      return toCallResult(await handler(args, { signal: extra?.signal ?? new AbortController().signal }), name);
    } catch (e) {
      return toCallResult(errorResult(e, "observation"), name);
    }
  }) as never);
}
