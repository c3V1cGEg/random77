import path from "node:path";
import type { EventType, NewRunEvent, RunEvent } from "../../shared/events.js";
import { countResults, type RunRecord } from "../../shared/run.js";
import type { Admission, OperationKind } from "../execution/index.js";
import { RunControlGate } from "../execution/gate.js";
import type { RunBinding, ToolRecord } from "../mcp/tools/runtime.js";
import { RunStore, type CreateRunInput } from "./store.js";

/** Maps one tool call to its timeline event type. */
export function toolEventType(rec: ToolRecord): EventType {
  if (rec.tool === "browser_assert" || rec.tool === "browser_wait_for") return "assertion";
  if (rec.tool === "browser_screenshot") return "screenshot";
  if (rec.tool === "browser_handle_dialog") return "dialog.resolved";
  if (rec.tool === "browser_open" && rec.status === "OK") return "session.opened";
  if (rec.tool === "browser_close" && rec.status === "OK") return "session.closed";
  if (rec.status === "UNCERTAIN") return "uncertain";
  if (rec.kind === "observation") return "observation";
  if (rec.tool === "browser_console_logs" || rec.tool === "browser_network_errors") return "evidence";
  return "action";
}

/** Converts a tool record to a sanitized timeline event (the store redacts and truncates content). */
export function toolEvent(rec: ToolRecord, caseId?: string): NewRunEvent {
  const status = rec.reason ? `${rec.status}:${rec.reason}` : rec.code ? `${rec.status}:${rec.code}` : rec.status;
  return {
    type: toolEventType(rec),
    actor: "agent",
    summary: rec.summary,
    status: status.slice(0, 32),
    tool: rec.tool,
    operationId: rec.op,
    ...(caseId ? { caseId } : {}),
    ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
    ...(rec.pageId ? { pageId: rec.pageId } : {}),
    ...(rec.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(rec.durationMs)) } : {}),
    ...(rec.expected !== undefined ? { expected: rec.expected } : {}),
    ...(rec.actual !== undefined ? { actual: rec.actual } : rec.status === "ERROR" && rec.error ? { actual: rec.error } : {}),
    ...(rec.evidence && rec.evidence.length ? { evidence: rec.evidence } : {}),
  };
}

/**
 * Run state service: owns the store and one control gate per run, and acts as the tool
 * runtime's run binding (admission, timeline recording, artifact directory).
 */
export class RunManager implements RunBinding {
  readonly store: RunStore;
  private gates = new Map<string, RunControlGate>();
  /** Which MCP client session is attached to each run (single agent per run). */
  private attachments = new Map<string, { clientId: string; at: number }>();

  constructor(
    artifactRoot: string,
    private readonly log: (m: string) => void = () => {},
  ) {
    this.store = new RunStore(artifactRoot);
  }

  load(): void {
    const res = this.store.load();
    if (res.repaired.length) this.log(`repaired event logs of runs: ${res.repaired.join(", ")}`);
    if (res.skipped.length) this.log(`skipped unreadable run folders: ${res.skipped.join(", ")}`);
  }

  create(input: CreateRunInput): RunRecord {
    const rec = this.store.createRun(input);
    this.event(rec.id, { type: "run.started", actor: "agent", summary: `run "${rec.name}" started in suite "${rec.suiteName}"`, data: { suiteId: rec.suiteId, dir: rec.dir } });
    return rec;
  }

  gate(runId: string): RunControlGate {
    let g = this.gates.get(runId);
    if (!g) {
      const rec = this.store.get(runId);
      g = new RunControlGate({ control: rec.control, stepMode: rec.stepMode });
      g.onChange((next, prev) => {
        if (next.control === prev.control && next.stepMode === prev.stepMode) return;
        this.store.update(runId, (r) => {
          r.control = next.control;
          r.stepMode = next.stepMode;
        });
      });
      this.gates.set(runId, g);
    }
    return g;
  }

  isTerminal(runId: string): boolean {
    const l = this.store.get(runId).lifecycle;
    return l === "completed" || l === "stopped";
  }

  attachedClient(runId: string): string | undefined {
    return this.attachments.get(runId)?.clientId;
  }

