import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { errors as pwErrors } from "playwright";
import type { App } from "../../app.js";
import type { Admission, OperationContext, OperationKind, SettledOutcome } from "../../execution/index.js";
import { SessionError } from "../../browser/index.js";
import { PolicyError, redact, truncate } from "../../security/index.js";
import { ID_PREFIX, newId } from "../../../shared/ids.js";
import type { BlockReason, ToolStatus } from "../../../shared/status.js";
import { ToolResultSchema, type ToolResult } from "../../../shared/tools.js";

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
  admit(runId: string | undefined, kind: OperationKind, clientId: string | undefined): Admission;
  onAdmitted(runId: string | undefined, kind: OperationKind): void;
  onSettled(runId: string | undefined, kind: OperationKind): void;
  recordTool(runId: string | undefined, rec: ToolRecord): void;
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
}

export function permissiveBinding(artifactRoot: string): RunBinding {
  return {
    admit: () => ({ ok: true }),
    onAdmitted: () => {},
    onSettled: () => {},
    recordTool: () => {},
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

/** Maps any thrown error to a compact, actionable result (§6 structured error model). */
export function errorResult(e: unknown, kind: OperationKind, op?: string): ToolResult {
  const base = op ? { op } : {};
  if (e instanceof ToolError) return { ...base, status: e.status, ...(e.reason ? { reason: e.reason } : {}), ...(e.code ? { code: e.code } : {}), error: cleanError(e), ...(e.hint ? { hint: e.hint } : {}) };
  if (e instanceof PolicyError) return { ...base, status: "BLOCKED", reason: "POLICY", error: cleanError(e), hint: "The target is outside the configured policy; do not try to work around it." };
  if (e instanceof SessionError) return { ...base, status: "ERROR", code: e.code, error: cleanError(e) };
  if (e instanceof pwErrors.TimeoutError)
    return {
      ...base,
      status: "TIMEOUT",
      error: cleanError(e),
      hint: kind === "mutation" ? "The action did not start (target not found or not actionable). Take a fresh browser_snapshot before retrying." : "Condition not met in time. Re-check the page state.",
    };
  const msg = cleanError(e);
  if (/strict mode violation/i.test(msg))
    return { ...base, status: "ERROR", code: "AMBIGUOUS_TARGET", error: msg, hint: "Several elements match. Use a more specific role+name, add nth, or use a snapshot ref." };
  if (/Target page, context or browser has been closed|Target closed/i.test(msg))
    return { ...base, status: "ERROR", code: "PAGE_CLOSED", error: msg, hint: "Restore the session with browser_open, then take a fresh snapshot." };
  return { ...base, status: "ERROR", error: msg };
}

export interface OpRequest<T> {
  tool: string;
  kind: OperationKind;
  runId?: string;
  sessionId?: string;
  pageId?: string;
  timeoutMs?: number;
  run: (ctx: OperationContext, op: string) => Promise<T>;
  /** Builds the compact OK payload and summary from the value. */
  ok?: (value: T) => Omit<ToolResult, "status"> & { status?: ToolStatus };
  summary?: (value: T | undefined, status: ToolStatus) => string;
  evidence?: (value: T) => string[] | undefined;
  onLateSettle?: (outcome: SettledOutcome<T>) => void;
}

/**
 * Executes exactly one browser operation through the scheduler and run gate, and maps the outcome
 * to the compact tool result envelope.
 */
export async function execute<T>(deps: ToolDeps, req: OpRequest<T>): Promise<ToolResult> {
  const { app } = deps;
  const binding = app.runBinding;
  const op = newId(ID_PREFIX.operation);
  const timeoutMs = req.timeoutMs ?? app.config.timeouts.operationMs;
  const outcome = await app.scheduler.submit<T>({
    id: op,
    kind: req.kind,
    label: req.tool,
    ...(req.runId ? { runId: req.runId } : {}),
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    timeoutMs,
    admit: () => binding.admit(req.runId, req.kind, deps.clientSessionId()),
    onAdmitted: () => binding.onAdmitted(req.runId, req.kind),
    onSettled: () => binding.onSettled(req.runId, req.kind),
    run: (ctx) => req.run(ctx, op),
    ...(req.onLateSettle ? { onLateSettle: req.onLateSettle } : {}),
  });
  let result: ToolResult;
  let durationMs: number | undefined;
  let value: T | undefined;
  switch (outcome.status) {
    case "ok": {
      value = outcome.value;
      durationMs = outcome.durationMs;
      const payload = req.ok ? req.ok(outcome.value) : {};
      result = { status: "OK", op, ...payload } as ToolResult;
      break;
    }
    case "error":
      durationMs = outcome.durationMs;
      result = errorResult(outcome.error, req.kind, op);
      break;
    case "blocked":
      result = { status: "BLOCKED", reason: outcome.reason, ...(outcome.detail ? { error: outcome.detail } : {}), hint: blockedHint(outcome.reason) };
      break;
    case "timeout":
      durationMs = outcome.durationMs;
      result =
        req.kind === "mutation"
          ? { status: "UNCERTAIN", op, error: `operation exceeded ${timeoutMs} ms; its effect is unknown`, hint: "Inspect the page (browser_snapshot/browser_assert) before any further mutation. Do not blindly repeat." }
          : { status: "TIMEOUT", op, error: `operation exceeded ${timeoutMs} ms` };
      break;
    case "suspended":
      durationMs = outcome.durationMs;
      result = { status: "DIALOG_PENDING", op, ...(outcome.info as object), hint: "Call browser_handle_dialog with this dialog ID. Do not repeat the triggering action." };
      break;
  }
  binding.recordTool(req.runId, {
    tool: req.tool,
    op,
    kind: req.kind,
    status: result.status,
    summary: truncate(req.summary ? req.summary(value, result.status) : `${req.tool} ${result.status}${result.error ? `: ${result.error}` : ""}`, 500),
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    ...(req.pageId ? { pageId: req.pageId } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(value !== undefined && req.evidence ? { evidence: req.evidence(value) ?? [] } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  });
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
      return "Read pending instructions (test_run_read), revise the plan and wait for approval.";
    case "PLAN_NOT_APPROVED":
      return "Submit the plan with test_run_event(type='plan') and wait for approval.";
    case "INSTRUCTIONS_PENDING":
      return "Read and acknowledge pending human instructions with test_run_read before mutating.";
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

export function toCallResult(r: ToolResult): CallToolResult {
  // Contract guard: every tool answers with the compact envelope (§6).
  const parsed = ToolResultSchema.safeParse(r);
  if (!parsed.success) r = { status: "ERROR", error: "internal: tool produced an invalid result envelope" };
  let text = JSON.stringify(r);
  if (text.length > MAX_RESULT_CHARS) text = JSON.stringify({ status: "ERROR", error: `result exceeded ${MAX_RESULT_CHARS} characters`, hint: "Use a scoped or paginated request." });
  return { content: [{ type: "text", text }], ...(r.status === "ERROR" ? { isError: true } : {}) };
}

/** Registers a tool whose handler returns a compact ToolResult; unexpected errors become ERROR. */
export function defineTool<S extends z.ZodRawShape>(server: McpServer, name: string, description: string, shape: S, handler: (args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>): void {
  server.registerTool(name, { description, inputSchema: shape }, (async (args: z.infer<z.ZodObject<S>>) => {
    try {
      return toCallResult(await handler(args));
    } catch (e) {
      return toCallResult(errorResult(e, "observation"));
    }
  }) as never);
}
