import path from "node:path";
import type { EventType, NewRunEvent, RunEvent } from "../../shared/events.js";
import { buildReportData, renderMarkdown, type JsonReport } from "../reporting/report.js";
import type { Scenario } from "../../shared/scenario.js";
import { countResults, type FollowUp, type Instruction, type RunRecord, type TestCase } from "../../shared/run.js";
import { ID_PREFIX, newId } from "../../shared/ids.js";
import type { Admission, OperationKind } from "../execution/index.js";
import { GateError, RunControlGate } from "../execution/gate.js";
import type { ControlAction } from "../../shared/api.js";
import type { RunBinding, ToolRecord } from "../mcp/tools/runtime.js";
import { RunStore, type CreateRunInput } from "./store.js";
import { redact, truncate } from "../security/index.js";
import type { Actor } from "../../shared/status.js";

/** Client ID prefix of the replay executor holding a run (RD10). */
export const REPLAY_CLIENT_PREFIX = "replay:";
export const isReplayClient = (clientId: string | undefined): boolean => clientId?.startsWith(REPLAY_CLIENT_PREFIX) ?? false;

/** Maps one tool call to its timeline event type. */
export function toolEventType(rec: ToolRecord): EventType {
  if (rec.tool === "browser_assert" || rec.tool === "browser_wait_for") return "assertion";
  if (rec.tool === "browser_capture" || rec.tool === "api_capture") return "capture";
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
export function toolEvent(rec: ToolRecord, caseId?: string, actor: Actor = "agent", stepId?: string): NewRunEvent {
  const status = rec.reason ? `${rec.status}:${rec.reason}` : rec.code ? `${rec.status}:${rec.code}` : rec.status;
  return {
    type: toolEventType(rec),
    actor,
    summary: rec.summary,
    status: status.slice(0, 32),
    tool: rec.tool,
    operationId: rec.op,
    ...(caseId ? { caseId } : {}),
    ...(stepId ? { stepId } : {}),
    ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
    ...(rec.pageId ? { pageId: rec.pageId } : {}),
    ...(rec.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(rec.durationMs)) } : {}),
    ...(rec.expected !== undefined ? { expected: rec.expected } : {}),
    ...(rec.actual !== undefined ? { actual: rec.actual } : rec.status === "ERROR" && rec.error ? { actual: rec.error } : {}),
    ...(rec.evidence && rec.evidence.length ? { evidence: rec.evidence } : {}),
    ...(rec.rules?.length ? { rules: rec.rules } : {}),
    ...(rec.intent || rec.data ? { data: { ...(rec.data ?? {}), ...(rec.intent ? { intent: rec.intent } : {}) } } : {}),
  };
}

/**
 * Run state service: owns the store and one control gate per run, and acts as the tool
 * runtime's run binding (admission, timeline recording, artifact directory).
 */
export interface RunManagerOptions {
  log?: (m: string) => void;
  /** Attachment lease; refreshed by every call of the attached agent. */
  leaseMs?: number;
  /** Resolves once no admitted operation of the run is still in flight. */
  settleInFlight?: (runId: string) => Promise<void>;
  /** How many in-flight operations of the run are suspended on a JavaScript dialog (0 or 1). */
  suspendedInFlight?: (runId: string) => number;
  /** Invalidates element refs of browser sessions a human may have changed. */
  invalidateRefs?: (sessionIds: string[]) => void;
  /** Reads the scenario revision a replay ran, for its report; throws when it cannot be read. */
  replayScenario?: (scenarioId: string, revision: number) => Scenario;
}

export class CaseResultError extends Error {
  constructor(
    message: string,
    readonly code: "RESULT_FINAL" | "CASE_HAS_FAILURES" | "INVALID_ARGS",
  ) {
    super(message);
    this.name = "CaseResultError";
  }
}

export class AttachError extends Error {
  constructor(
    message: string,
    readonly code: "RUN_TERMINAL" | "ATTACHED_ELSEWHERE",
  ) {
    super(message);
    this.name = "AttachError";
  }
}

interface Attachment {
  clientId: string;
  leaseUntil: number;
  /** The replay executor holds its run without a lease; it ends the attachment itself. */
  pinned?: boolean;
}

/**
 * Run state service: owns the store and one control gate per run, and acts as the tool
 * runtime's run binding (admission, timeline recording, artifact directory).
 *
 * Single-agent attachment (T30): a run is executed by at most one attached MCP client, holding a
 * bounded lease that each of its calls refreshes. At most one run executes at a time; attaching
 * to another run interrupts the previous one. Detach, disconnect or lease expiry stop admission,
 * let any in-flight operation settle, and persist the run as interrupted (resumable). Browser
 * sessions are never closed by these transitions.
 */