  attach(runId: string, clientId: string): void {
    this.attachments.set(runId, { clientId, at: Date.now() });
  }

  detach(runId: string): void {
    this.attachments.delete(runId);
  }

  /** Marks the run finished; terminal runs are never reopened. */
  finish(runId: string, outcome: string | undefined): RunRecord {
    const stopped = this.gate(runId).state === "STOPPED";
    const rec = this.store.update(runId, (r) => {
      r.lifecycle = stopped ? "stopped" : "completed";
      r.endedAt = new Date().toISOString();
      if (outcome) r.outcome = outcome;
      delete r.currentCaseId;
    });
    const counts = countResults(rec.cases);
    this.event(runId, {
      type: "run.finished",
      actor: "agent",
      summary: `run ${rec.lifecycle}: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")}${outcome ? ` — ${outcome}` : ""}`,
      status: rec.lifecycle,
      data: { counts },
    });
    this.detach(runId);
    return rec;
  }

  /** Compact, decision-relevant run state (no history). */
  status(runId: string): Record<string, unknown> {
    const r = this.store.get(runId);
    const g = this.gate(runId).snapshot();
    const pending = r.instructions.filter((i) => i.state !== "acknowledged");
    return {
      run: r.id,
      name: r.name,
      suite: { id: r.suiteId, name: r.suiteName },
      lifecycle: r.lifecycle,
      control: g.control,
      ...(g.stepMode ? { stepMode: true, stepPermits: g.stepPermits } : {}),
      mode: r.mode,
      plan: { state: r.plan.state, revision: r.plan.revision, ...(r.plan.approvedRevision ? { approvedRevision: r.plan.approvedRevision } : {}) },
      counts: countResults(r.cases),
      ...(r.currentCaseId ? { currentCase: r.currentCaseId } : {}),
      outstandingCases: r.cases.filter((c) => c.result === "NOT_RUN").map((c) => c.id).slice(0, 50),
      sessions: r.sessions,
      ...(pending.length ? { pendingInstructions: pending.map((i) => ({ id: i.id, state: i.state, text: i.text.slice(0, 500) })) } : {}),
      ...(r.uncertain.length ? { uncertain: r.uncertain.map((u) => ({ op: u.operationId, tool: u.tool, reason: u.reason })) } : {}),
      ...(r.reconcileRequired ? { reconcileRequired: true } : {}),
      lastSeq: r.lastSeq,
      attached: this.attachments.has(runId),
    };
  }

  event(runId: string, ev: NewRunEvent): RunEvent {
    return this.store.append(runId, ev);
  }

  // RunBinding ---------------------------------------------------------------------------------

  admit(runId: string | undefined, kind: OperationKind): Admission {
    if (!runId) return { ok: true };
    if (!this.store.has(runId)) return { ok: false, reason: "RUN_NOT_ACTIVE", detail: `run ${runId} does not exist` };
    const rec = this.store.get(runId);
    if (rec.lifecycle === "stopped") return { ok: false, reason: "STOPPED" };
    if (rec.lifecycle !== "active") return { ok: false, reason: "RUN_NOT_ACTIVE", detail: `run ${runId} is ${rec.lifecycle}` };
    return this.gate(runId).admit(kind);
  }

  onAdmitted(runId: string | undefined, kind: OperationKind): void {
    if (runId && this.store.has(runId)) this.gate(runId).onAdmitted(kind);
  }

  onSettled(runId: string | undefined, kind: OperationKind): void {
    if (runId && this.store.has(runId)) this.gate(runId).onSettled(kind);
  }

  recordTool(runId: string | undefined, rec: ToolRecord): void {
    if (!runId || !this.store.has(runId)) return;
    this.event(runId, toolEvent(rec, this.store.get(runId).currentCaseId));
  }

  recordEvent(runId: string | undefined, ev: NewRunEvent): void {
    if (runId && this.store.has(runId)) this.event(runId, ev);
  }

  artifactDir(runId: string | undefined): string {
    if (runId && this.store.has(runId)) return this.store.runDir(runId);
    return path.join(this.store.root, "adhoc");
  }
}