export class RunManager implements RunBinding {
  readonly store: RunStore;
  /** Called once when a run is stopped or finished: run-scoped credentials and sealed variables go. */
  private readonly endListeners = new Set<(runId: string) => void>();
  private gates = new Map<string, RunControlGate>();
  private attachments = new Map<string, Attachment>();
  private readonly log: (m: string) => void;
  private readonly leaseMs: number;
  private sweeper?: ReturnType<typeof setInterval>;
  /** Scenario step a replay is executing, attached to the events it records. */
  private steps = new Map<string, string>();

  constructor(
    artifactRoot: string,
    private readonly opts: RunManagerOptions = {},
  ) {
    this.store = new RunStore(artifactRoot);
    this.log = opts.log ?? (() => {});
    this.leaseMs = opts.leaseMs ?? 300_000;
  }

  /** Periodically expires stale leases (also checked lazily on every admission). */
  startSweeper(intervalMs = Math.min(5_000, Math.max(250, Math.floor(this.leaseMs / 4)))): void {
    this.sweeper ??= setInterval(() => void this.sweep(), intervalMs);
    this.sweeper.unref?.();
  }

  stopSweeper(): void {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  async sweep(now = Date.now()): Promise<void> {
    const expired = [...this.attachments].filter(([, a]) => a.leaseUntil <= now).map(([id]) => id);
    await Promise.all(expired.map((id) => this.interrupt(id, "attachment lease expired")));
  }

  /**
   * Rebuilds suites, runs and checkpoints from disk. No run is attached after a restart: unfinished
   * runs become interrupted (resumable), and runs that had browser sessions require reconciliation
   * because live browser state does not survive an application shutdown. Nothing is replayed.
   */
  load(): void {
    const res = this.store.load();
    if (res.repaired.length) this.log(`repaired event logs of runs: ${res.repaired.join(", ")}`);
    if (res.skipped.length) this.log(`skipped unreadable run folders: ${res.skipped.join(", ")}`);
    for (const r of this.store.listRuns()) {
      if (r.lifecycle !== "active" && r.lifecycle !== "interrupted") continue;
      const wasActive = r.lifecycle === "active";
      const hadSessions = r.sessions.length > 0;
      if (r.inFlight.length) {
        const at = new Date().toISOString();
        this.store.update(r.id, (x) => {
          for (const f of x.inFlight) x.uncertain.push({ operationId: f.operationId, tool: f.tool, reason: `a restart interrupted ${f.summary}`.slice(0, 300), at });
          x.inFlight = [];
          x.reconcileRequired = true;
        });
        this.event(r.id, {
          type: "note",
          actor: "server",
          status: "UNCERTAIN",
          summary: truncate(`a restart interrupted ${r.inFlight.length} sent request(s): ${r.inFlight.map((f) => f.summary).join("; ")}; check the state with GET requests, then record a reconcile event`, 500),
          data: { operations: r.inFlight.map((f) => f.operationId) },
        });
      }
      if (!wasActive && !hadSessions) continue;
      this.store.update(r.id, (x) => {
        x.lifecycle = "interrupted";
        if (hadSessions) x.reconcileRequired = true;
      });
      this.event(r.id, {
        type: "run.interrupted",
        actor: "server",
        status: "interrupted",
        summary: `application restarted${wasActive ? " while the run was active" : ""}; live browser state did not survive${hadSessions ? " — reopen sessions, verify identity/authentication and page state, then record a reconcile event" : ""}`,
      });
    }
  }

  /** Human run control from the UI/API. Throws GateError for transitions the gate refuses. */
  control(runId: string, action: ControlAction): RunRecord {
    if (this.isTerminal(runId)) throw new GateError(`run is ${this.store.get(runId).lifecycle}`);
    const g = this.gate(runId);
    // The human may have kept working in the browser after recording an intervention.
    if ((action === "resume" || action === "step") && this.store.get(runId).reconcileRequired) this.opts.invalidateRefs?.(this.store.get(runId).sessions.map((x) => x.sessionId));
    switch (action) {
      case "pause":
        g.pause();
        break;
      case "resume":
        g.resume(this.opts.suspendedInFlight?.(runId) ?? 0);
        break;
      case "step":
        g.step(this.opts.suspendedInFlight?.(runId) ?? 0);
        break;
      case "stop":
        g.stop();
        this.ended(runId);
        break;
      case "step_mode_on":
        g.setStepMode(true);
        break;
      case "step_mode_off":
        g.setStepMode(false);
        break;
    }
    const snap = g.snapshot();
    this.event(runId, { type: "control", actor: "human", status: snap.control, summary: `${action.replace(/_/g, " ")} → ${snap.control}${snap.stepMode ? " (step mode)" : ""}` });
    // With no agent attached nobody else can finish a stopped run.
    if (action === "stop" && !this.attachedClient(runId)) return this.finish(runId, "stopped by the human");
    return this.store.get(runId);
  }

  /** Human decision on a specific plan revision. Requested changes are also queued as an instruction for the agent. */
  decidePlan(runId: string, decision: "approve" | "request_changes", revision: number, comment?: string): RunRecord {
    if (this.isTerminal(runId)) throw new GateError(`run is ${this.store.get(runId).lifecycle}`);
    const r0 = this.store.get(runId);
    if (r0.plan.revision !== revision) throw new GateError(`plan revision ${revision} is not current (current: ${r0.plan.revision})`);
    if (r0.plan.state !== "awaiting_approval") throw new GateError(`plan revision ${revision} is ${r0.plan.state.replace(/_/g, " ")}`);
    const rec = this.store.update(runId, (r) => {
      r.plan.state = decision === "approve" ? "approved" : "changes_requested";
      if (decision === "approve") r.plan.approvedRevision = revision;
    });
    if (decision === "approve") this.gate(runId).clearReplan("RUNNING");
    this.event(runId, {
      type: decision === "approve" ? "plan.approved" : "plan.changes_requested",
      actor: "human",
      status: rec.plan.state,
      summary: `plan revision ${revision} ${decision === "approve" ? "approved" : "needs changes"}${comment ? `: ${comment}` : ""}`,
      data: { revision },
    });
    if (decision === "request_changes") this.addInstruction(runId, `Revise the plan (revision ${revision}): ${comment ?? "changes requested"}`);
    return rec;
  }

  /**
   * Records a manual human intervention in the browser. Only allowed once the run is confirmed PAUSED
   * (nothing in flight). Element refs of the affected sessions are invalidated by the caller.
   */
  intervene(runId: string, description: string, sessionId?: string): RunEvent {
    if (this.isTerminal(runId)) throw new GateError(`run is ${this.store.get(runId).lifecycle}`);
    const snap = this.gate(runId).snapshot();
    if (snap.control !== "PAUSED" || snap.inFlight > 0) throw new GateError(`pause the run and wait for PAUSED before intervening (now ${snap.control})`);
    const sessions = sessionId ? [sessionId] : this.store.get(runId).sessions.map((s) => s.sessionId);
    this.opts.invalidateRefs?.(sessions);
    // The agent must re-observe and reconcile actual state before any further mutation.
    this.store.update(runId, (r) => {
      r.reconcileRequired = true;
    });
    return this.event(runId, {
      type: "intervention",
      actor: "human",
      status: "reported",
      summary: description,
      ...(sessionId ? { sessionId } : {}),
      data: { sessions, source: "user-reported", impact: "element refs invalidated; re-observation and reconciliation required before further actions" },
    });
  }

  /** Queues a human instruction for acknowledged delivery. It never changes historic results. */
  addInstruction(runId: string, text: string, author = "human"): Instruction {
    if (this.isTerminal(runId)) throw new AttachError(`run ${runId} is ${this.store.get(runId).lifecycle}`, "RUN_TERMINAL");
    const ins: Instruction = { id: newId(ID_PREFIX.instruction), text, state: "queued", createdAt: new Date().toISOString(), author: author.slice(0, 64) };
    this.store.update(runId, (r) => void r.instructions.push(ins));
    this.event(runId, { type: "instruction.queued", actor: "human", summary: `instruction ${ins.id}: ${text}`, status: "queued", data: { instructionId: ins.id, author: ins.author } });
    return ins;
  }

  /** Marks queued instructions delivered once they were returned to the agent. */
  deliverPending(runId: string): Instruction[] {
    const queued = this.store.get(runId).instructions.filter((i) => i.state === "queued");
    if (!queued.length) return [];
    const at = new Date().toISOString();
    this.store.update(runId, (r) => {
      for (const i of r.instructions) if (i.state === "queued") Object.assign(i, { state: "delivered", deliveredAt: at });
    });
    for (const i of queued) this.event(runId, { type: "instruction.delivered", actor: "server", summary: `instruction ${i.id} delivered to the agent`, status: "delivered", data: { instructionId: i.id } });
    return queued;
  }

  /** Agent acknowledgment; only delivered instructions can be acknowledged. Returns IDs acknowledged now. */
  acknowledge(runId: string, ids: string[], response: string): { acknowledged: string[]; unknown: string[]; undelivered: string[] } {
    const r0 = this.store.get(runId);
    const unknown = ids.filter((id) => !r0.instructions.some((i) => i.id === id));
    const undelivered = ids.filter((id) => r0.instructions.some((i) => i.id === id && i.state === "queued"));
    const ack = ids.filter((id) => r0.instructions.some((i) => i.id === id && i.state === "delivered"));
    if (ack.length) {
      const at = new Date().toISOString();
      this.store.update(runId, (r) => {
        for (const i of r.instructions) if (ack.includes(i.id)) Object.assign(i, { state: "acknowledged", acknowledgedAt: at, response: response.slice(0, 1000) });
      });
      for (const id of ack) this.event(runId, { type: "instruction.acknowledged", actor: "agent", summary: `instruction ${id} acknowledged: ${response}`, status: "acknowledged", data: { instructionId: id } });
    }
    return { acknowledged: ack, unknown, undelivered };
  }

  /** A human note: an annotation on an event (refSeq) or the current timeline position, never a command. */
  addNote(runId: string, text: string, author = "human", refSeq?: number): RunEvent {
    const last = this.store.get(runId).lastSeq;
    if (refSeq !== undefined && (refSeq < 1 || refSeq > last)) throw new RangeError(`refSeq ${refSeq} is outside the timeline (1..${last})`);
    const ref = refSeq ?? (last > 0 ? last : undefined);
    return this.event(runId, {
      type: "note",
      actor: "human",
      summary: text,
      ...(ref !== undefined ? { refSeq: ref } : {}),
      data: { author: author.slice(0, 64), position: refSeq !== undefined ? "event" : "current" },
    });
  }

  /**
   * Records a case result. Failures are final: a FAIL is never changed, and PASS is refused for a
   * case with failed assertions or defects (e.g. after a human worked around a defect). A retest is
   * a separate case (retestOf) with its own result.
   */
  setCaseResult(runId: string, caseId: string, result: TestCase["result"], rawNote?: string, extra: Partial<NewRunEvent> = {}): RunEvent {
    const note = rawNote === undefined ? undefined : redact(rawNote);
    const rec = this.store.get(runId);
    const existing = rec.cases.find((c) => c.id === caseId);
    if (existing?.result === "FAIL" && result !== "FAIL")
      throw new CaseResultError(`case ${caseId} already failed; failures are final. Record a retest as a new case (case_start with retestOf="${caseId}")`, "RESULT_FINAL");
    if (result === "PASS") {
      const failures = this.store.events(runId, { caseId, types: ["assertion", "defect"] }).filter((e) => e.type === "defect" || (e.status ?? "").startsWith("FAILED"));
      if (failures.length)
        throw new CaseResultError(
          `case ${caseId} has ${failures.length} failed assertion(s)/defect(s) (#${failures.map((e) => e.seq).join(", #")}); report FAIL, or record a retest as a new case (retestOf="${caseId}")`,
          "CASE_HAS_FAILURES",
        );
    }
    this.store.update(runId, (r) => {
      const c = r.cases.find((x) => x.id === caseId);
      if (c) {
        c.result = result;
        if (note) c.note = note;
      } else r.cases.push({ id: caseId, title: caseId, result, ...(note ? { note } : {}) });
      if (r.currentCaseId === caseId) delete r.currentCaseId;
    });
    const retestOf = existing?.retestOf;
    return this.event(runId, { type: "case.result", actor: this.actorFor(runId), caseId, status: result, summary: note ?? `case ${caseId}: ${result}${retestOf ? ` (retest of ${retestOf})` : ""}`, ...extra, ...(retestOf ? { data: { retestOf } } : {}) });
  }

  /** Starts a case; with retestOf, a new case linked to the original, whose result stays unchanged. */
  startCase(runId: string, caseId: string, title?: string, retestOf?: string, extra: Partial<NewRunEvent> = {}): RunEvent {
    const rec = this.store.get(runId);
    let original: TestCase | undefined;
    if (retestOf) {
      original = rec.cases.find((c) => c.id === retestOf);
      if (!original) throw new CaseResultError(`case ${retestOf} does not exist`, "INVALID_ARGS");
      if (retestOf === caseId) throw new CaseResultError("a retest needs its own case ID (e.g. TC-01-R1)", "INVALID_ARGS");
    }
    this.store.update(runId, (r) => {
      if (!r.cases.some((c) => c.id === caseId))
        r.cases.push({ id: caseId, title: title ?? (original ? `Retest: ${original.title}`.slice(0, 300) : caseId), result: "NOT_RUN", ...(original ? { retestOf: original.id, ...(original.strategy ? { strategy: original.strategy } : {}) } : {}) });
      r.currentCaseId = caseId;
    });
    return this.event(runId, {
      type: "case.started",
      actor: this.actorFor(runId),
      caseId,
      summary: `case ${caseId} started${title ? `: ${title}` : ""}${retestOf ? ` (retest of ${retestOf})` : ""}`,
      ...extra,
      ...(retestOf ? { data: { retestOf } } : {}),
    });
  }

  /**
   * Writes report.md (and optionally report.json) into the run folder from the persisted record and
   * events only; nothing is re-executed. Works for finished runs as well.
   */
  generateReport(runId: string, opts: { json?: boolean; followUps?: FollowUp[] } = {}): { path: string; jsonPath?: string; throughSeq: number; data: JsonReport } {
    // Recommendations are only stored and reported; nothing starts them (plan 003 §11).
    if (opts.followUps)
      this.store.update(runId, (r) => {
        r.followUps = opts.followUps!.map((f) => ({ rules: f.rules, test: redact(f.test), reason: redact(f.reason) }));
      });
    const data = this.reportData(runId);
    const md = this.store.writeRunFile(runId, "report.md", renderMarkdown(data));
    const json = opts.json ? this.store.writeRunFile(runId, "report.json", `${JSON.stringify(data, null, 2)}\n`) : undefined;
    const files = ["report.md", ...(json ? ["report.json"] : [])];
    this.event(runId, { type: "report.generated", actor: "server", summary: `report generated from events #1–#${data.throughSeq}`, evidence: files, data: { throughSeq: data.throughSeq } });
    return { path: md, ...(json ? { jsonPath: json } : {}), throughSeq: data.throughSeq, data };
  }

  /** The report data of a run from its saved record and events; nothing is written. */
  reportData(runId: string): JsonReport {
    const run = this.store.get(runId);
    let scenario: Scenario | undefined;
    let scenarioUnavailable: string | undefined;
    if (run.replay)
      try {
        scenario = this.opts.replayScenario?.(run.replay.scenarioId, run.replay.scenarioRevision);
        if (!scenario) scenarioUnavailable = "no scenario repository";
      } catch (e) {
        scenarioUnavailable = (e as Error).message;
      }
    return buildReportData({ run, events: this.store.events(runId), plan: this.store.readPlan(runId), ...(scenario ? { scenario } : {}), ...(scenarioUnavailable ? { scenarioUnavailable } : {}) });
  }

  /**
   * Associates a browser session (profile, role and entry URL without query/fragment) with a run.
   * The association is persisted so the session can be reopened after a restart.
   */
  noteSession(runId: string, sessionId: string, profileId: string, role?: string, entryUrl?: string): void {
    if (!this.store.has(runId)) return;
    const r = this.store.get(runId);
    const prev = r.sessions.find((s) => s.sessionId === sessionId);
    const url = entryUrl ?? (prev?.profileId === profileId ? prev.entryUrl : undefined);
    if (prev && prev.profileId === profileId && prev.role === role && prev.entryUrl === url) return;
    this.store.update(runId, (x) => {
      x.sessions = x.sessions.filter((s) => s.sessionId !== sessionId);
      x.sessions.push({ sessionId, profileId, ...(role ? { role } : {}), ...(url ? { entryUrl: url } : {}) });
    });
  }

  /** Records the agent's reconciliation of actual state: clears uncertain operations and the reconcile block. */
  reconcile(runId: string, summary: string, operationIds?: string[], actor: Actor = this.actorFor(runId)): RunEvent {
    if (this.isTerminal(runId)) throw new GateError(`run is ${this.store.get(runId).lifecycle}`);
    const before = this.store.get(runId);
    const cleared = operationIds?.length ? before.uncertain.filter((u) => operationIds.includes(u.operationId)) : before.uncertain;
    const rec = this.store.update(runId, (r) => {
      r.uncertain = r.uncertain.filter((u) => !cleared.some((c) => c.operationId === u.operationId));
      r.reconcileRequired = r.uncertain.length > 0;
    });
    return this.event(runId, {
      type: "reconciled",
      actor,
      summary,
      ...(cleared.length ? { data: { operations: cleared.map((c) => c.operationId) } } : {}),
      status: rec.reconcileRequired ? "partial" : "reconciled",
    });
  }

  create(input: CreateRunInput): RunRecord {
    const { plan, ...rest } = input;
    const rec = this.store.createRun(rest);
    this.event(rec.id, { type: "run.started", actor: this.actorFor(rec.id), summary: `run "${rec.name}" started in suite "${rec.suiteName}"`, data: { suiteId: rec.suiteId, dir: rec.dir } });
    if (plan) this.submitPlan(rec.id, plan);
    return this.store.get(rec.id);
  }

  /**
   * Stores a new plan revision (plan.md plus immutable plan.r<n>.md). Autonomous runs approve it
   * automatically. In interactive mode it awaits human approval; a revision after an approved one
   * is a material change: the run enters REPLAN_REQUIRED (observations only) until it is approved.
   */
  submitPlan(runId: string, markdown: string, cases?: { id: string; title: string; strategy?: string; rules?: string[] }[], summary?: string): { rec: RunRecord; event: RunEvent; replan: boolean } {
    const before = this.store.get(runId);
    const interactive = before.mode === "interactive";
    const replan = interactive && before.plan.approvedRevision !== undefined;
    const rec = this.store.update(runId, (r) => {
      r.plan.revision += 1;
      r.plan.state = interactive ? "awaiting_approval" : "approved";
      if (!interactive) r.plan.approvedRevision = r.plan.revision;
      if (cases) {
        const old = new Map(r.cases.map((c) => [c.id, c]));
        r.cases = cases.map((c) => {
          const kept = old.get(c.id);
          const rules = c.rules?.length ? { rules: c.rules } : {};
          if (!kept) return { id: c.id, title: c.title, ...(c.strategy ? { strategy: c.strategy } : {}), result: "NOT_RUN", ...rules };
          const { rules: _old, ...rest } = kept;
          return { ...rest, ...rules };
        });
      }
    });
    this.store.writePlan(runId, markdown);
    this.store.writeRunFile(runId, `plan.r${rec.plan.revision}.md`, markdown);
    const event = this.event(runId, {
      type: "plan.revised",
      actor: this.actorFor(runId),
      status: rec.plan.state,
      summary: summary ?? `plan revision ${rec.plan.revision} (${rec.cases.length} cases)${replan ? " replaces approved revision " + before.plan.approvedRevision : ""}`,
      evidence: [`plan.r${rec.plan.revision}.md`],
      data: { revision: rec.plan.revision, ...(replan ? { replaces: before.plan.approvedRevision } : {}) },
    });
    if (replan && this.gate(runId).state !== "STOPPED") {
      this.gate(runId).requireReplan();
      this.event(runId, { type: "control", actor: "server", status: "REPLAN_REQUIRED", summary: `plan revision ${rec.plan.revision} must be approved before execution continues` });
    }
    return { rec: this.store.get(runId), event, replan };
  }

  /** Records the approved knowledge revision the run is planned with. */
  /** Selects or deselects a run as evidence for knowledge extraction. It only stores the flag. */
  setExtraction(runId: string, include: boolean, by = "human"): RunRecord {
    const cur = this.store.get(runId);
    if (include === Boolean(cur.extraction)) return cur;
    return this.store.update(runId, (r) => {
      if (include) r.extraction = { selectedAt: new Date().toISOString(), by };
      else delete r.extraction;
    });
  }

  /** Deletes a run and its files. Refused while an agent or the replay engine holds the run. */
  deleteRun(runId: string): void {
    if (this.attachedClient(runId) !== undefined) throw new AttachError(`run ${runId} is attached to an agent session; stop it first`, "ATTACHED_ELSEWHERE");
    if (this.gates.get(runId)?.snapshot().inFlight) throw new AttachError(`run ${runId} has an operation in progress`, "ATTACHED_ELSEWHERE");
    this.store.deleteRun(runId);
    this.gates.delete(runId);
    this.attachments.delete(runId);
    this.steps.delete(runId);
  }

  setKnowledge(runId: string, knowledge: { revision: string; state: string }): void {
    const cur = this.store.get(runId).knowledge;
    if (cur?.revision === knowledge.revision && cur.state === knowledge.state) return;
    this.store.update(runId, (r) => {
      r.knowledge = knowledge;
    });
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
    const a = this.attachments.get(runId);
    return a && a.leaseUntil > Date.now() ? a.clientId : undefined;
  }

  /** The run currently executing (active and attached), if any. */
  executingRun(): string | undefined {
    for (const [id, a] of this.attachments) if (a.leaseUntil > Date.now() && this.store.get(id).lifecycle === "active") return id;
    return undefined;
  }

  /**
   * Attaches a client. A live attachment of another client is rejected unless `takeover` (agent
   * replacement); the replaced client's later calls are then stale and rejected. Any other
   * executing run is interrupted first, so at most one run executes.
   */
  async attach(runId: string, clientId: string, opts: { takeover?: boolean } = {}): Promise<{ interrupted?: string; replaced?: boolean }> {
    const rec = this.store.get(runId);
    if (rec.lifecycle === "completed" || rec.lifecycle === "stopped") throw new AttachError(`run ${runId} is ${rec.lifecycle}`, "RUN_TERMINAL");
    const holder = this.attachedClient(runId);
    // A replay run is executed only by its replay executor (RD10); an agent cannot take it over.
    if ((rec.mode === "replay") !== isReplayClient(clientId) || (isReplayClient(holder) && holder !== clientId))
      throw new AttachError(`run ${runId} is ${rec.mode === "replay" ? "a replay run, executed by the replay engine" : "not a replay run"}`, "ATTACHED_ELSEWHERE");
    if (holder && holder !== clientId && !opts.takeover)
      throw new AttachError(`run ${runId} is attached to another agent session`, "ATTACHED_ELSEWHERE");
    const out: { interrupted?: string; replaced?: boolean } = {};
    const other = this.executingRun();
    // A replay is not interrupted by another client; it is paused or stopped by the human.
    if (other && other !== runId && isReplayClient(this.attachments.get(other)?.clientId))
      throw new AttachError(`replay run ${other} is executing; wait for it to finish or stop it in the UI`, "ATTACHED_ELSEWHERE");
    if (other && other !== runId) {
      await this.interrupt(other, `switched to run ${runId}`);
      out.interrupted = other;
    }
    if (holder && holder !== clientId) out.replaced = true;
    const pinned = isReplayClient(clientId);
    this.attachments.set(runId, { clientId, leaseUntil: pinned ? Number.POSITIVE_INFINITY : Date.now() + this.leaseMs, ...(pinned ? { pinned } : {}) });
    const actor = this.actorFor(runId);
    if (rec.lifecycle === "interrupted") {
      this.store.update(runId, (r) => void (r.lifecycle = "active"));
      this.event(runId, { type: "run.resumed", actor, summary: "interrupted run resumed by explicit attach; state must be re-observed before mutations" });
    }
    this.event(runId, { type: "run.attached", actor, summary: pinned ? "replay engine holds the run" : out.replaced ? "agent attached, replacing the previous agent session" : "agent attached to run" });
    return out;
  }

  /** The replay run currently holding execution, if any. */
  replayExecuting(): string | undefined {
    const id = this.executingRun();
    return id && isReplayClient(this.attachments.get(id)?.clientId) ? id : undefined;
  }

  /** Who acts for the run's holder: the replay engine or an agent. */
  actorFor(runId: string): Actor {
    return isReplayClient(this.attachments.get(runId)?.clientId) || (this.store.has(runId) && this.store.get(runId).mode === "replay") ? "replay" : "agent";
  }

  /** Sets (or clears) the scenario step whose operations a replay is recording. */
  setStep(runId: string, stepId: string | undefined): void {
    if (stepId) this.steps.set(runId, stepId);
    else this.steps.delete(runId);
  }

  /** Explicit detach by the attached client. */
  async detach(runId: string, reason = "agent detached"): Promise<void> {
    if (!this.attachments.has(runId)) return;
    await this.interrupt(runId, reason, "run.detached");
  }

  /** Called when an MCP client session ends: its runs become interrupted (resumable). */
  async clientGone(clientId: string): Promise<void> {
    const runs = [...this.attachments].filter(([, a]) => a.clientId === clientId).map(([id]) => id);
    await Promise.all(runs.map((id) => this.interrupt(id, "agent session disconnected")));
  }

  /**
   * Stops admission at once (attachment removed, lifecycle interrupted), waits for any in-flight
   * operation of the run to settle — its result is recorded, an unknown outcome as uncertain —
   * and persists the run as interrupted. Browser sessions stay open.
   */
  private async interrupt(runId: string, reason: string, type: "run.interrupted" | "run.detached" = "run.interrupted"): Promise<void> {
    if (!this.attachments.delete(runId)) return;
    this.steps.delete(runId);
    const rec = this.store.get(runId);
    if (rec.lifecycle === "active") this.store.update(runId, (r) => void (r.lifecycle = "interrupted"));
    this.event(runId, { type, actor: "server", summary: `${reason}; run is interrupted and resumable (browser sessions kept open)`, status: "interrupted" });
    if (this.opts.settleInFlight) {
      await this.opts.settleInFlight(runId);
      if (this.store.get(runId).reconcileRequired)
        this.event(runId, { type: "uncertain", actor: "server", summary: "an operation in flight at interruption has an unknown outcome; reconcile before further mutations" });
    }
  }

  /** Marks the run finished; terminal runs are never reopened. */
  finish(runId: string, rawOutcome: string | undefined): RunRecord {
    const outcome = rawOutcome === undefined ? undefined : redact(rawOutcome);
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
      actor: this.actorFor(runId),
      summary: `run ${rec.lifecycle}: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")}${outcome ? ` — ${outcome}` : ""}`,
      status: rec.lifecycle,
      data: { counts },
    });
    this.attachments.delete(runId);
    this.steps.delete(runId);
    this.ended(runId);
    return rec;
  }

  onEnded(listener: (runId: string) => void): () => void {
    this.endListeners.add(listener);
    return () => this.endListeners.delete(listener);
  }

  private ended(runId: string): void {
    for (const l of this.endListeners) {
      try {
        l(runId);
      } catch (e) {
        this.log(`run end listener failed: ${(e as Error).message}`);
      }
    }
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
      sessions: r.sessions.map(({ entryUrl: _e, ...s }) => s),
      ...(pending.length ? { pendingInstructions: pending.map((i) => ({ id: i.id, state: i.state, text: i.text.slice(0, 500) })) } : {}),
      ...(r.uncertain.length ? { uncertain: r.uncertain.map((u) => ({ op: u.operationId, tool: u.tool, reason: u.reason })) } : {}),
      ...(r.reconcileRequired ? { reconcileRequired: true } : {}),
      lastSeq: r.lastSeq,
      attached: this.attachedClient(runId) !== undefined,
    };
  }

  /** Variables captured so far in a run (latest capture of each name wins). */
  variables(runId: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of this.store.events(runId, { types: ["capture"] })) {
      const c = e.data?.capture as { name?: unknown; value?: unknown } | undefined;
      if (e.status === "OK" && typeof c?.name === "string" && typeof c.value === "string") out[c.name] = c.value;
    }
    return out;
  }

  event(runId: string, ev: NewRunEvent): RunEvent {
    if (ev.sessionId && !ev.role) {
      const role = this.store.get(runId).sessions.find((s) => s.sessionId === ev.sessionId)?.role;
      if (role) ev = { ...ev, role };
    }
    return this.store.append(runId, ev);
  }

  // RunBinding ---------------------------------------------------------------------------------

  /** Refreshes the lease when `clientId` is the attached agent; returns false for a stale caller. */
  touch(runId: string, clientId: string | undefined): boolean {
    const a = this.attachments.get(runId);
    if (!a || a.clientId !== clientId || a.leaseUntil <= Date.now()) return false;
    if (!a.pinned) a.leaseUntil = Date.now() + this.leaseMs;
    return true;
  }

  admit(runId: string | undefined, kind: OperationKind, clientId?: string, tool?: string): Admission {
    if (!runId) return { ok: true };
    if (!this.store.has(runId)) return { ok: false, reason: "RUN_NOT_ACTIVE", detail: `run ${runId} does not exist` };
    const rec = this.store.get(runId);
    if (rec.lifecycle === "stopped") return { ok: false, reason: "STOPPED" };
    if (rec.lifecycle !== "active") return { ok: false, reason: "RUN_NOT_ACTIVE", detail: `run ${runId} is ${rec.lifecycle}; attach to it explicitly to continue` };
    if (kind !== "lifecycle" && !this.touch(runId, clientId)) {
      const a = this.attachments.get(runId);
      if (a && a.leaseUntil <= Date.now()) void this.interrupt(runId, "attachment lease expired");
      return { ok: false, reason: "NOT_ATTACHED", detail: a && a.leaseUntil > Date.now() ? `run ${runId} is attached to another agent session` : `this agent session is not attached to run ${runId}` };
    }
    const gated = this.gate(runId).admit(kind);
    if (!gated.ok) return gated;
    // Interactive runs execute only an approved plan. Opening a session to observe while planning is allowed.
    if (rec.mode === "interactive" && (kind === "mutation" || kind === "dialog") && tool !== "browser_open" && (rec.plan.state !== "approved" || rec.plan.approvedRevision !== rec.plan.revision))
      return {
        ok: false,
        reason: "PLAN_NOT_APPROVED",
        detail: rec.plan.revision === 0 ? "no plan submitted yet" : `plan revision ${rec.plan.revision} is ${rec.plan.state.replace(/_/g, " ")}`,
      };
    if (kind === "mutation" || kind === "dialog") {
      const pending = rec.instructions.filter((i) => i.state !== "acknowledged");
      if (pending.length) return { ok: false, reason: "INSTRUCTIONS_PENDING", detail: `unacknowledged human instructions: ${pending.map((i) => i.id).join(", ")}` };
    }
    // Uncertain outcomes block further mutations until reconciled; observing (and reopening sessions) stays possible.
    if (rec.reconcileRequired && kind === "mutation" && tool !== "browser_open")
      return { ok: false, reason: "RECONCILE_REQUIRED", detail: rec.uncertain.length
          ? `uncertain operations: ${rec.uncertain.map((u) => `${u.operationId} (${u.tool})`).join(", ")}`
          : "actual state changed outside the agent (interruption or manual intervention): re-observe affected pages and record a reconcile event" };
    return gated;
  }

  onAdmitted(runId: string | undefined, kind: OperationKind): void {
    if (runId && this.store.has(runId)) this.gate(runId).onAdmitted(kind);
  }

  onSettled(runId: string | undefined, kind: OperationKind): void {
    if (runId && this.store.has(runId)) this.gate(runId).onSettled(kind);
  }

  recordTool(runId: string | undefined, rec: ToolRecord): void {
    if (!runId || !this.store.has(runId)) return;
    const ev = this.event(runId, toolEvent(rec, this.store.get(runId).currentCaseId, this.actorFor(runId), this.steps.get(runId)));
    if (rec.status === "UNCERTAIN")
      this.store.update(runId, (r) => {
        r.uncertain.push({ operationId: rec.op, tool: rec.tool, ...(rec.sessionId ? { sessionId: rec.sessionId } : {}), reason: (rec.error ?? "outcome unknown").slice(0, 300), at: ev.ts });
        r.reconcileRequired = true;
      });
  }

  /** Written before a mutation request is sent, so a restart can tell it was interrupted (plan 004 §5.6). */
  markInFlight(runId: string, operationId: string, tool: string, summary: string): void {
    if (!this.store.has(runId)) return;
    this.store.update(runId, (r) => {
      r.inFlight.push({ operationId, tool, summary: summary.slice(0, 200), at: new Date().toISOString() });
    });
  }

  clearInFlight(runId: string, operationId: string): void {
    if (!this.store.has(runId) || !this.store.get(runId).inFlight.some((f) => f.operationId === operationId)) return;
    this.store.update(runId, (r) => {
      r.inFlight = r.inFlight.filter((f) => f.operationId !== operationId);
    });
  }

  recordEvent(runId: string | undefined, ev: NewRunEvent): void {
    if (runId && this.store.has(runId)) this.event(runId, ev);
  }

  artifactDir(runId: string | undefined): string {
    if (runId && this.store.has(runId)) return this.store.runDir(runId);
    return path.join(this.store.root, "adhoc");
  }
}
