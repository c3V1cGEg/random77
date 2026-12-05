import type { App } from "../app.js";
import type { ReplayVar, RunRecord } from "../../shared/run.js";
import type { NewRunEvent } from "../../shared/events.js";
import type { Scenario, ScenarioTarget, Step, Value } from "../../shared/scenario.js";
import type { CaseResult } from "../../shared/status.js";
import type { ToolResult } from "../../shared/tools.js";
import type { Container, Target } from "../browser/index.js";
import { redact, truncate } from "../security/index.js";
import { REPLAY_CLIENT_PREFIX } from "../runs/manager.js";
import { LocatorResolver, type ResolveDiagnostics } from "./locator.js";
import { ToolInvoker, type ReplayTool } from "./invoker.js";
import { DataError, TestDataProvider } from "./data.js";
import { preflight } from "./preflight.js";
import { CheckpointManager, type CheckpointConfirmation } from "./checkpoint.js";
import { isCaptureType } from "../mcp/tools/capture.js";
import { CLEANUP_MUTATING, ownedVars } from "./validator.js";
import type { PreflightCheckId, PreflightResult } from "../../shared/preflight.js";

/** Error codes of failed preflight checks; other failures are PREFLIGHT_FAILED. */
const PREFLIGHT_CODES: Partial<Record<PreflightCheckId, ReplayErrorCode>> = {
  scenario: "SCENARIO_NOT_FOUND",
  approval: "NOT_APPROVED",
  params: "MISSING_PARAMS",
  data: "INVALID_DATA",
  suite: "SUITE_NOT_FOUND",
  busy: "REPLAY_BUSY",
};
import { VariableStore, type VarSite } from "./variables.js";

export type ReplayErrorCode =
  | "NOT_APPROVED"
  | "MISSING_PARAMS"
  | "REPLAY_BUSY"
  | "SUITE_NOT_FOUND"
  | "SCENARIO_NOT_FOUND"
  | "INVALID_DATA"
  | "PREFLIGHT_FAILED"
  | "RUN_NOT_FOUND"
  | "NOT_RESUMABLE"
  | "RECONCILE_REQUIRED"
  | "SCENARIO_CHANGED";

export class ReplayError extends Error {
  constructor(
    message: string,
    readonly code: ReplayErrorCode,
    /** The failed preflight, when the replay was refused by it. */
    readonly preflight?: PreflightResult,
  ) {
    super(message);
    this.name = "ReplayError";
  }
}

export interface ReplayStartInput {
  scenarioId: string;
  /** Default: the latest approved revision. */
  revision?: number;
  params?: Record<string, string>;
  /** Reproducible mode: the seed and reference clock (ISO time) of an earlier replay's data. */
  data?: { seed?: string; clock?: string };
}

export interface ReplayHandle {
  runId: string;
  /** Settles with the final run record when the replay ends. Never rejects. */
  done: Promise<RunRecord>;
}

/** Outcome of one step; anything but `ok` ends the case. */
type StepOutcome =
  | { kind: "ok"; result?: ToolResult }
  | { kind: "fail"; note: string }
  | { kind: "blocked"; note: string; /** Diagnostics were already recorded. */ diagnosed?: boolean }
  | { kind: "stopped" }
  | { kind: "uncertain"; note: string };

/** A step cannot be executed as written (e.g. a value it needs is missing). */
class StepBlocked extends Error {}

const ELEMENT_ACTIONS = new Set<Step["op"]>(["click", "fill", "select", "press", "capture"]);

/** Steps that may change data in the application under test; one interrupted in flight has an unknown outcome. */
const MUTATING_OPS = new Set<Step["op"]>(["navigate", "click", "fill", "select", "press", "dialog"]);

/** What a resumed replay continues with. */
interface ResumeState {
  vars: Record<string, ReplayVar>;
  /** The interrupted case: its case-scoped variables are not restored. */
  dropCase: string;
  /** Cases with a result: not run again. */
  done: Set<string>;
  /** The cleanup step an application restart interrupted; the cleanup is not repeated. */
  cleanupInterrupted?: string;
}

/**
 * Deterministic replay of an approved scenario revision, without an LLM (RD6, RD10). A replay is a
 * new run in the scenario's suite, linked to its source run and the exact revision. The engine holds
 * the run as the client `replay:<runId>` and executes each step as the corresponding tool call, so
 * the gate, the scheduler, dialogs, policy and event recording are those of an agent's run. Case
 * results come only from the replay's own assertions; the source run is only read.
 */
export class ReplayEngine {
  private readonly resolver = new LocatorResolver();
  private readonly running = new Map<string, AbortController>();
  /** Checkpoints replays are waiting at for a human. */
  readonly checkpoints = new CheckpointManager();

  constructor(private readonly app: App) {}

  /** Creates the replay run and starts executing it; refuses unapproved revisions and missing parameters. */
  /** What a replay of the scenario would do and whether it may start (one result for MCP, API and UI). */
  preflight(input: ReplayStartInput): PreflightResult {
    return preflight(this.app, input);
  }

  /** Creates the replay run and starts executing it, only when the preflight passes. */
  async start(input: ReplayStartInput): Promise<ReplayHandle> {
    const { app } = this;
    const pf = this.preflight(input);
    if (!pf.ok) {
      const failed = pf.checks.filter((c) => c.status === "fail");
      const first = failed[0]!;
      throw new ReplayError(failed.map((c) => c.message).join("; "), PREFLIGHT_CODES[first.id] ?? "PREFLIGHT_FAILED", pf);
    }
    const revision = pf.revision!;
    const ref = app.scenarios.refFor(input.scenarioId, revision);
    const { meta, scenario } = app.scenarios.read(input.scenarioId, revision);
    const params = Object.fromEntries(pf.params.filter((p) => p.value !== undefined).map((p) => [p.name, p.value!]));
    const data = this.dataProvider(params, input.data, input.scenarioId);

    const rec = app.runs.create({
      name: `Replay: ${scenario.title}`.slice(0, 120),
      suiteId: meta.suiteId,
      mode: "replay",
      task: `Replay of scenario ${scenario.id} revision ${revision}${scenario.sourceRun ? ` (recorded in run ${scenario.sourceRun})` : ""}`,
      ...(scenario.skillVersion ? { skillVersion: scenario.skillVersion } : {}),
      replay: { scenarioId: scenario.id, scenarioRevision: revision, sha256: ref.sha256, ...(scenario.sourceRun ? { replayOf: scenario.sourceRun } : {}), params, data: data.data() },
    });
    const runId = rec.id;
    app.scenarios.copyToRun(ref, app.runs.store.runDir(runId));
    await app.runs.attach(runId, `${REPLAY_CLIENT_PREFIX}${runId}`);
    app.runs.submitPlan(runId, planMarkdown(scenario, revision), scenario.cases.map((c) => ({ id: c.id, title: c.title })), `plan from scenario ${scenario.id} revision ${revision} (${scenario.cases.length} cases)`);
    return { runId, done: this.launch(runId, scenario, data) };
  }

  private launch(runId: string, scenario: Scenario, data: TestDataProvider, resume?: ResumeState): Promise<RunRecord> {
    const ac = new AbortController();
    this.running.set(runId, ac);
    return this.execute(runId, scenario, data, ac.signal, resume)
      .catch((e: unknown) => (ac.signal.aborted ? this.app.runs.store.get(runId) : this.abortRun(runId, `replay engine error: ${(e as Error).message}`)))
      .finally(() => this.running.delete(runId));
  }

  /**
   * After an application restart: each replay that was executing records where it stopped. A step
   * that changes data and has no settled result becomes an uncertain operation; a pending checkpoint
   * wait ends. The run stays interrupted (the run manager requires reconciliation because live
   * browser state did not survive) until a human reconciles and resumes it. Nothing is retried.
   */
  recover(): void {
    const { runs } = this.app;
    for (const r of runs.store.listRuns()) {
      const pos = r.replay?.position;
      if (r.mode !== "replay" || r.lifecycle !== "interrupted" || !pos || r.replay?.interrupted) continue;
      const step = this.stepAt(r.replay!.scenarioId, r.replay!.scenarioRevision, pos);
      const settled = runs.store.events(r.id).some((e) => e.tool && e.stepId === pos.stepId && e.caseId === (pos.caseId === "cleanup" ? undefined : pos.caseId) && e.status === "OK");
      const uncertain = !!step && MUTATING_OPS.has(step.op) && !settled;
      const at = new Date().toISOString();
      const pending = r.replay!.checkpoint;
      runs.store.update(r.id, (x) => {
        x.replay!.interrupted = { caseId: pos.caseId, stepId: pos.stepId, at, uncertain };
        delete x.replay!.checkpoint;
        if (uncertain)
          x.uncertain.push({ operationId: `replay:${pos.caseId}:${pos.stepId}`, tool: `replay ${step!.op}`, sessionId: step!.role ?? x.sessions[0]?.sessionId ?? "", reason: "in flight when the application stopped; its outcome is unknown", at });
        x.reconcileRequired = true;
      });
      if (pending) runs.event(r.id, { type: "checkpoint", actor: "server", status: "interrupted", stepId: pending.stepId, caseId: pending.caseId, summary: `the wait at checkpoint ${pending.stepId} ended with the application restart` });
      if (uncertain)
        runs.event(r.id, { type: "uncertain", actor: "server", stepId: pos.stepId, summary: `step ${pos.stepId} (${step!.op}) was in flight when the application stopped; its outcome is unknown and it is never retried automatically` });
      runs.event(r.id, {
        type: "run.interrupted",
        actor: "server",
        status: "interrupted",
        summary: `replay interrupted at ${pos.caseId === "cleanup" ? "cleanup" : `case ${pos.caseId}`}, step ${pos.stepId}; reconcile the browser state, then resume the replay`,
      });
    }
  }

  /**
   * Continues a replay an application restart interrupted, after a human recorded the
   * reconciliation. Finished cases keep their results and are not repeated; the interrupted case is
   * BLOCKED and its steps are not retried; the replay continues with the next case, with the
   * variables captured so far and the same test data (seed, clock, generated values).
   */
  async resume(runId: string): Promise<ReplayHandle> {
    const { app } = this;
    if (!app.runs.store.has(runId)) throw new ReplayError(`run ${runId} not found`, "RUN_NOT_FOUND");
    const rec = app.runs.store.get(runId);
    const info = rec.replay;
    if (rec.mode !== "replay" || !info) throw new ReplayError(`run ${runId} is not a replay`, "NOT_RESUMABLE");
    if (rec.lifecycle !== "interrupted" || !info.interrupted || this.running.has(runId)) throw new ReplayError(`replay ${runId} is ${rec.lifecycle} and was not interrupted by a restart`, "NOT_RESUMABLE");
    if (rec.reconcileRequired)
      throw new ReplayError(`reconcile the browser state of replay ${runId} first: inspect the pages${rec.uncertain.length ? ` and the result of ${rec.uncertain.map((u) => u.operationId).join(", ")}` : ""}, then record a reconciliation`, "RECONCILE_REQUIRED");
    if (this.running.size) throw new ReplayError(`replay ${[...this.running.keys()][0]} is executing`, "REPLAY_BUSY");
    let scenario: Scenario;
    try {
      const ref = app.scenarios.refFor(info.scenarioId, info.scenarioRevision);
      if (ref.sha256 !== info.sha256) throw new ReplayError(`scenario ${info.scenarioId} revision ${info.scenarioRevision} changed since the replay started`, "SCENARIO_CHANGED");
      scenario = app.scenarios.read(info.scenarioId, info.scenarioRevision).scenario;
    } catch (e) {
      if (e instanceof ReplayError) throw e;
      throw new ReplayError(`scenario ${info.scenarioId} revision ${info.scenarioRevision} cannot be read: ${(e as Error).message}`, "SCENARIO_NOT_FOUND");
    }
    const { interrupted } = info;
    const data = new TestDataProvider({
      params: info.params,
      secretEnv: app.config.replay.secretEnv,
      emailDomain: app.config.replay.emailDomain,
      ...(info.data ? { seed: info.data.seed, clock: new Date(info.data.clock), previous: info.data.values } : {}),
    });
    await app.runs.attach(runId, `${REPLAY_CLIENT_PREFIX}${runId}`);
    const note = `interrupted by an application restart at step ${interrupted.stepId}${interrupted.uncertain ? " with an unknown outcome" : ""}; the case is not retried`;
    if (interrupted.caseId !== "cleanup" && app.runs.store.get(runId).cases.find((c) => c.id === interrupted.caseId)?.result === "NOT_RUN") app.runs.setCaseResult(runId, interrupted.caseId, "BLOCKED", note);
    app.runs.store.update(runId, (r) => {
      delete r.replay!.interrupted;
      delete r.replay!.position;
    });
    app.runs.event(runId, {
      type: "run.resumed",
      actor: "replay",
      status: "resumed",
      summary: `replay resumed after reconciliation; ${interrupted.caseId === "cleanup" ? "the interrupted cleanup is not repeated" : `case ${interrupted.caseId} is BLOCKED (${note}), finished cases are kept`}`,
    });
    const done = new Set(app.runs.store.get(runId).cases.filter((c) => c.result !== "NOT_RUN").map((c) => c.id));
    const resume: ResumeState = { vars: info.vars ?? {}, dropCase: interrupted.caseId, done, ...(interrupted.caseId === "cleanup" ? { cleanupInterrupted: interrupted.stepId } : {}) };
    return { runId, done: this.launch(runId, scenario, data, resume) };
  }

  private stepAt(scenarioId: string, revision: number, pos: { caseId: string; stepId: string }): Step | undefined {
    try {
      const sc = this.app.scenarios.read(scenarioId, revision).scenario;
      const steps = pos.caseId === "cleanup" ? sc.cleanup.steps : (sc.cases.find((c) => c.id === pos.caseId)?.steps ?? []);
      return steps.find((x) => x.id === pos.stepId);
    } catch {
      return undefined;
    }
  }

  /** Continues a replay waiting at a checkpoint; refused when the confirmation is incomplete or invalid. */
  confirmCheckpoint(runId: string, c: CheckpointConfirmation, stepId?: string): { stepId: string } {
    return { stepId: this.checkpoints.confirm(runId, c, stepId) };
  }

  /** Cancels waits of running replays (application shutdown). */
  cancelAll(): void {
    for (const ac of this.running.values()) ac.abort();
  }

  isRunning(runId: string): boolean {
    return this.running.has(runId);
  }

  // Execution -----------------------------------------------------------------------------------

  private async execute(runId: string, scenario: Scenario, data: TestDataProvider, signal: AbortSignal, resume?: ResumeState): Promise<RunRecord> {
    const { app } = this;
    const tools = new ToolInvoker(app, `${REPLAY_CLIENT_PREFIX}${runId}`);
    const ctx: RunCtx = { runId, scenario, data, vars: new VariableStore(scenario.variables), tools, signal, pendingDialog: undefined, stepId: "", caseId: undefined, role: scenario.roles[0]!.id };
    data.onRealized((d) =>
      app.runs.store.update(runId, (r) => {
        if (r.replay) r.replay.data = d;
      }),
    );
    ctx.vars.onChange((v) =>
      app.runs.store.update(runId, (r) => {
        if (r.replay) r.replay.vars = v;
      }),
    );
    if (resume) ctx.vars.restore(resume.vars, resume.dropCase);
    // Application shutdown: the run is left as it is (executing, with its position) and becomes interrupted at the next start.
    const suspended = () => app.runs.store.get(runId);

    for (const role of scenario.roles) {
      const r = await this.call(ctx, "browser_open", { sessionId: role.id, profileId: role.profileId, role: role.id });
      if (signal.aborted) return suspended();
      if (r === "stopped") return this.end(runId, "stopped by the human");
      if (r.status !== "OK") return this.end(runId, `session ${role.id} could not be opened: ${r.error ?? r.status}`, "BLOCKED");
    }

    let stopped = false;
    for (const c of scenario.cases) {
      if (resume?.done.has(c.id)) continue;
      app.runs.startCase(runId, c.id, c.title);
      ctx.caseId = c.id;
      let result: CaseResult = "PASS";
      let note: string | undefined;
      let uncertain = false;
      for (const [i, step] of c.steps.entries()) {
        app.runs.store.update(runId, (r) => {
          if (r.replay) r.replay.position = { caseId: c.id, stepId: step.id };
        });
        app.runs.setStep(runId, step.id);
        ctx.stepId = step.id;
        const session = step.role ?? scenario.roles[0]!.id;
        ctx.role = session;
        let out: StepOutcome;
        try {
          out = await this.step(ctx, step);
        } catch (e) {
          out = e instanceof StepBlocked ? { kind: "blocked", note: e.message } : { kind: "blocked", note: `engine error: ${(e as Error).message}` };
        }
        if (signal.aborted) return suspended();
        // A dialog the scenario does not answer in its next step: never guess an answer.
        if (out.kind === "ok" && ctx.pendingDialog && c.steps[i + 1]?.op !== "dialog")
          out = { kind: "blocked", note: `a ${ctx.pendingDialog.type} dialog opened ("${truncate(ctx.pendingDialog.message, 120)}") and the scenario does not answer it` };
        if (out.kind !== "ok" && out.kind !== "stopped" && !(out.kind === "blocked" && out.diagnosed)) await this.diagnose(ctx, step, session, out.kind, out.note);
        app.runs.setStep(runId, undefined);
        if (out.kind === "ok") continue;
        if (out.kind === "stopped") {
          stopped = true;
          break;
        }
        result = out.kind === "fail" ? "FAIL" : "BLOCKED";
        note = `step ${step.id} (${step.op}): ${out.note}`;
        uncertain = out.kind === "uncertain";
        break;
      }
      ctx.vars.endCase();
      ctx.caseId = undefined;
      if (!stopped || result !== "PASS") app.runs.setCaseResult(runId, c.id, stopped && result === "PASS" ? "NOT_RUN" : result, note);
      if (stopped) break;
      if (uncertain) {
        const w = await this.waitForReconcile(ctx, note!);
        if (signal.aborted) return suspended();
        if (w !== "continue") {
          if (w === "timeout") ctx.halt = `no reconciliation within ${Math.round(app.config.timeouts.humanWaitMs / 1000)} s after an operation with an unknown outcome`;
          break;
        }
      }
      if (ctx.pendingDialog) {
        ctx.halt = `a ${ctx.pendingDialog.type} dialog is still open; the remaining cases were not run`;
        break;
      }
      if (ctx.halt) break;
    }
    if (signal.aborted) return suspended();
    const humanStop = stopped || app.runs.gate(runId).state === "STOPPED";
    const skipCleanup = humanStop ? "the human stopped the replay" : (ctx.halt ?? (resume?.cleanupInterrupted ? `the cleanup was interrupted by an application restart at step ${resume.cleanupInterrupted} and is not repeated` : undefined));
    const cleanup = await this.cleanup(ctx, skipCleanup);
    if (signal.aborted) return suspended();
    app.runs.store.update(runId, (r) => {
      if (r.replay) delete r.replay.position;
    });
    const rec = app.runs.store.get(runId);
    const tail = cleanup ? `; ${cleanup}` : "";
    if (humanStop || app.runs.gate(runId).state === "STOPPED") return this.end(runId, `stopped by the human${tail}`);
    if (ctx.halt) return this.end(runId, `${ctx.halt}${tail}`);
    return this.end(runId, `replay of scenario ${scenario.id} revision ${rec.replay?.scenarioRevision} finished${tail}`);
  }

  /**
   * Runs the scenario's cleanup after its cases. Only data the run created is touched: a step that
   * changes data runs only when every owned variable it targets was captured in this run, and each
   * step is recorded as a `cleanup` event. Not run after an early end; a failed step ends a required
   * cleanup, and an operation with an unknown outcome ends any cleanup (never retried).
   */
  private async cleanup(ctx: RunCtx, skipReason: string | undefined): Promise<string | undefined> {
    const { app } = this;
    const { policy, steps } = ctx.scenario.cleanup;
    if (policy === "none" || !steps.length) return undefined;
    const record = (status: string, summary: string, extra: Partial<NewRunEvent> = {}) =>
      app.runs.event(ctx.runId, { type: "cleanup", actor: "replay", status, summary: truncate(summary, 500), ...extra });
    if (skipReason) {
      record("skipped", `cleanup not run: ${skipReason}`);
      return `cleanup not run (${policy})`;
    }
    ctx.caseId = undefined;
    const decls = new Map(ctx.scenario.variables.map((v) => [v.name, v]));
    const ownedPage = new Map<string, string[]>();
    let done = 0;
    let skipped = 0;
    let failure: string | undefined;
    for (const [i, step] of steps.entries()) {
      const role = step.role ?? ctx.scenario.roles[0]!.id;
      ctx.stepId = step.id;
      ctx.role = role;
      app.runs.store.update(ctx.runId, (r) => {
        if (r.replay) r.replay.position = { caseId: "cleanup", stepId: step.id };
      });
      // The owned records this step touches, and whether this run created them.
      const owned = step.op === "navigate" ? ownedVars(step.url, decls) : CLEANUP_MUTATING.has(step.op) ? [...new Set([...("target" in step && step.target ? ownedVars(step.target, decls) : []), ...(ownedPage.get(role) ?? [])])] : [];
      const values: Record<string, string> = {};
      const missing: string[] = [];
      for (const name of owned) {
        try {
          values[name] = ctx.vars.get(name, this.site(ctx));
        } catch (e) {
          missing.push(`${name} (${(e as Error).message})`);
        }
      }
      const base = { stepId: step.id, sessionId: role, ...(owned.length ? { data: { owned: values } } : {}) };
      if (missing.length) {
        if (step.op === "navigate") ownedPage.set(role, []);
        skipped++;
        record("skipped", `${step.id} (${step.op}) not run: the run did not create ${missing.join(", ")}`, base);
        continue;
      }
      if (step.op === "navigate") ownedPage.set(role, owned);
      app.runs.setStep(ctx.runId, step.id);
      let out: StepOutcome;
      try {
        out = await this.step(ctx, step);
      } catch (e) {
        out = e instanceof StepBlocked ? { kind: "blocked", note: e.message } : { kind: "blocked", note: `engine error: ${(e as Error).message}` };
      }
      if (ctx.signal.aborted) return undefined;
      if (out.kind === "ok" && ctx.pendingDialog && steps[i + 1]?.op !== "dialog")
        out = { kind: "blocked", note: `a ${ctx.pendingDialog.type} dialog opened ("${truncate(ctx.pendingDialog.message, 120)}") and the cleanup does not answer it` };
      app.runs.setStep(ctx.runId, undefined);
      if (out.kind === "ok") {
        done++;
        record("done", `${step.id} (${step.op})${owned.length ? ` on ${owned.map((n) => `${n}=${values[n]}`).join(", ")}` : ""}`, base);
        continue;
      }
      if (out.kind === "stopped") {
        failure = "stopped by the human";
        record("skipped", `cleanup ${failure} at ${step.id}`, base);
        break;
      }
      record(out.kind === "uncertain" ? "uncertain" : "failed", `${step.id} (${step.op}): ${out.note}`, base);
      if (out.kind === "uncertain" || ctx.pendingDialog || policy === "required") {
        failure = `${step.id} ${out.kind === "uncertain" ? "had an unknown outcome" : "failed"}`;
        break;
      }
      skipped++;
    }
    if (failure) return `${policy === "required" ? "required " : ""}cleanup ended: ${failure}`;
    return `cleanup (${policy}): ${done} step(s) done${skipped ? `, ${skipped} not done` : ""}`;
  }

  /**
   * After an operation with an unknown outcome the replay pauses: the human inspects the browser,
   * records a reconciliation and resumes (or stops). A resume without reconciliation pauses again.
   */
  private async waitForReconcile(ctx: RunCtx, why: string): Promise<"continue" | "stopped" | "timeout"> {
    const { runs } = this.app;
    const gate = runs.gate(ctx.runId);
    runs.event(ctx.runId, {
      type: "uncertain",
      actor: "replay",
      status: "paused",
      summary: truncate(`replay paused: ${why}. Inspect the browser, record a reconciliation, then resume or stop the run.`, 500),
    });
    gate.pause();
    const deadline = Date.now() + this.app.config.timeouts.humanWaitMs;
    for (;;) {
      const left = deadline - Date.now();
      const woke = left > 0 && (await gate.waitFor((s) => s.control === "STOPPED" || s.control === "RUNNING", left, ctx.signal));
      if (ctx.signal.aborted || gate.state === "STOPPED") return "stopped";
      if (!woke) return "timeout";
      if (!runs.store.get(ctx.runId).reconcileRequired) return "continue";
      gate.pause();
      runs.event(ctx.runId, { type: "control", actor: "replay", status: gate.state, summary: "resume refused: reconcile the uncertain operation before resuming the replay" });
    }
  }

  /**
   * A manual step. The replay records the original instruction and waits, outside the browser queue
   * and with the browsers open, until a human confirms with a note (bounded by humanWaitMs; Stop
   * ends it). Then: the role's session must still be open with its profile, a fresh snapshot
   * replaces refs taken before, the postconditions are checked and the values the human supplied
   * become variables. Everything is recorded in the new run.
   */
  private async checkpoint(ctx: RunCtx, step: Extract<Step, { op: "checkpoint" }>): Promise<StepOutcome> {
    const { runs, config } = this.app;
    const role = ctx.role;
    const provides = step.provides ?? [];
    const decls = new Map(ctx.scenario.variables.map((v) => [v.name, v]));
    const waitMs = config.timeouts.humanWaitMs;
    const since = new Date();
    const record = (status: string, summary: string, extra: Partial<NewRunEvent> = {}) =>
      runs.event(ctx.runId, { type: "checkpoint", actor: "replay", status, ...(ctx.caseId ? { caseId: ctx.caseId } : {}), stepId: step.id, sessionId: role, summary: truncate(summary, 500), ...extra });
    runs.store.update(ctx.runId, (r) => {
      if (r.replay)
        r.replay.checkpoint = {
          caseId: ctx.caseId ?? "cleanup",
          stepId: step.id,
          role,
          instruction: step.instruction,
          expectedState: step.expectedState,
          provides,
          since: since.toISOString(),
          until: new Date(since.getTime() + waitMs).toISOString(),
        };
    });
    record("waiting", `waiting for the human (${role}): ${step.instruction}`, {
      expected: step.expectedState,
      data: { checkpoint: { instruction: step.instruction, expectedState: step.expectedState, sessionId: role, provides } },
    });

    const check = (c: CheckpointConfirmation): string | undefined => {
      const vars = c.variables ?? {};
      const extra = Object.keys(vars).filter((n) => !provides.includes(n));
      if (extra.length) return `this checkpoint does not take ${extra.join(", ")}${provides.length ? `; it takes ${provides.join(", ")}` : ""}`;
      const missing = provides.filter((n) => typeof vars[n] !== "string" || !vars[n]);
      if (missing.length) return `give a value for ${missing.join(", ")}`;
      for (const n of provides) {
        const v = vars[n]!;
        const type = decls.get(n)!.type;
        if (v.length > 500 || !isCaptureType(type, v)) return `${n} is not a valid ${type}`;
        if (redact(v) !== v) return `${n} looks like a credential; credentials are never stored as variables`;
      }
      return undefined;
    };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), waitMs);
    const onAbort = () => ac.abort();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    const gate = runs.gate(ctx.runId);
    void gate.waitFor((g) => g.control === "STOPPED", waitMs, ac.signal).then((stop) => stop && ac.abort());
    let c: CheckpointConfirmation | undefined;
    try {
      c = await this.checkpoints.wait(ctx.runId, step.id, check, ac.signal);
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      ac.abort();
      // At application shutdown the pending checkpoint stays recorded; the next start ends it (recover).
      if (!ctx.signal.aborted)
        runs.store.update(ctx.runId, (r) => {
          if (r.replay) delete r.replay.checkpoint;
        });
    }
    if (ctx.signal.aborted) return { kind: "stopped" };
    if (!c) {
      if (gate.state === "STOPPED") {
        record("stopped", `checkpoint ${step.id} ended: the run was stopped`);
        return { kind: "stopped" };
      }
      const note = `checkpoint ${step.id} was not confirmed within ${Math.round(waitMs / 1000)} s`;
      record("timeout", note);
      ctx.halt = note;
      return { kind: "blocked", note, diagnosed: true };
    }
    runs.event(ctx.runId, {
      type: "intervention",
      actor: "human",
      status: "confirmed",
      ...(ctx.caseId ? { caseId: ctx.caseId } : {}),
      stepId: step.id,
      sessionId: role,
      summary: truncate(`checkpoint ${step.id}: ${redact(c.note)}`, 500),
      data: { checkpoint: step.id, note: redact(c.note).slice(0, 1000), ...(c.by ? { by: c.by.slice(0, 100) } : {}), ...(provides.length ? { variables: c.variables } : {}) },
    });

    // The human may have changed anything: check the role's session, then take a fresh snapshot,
    // which replaces the refs of the page.
    const profile = ctx.scenario.roles.find((r) => r.id === role)?.profileId;
    const session = runs.store.get(ctx.runId).sessions.find((x) => x.sessionId === role);
    if (!session || session.profileId !== profile) {
      const note = `after checkpoint ${step.id} the session of role ${role} is not open with profile ${profile}`;
      record("failed", note);
      return { kind: "blocked", note };
    }
    const snap = await this.call(ctx, "browser_snapshot", { sessionId: role, maxChars: 2000 });
    if (snap === "stopped") return { kind: "stopped" };
    if (snap.status !== "OK") {
      const note = `after checkpoint ${step.id} the ${role} session could not be inspected: ${snap.error ?? snap.status}`;
      record("failed", note);
      return { kind: "blocked", note };
    }
    for (const [i, p] of (step.postconditions ?? []).entries()) {
      const assert = { op: "assert", id: step.id, ...(step.role ? { role: step.role } : {}), check: p.check, ...(p.target ? { target: p.target } : {}), ...(p.expected !== undefined ? { expected: p.expected } : {}) } as Step;
      const out = await this.step(ctx, assert);
      if (out.kind === "stopped") return out;
      if (out.kind !== "ok") {
        const note = `checkpoint ${step.id}: postcondition ${i + 1} (${p.check}) does not hold after the manual step: ${out.note}`;
        record("failed", note);
        return { kind: "blocked", note };
      }
    }
    for (const n of provides) {
      const why = ctx.vars.set(n, c.variables![n]!, this.site(ctx));
      if (why) {
        record("failed", `checkpoint ${step.id}: ${n} was refused: ${why}`);
        return { kind: "blocked", note: `variable ${n} supplied at checkpoint ${step.id} was refused: ${why}` };
      }
    }
    record("passed", `checkpoint ${step.id} confirmed${step.postconditions?.length ? `; ${step.postconditions.length} postcondition(s) hold` : ""}${provides.length ? `; supplied ${provides.join(", ")}` : ""}`);
    return { kind: "ok" };
  }

  /** Records what the page showed when a step failed or was blocked: URL, title and a screenshot. */
  private async diagnose(ctx: RunCtx, step: Step, session: string, kind: string, note: string): Promise<void> {
    const { runs, config } = this.app;
    // The page of an uncertain or dialog-blocked operation may not respond; record without inspecting it.
    const inspect = kind !== "uncertain" && !this.app.dialogs.current(session);
    const seen = inspect
      ? await this.observe(ctx, session, config.timeouts.actionMs + 5_000, async (page) => {
          const { file, rel } = runs.store.artifactPath(ctx.runId, "screenshots", `${step.id}-${kind}-${session}`, "png");
          await page.screenshot({ path: file, timeout: config.timeouts.actionMs });
          return { rel, url: page.url(), title: await page.title() };
        })
      : undefined;
    const ok = seen && seen !== "stopped" && !("error" in seen) ? seen : undefined;
    runs.event(ctx.runId, {
      type: "observation",
      actor: "replay",
      status: kind,
      summary: truncate(`step ${step.id} (${step.op}) ${kind === "fail" ? "failed" : kind}: ${note}`, 500),
      caseId: runs.store.get(ctx.runId).currentCaseId,
      stepId: step.id,
      sessionId: session,
      ...(ok ? { evidence: [ok.rel] } : {}),
      data: { diagnostics: ok ? { url: redact(ok.url), title: truncate(ok.title, 200) } : { inspected: false } },
    });
  }

  /** Executes one step. Anything but success ends its case. */
  private async step(ctx: RunCtx, step: Step): Promise<StepOutcome> {
    const session = step.role ?? ctx.scenario.roles[0]!.id;
    const base = { run: ctx.runId, sessionId: session };
    if (ctx.pendingDialog && step.op !== "dialog") {
      return { kind: "blocked", note: `a ${ctx.pendingDialog.type} dialog is open ("${truncate(ctx.pendingDialog.message, 120)}") and the scenario does not answer it` };
    }
    switch (step.op) {
      case "navigate":
        return this.outcome(ctx, await this.call(ctx, "browser_navigate", { ...base, url: this.value(ctx, step.url) }));
      case "click":
      case "fill":
      case "select":
      case "press":
      case "capture": {
        const target = step.target ? this.target(ctx, step.target) : undefined;
        if (target) {
          const res = await this.resolve(ctx, step, session, target);
          if (res !== "ok") return res;
        }
        const args = this.actionArgs(ctx, step, base, target);
        const r = await this.call(ctx, args.tool, args.args);
        if (r !== "stopped" && step.op === "capture") {
          const site = this.site(ctx);
          if (r.status === "OK" && typeof r.value === "string") {
            const rejected = ctx.vars.set(step.name, r.value, site);
            if (rejected) return { kind: "blocked", note: `capture of ${step.name} rejected: ${rejected}` };
          } else {
            ctx.vars.fail(step.name, r.error ?? (r.status === "OK" ? "no value" : r.status), site);
            if (r.status === "FAILED") return { kind: "blocked", note: `capture of ${step.name} failed: ${r.error ?? "no value"}` };
          }
        }
        return this.outcome(ctx, r);
      }
      case "wait":
      case "assert": {
        const target = step.target ? this.target(ctx, step.target) : undefined;
        const expected = step.expected === undefined ? undefined : typeof step.expected === "number" ? step.expected : this.value(ctx, step.expected);
        const r = await this.call(ctx, step.op === "assert" ? "browser_assert" : "browser_wait_for", {
          ...base,
          check: step.check,
          ...(target ? { target } : {}),
          ...(expected !== undefined ? { expected } : {}),
          ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
        });
        // The tools check the first match; a replay verdict must not depend on which of several elements that was.
        if (r !== "stopped" && target && step.check !== "count" && (r.status === "OK" || r.status === "FAILED" || r.status === "TIMEOUT")) {
          const amb = await this.ambiguity(ctx, session, target);
          if (amb) return { kind: "blocked", note: amb };
        }
        return this.outcome(ctx, r, step.op === "wait" ? "wait" : "assert");
      }
      case "switch_session":
        return this.outcome(ctx, await this.call(ctx, "browser_switch", base));
      case "screenshot":
        return this.outcome(ctx, await this.call(ctx, "browser_screenshot", { ...base, name: step.name }));
      case "dialog": {
        const pending = ctx.pendingDialog ?? (this.app.dialogs.current(session) ? this.app.dialogs.toPayload(this.app.dialogs.current(session)!) : undefined);
        if (!pending) return { kind: "fail", note: "the scenario expects a JavaScript dialog, but none is open" };
        if (step.expectType || step.expectMessage) {
          const r = await this.call(ctx, "browser_assert", {
            ...base,
            check: "dialog",
            ...(step.expectType ? { dialogType: step.expectType } : {}),
            ...(step.expectMessage ? { expected: this.value(ctx, step.expectMessage) } : {}),
          });
          const o = this.outcome(ctx, r, "assert");
          if (o.kind !== "ok") return o;
        }
        ctx.pendingDialog = undefined;
        const r = await this.call(ctx, "browser_handle_dialog", {
          run: ctx.runId,
          dialogId: pending.dialog,
          action: step.action,
          ...(step.promptText ? { promptText: this.value(ctx, step.promptText) } : {}),
        });
        if (r === "stopped") return { kind: "stopped" };
        const trigger = r.trigger as ToolResult | undefined;
        if (r.status === "OK" && trigger && trigger.status !== "OK") return this.outcome(ctx, trigger);
        return this.outcome(ctx, r);
      }
      case "checkpoint":
        return this.checkpoint(ctx, step);
    }
  }

  private actionArgs(ctx: RunCtx, step: Step, base: { run: string; sessionId: string }, target: Target | undefined): { tool: ReplayTool; args: Record<string, unknown> } {
    const t = target ? { target } : {};
    switch (step.op) {
      case "click":
        return { tool: "browser_click", args: { ...base, ...t, ...(step.double ? { double: true } : {}) } };
      case "fill":
        return { tool: "browser_fill", args: { ...base, ...t, value: this.value(ctx, step.value), ...inputKind(step.value) } };
      case "select":
        return { tool: "browser_select_option", args: { ...base, ...t, values: step.values.map((v) => this.value(ctx, v)), ...(step.values.length === 1 ? inputKind(step.values[0]!) : {}) } };
      case "press":
        return { tool: "browser_press_key", args: { ...base, ...t, key: step.key } };
      case "capture":
        return { tool: "browser_capture", args: { ...base, ...t, name: step.name, source: step.source, type: step.type, ...(step.pattern ? { pattern: step.pattern } : {}) } };
      default:
        throw new StepBlocked(`operation ${step.op} is not an element action`);
    }
  }

  /** Waits (bounded) until the step's target matches exactly one visible element; records why not. */
  private async resolve(ctx: RunCtx, step: Step, session: string, target: Target): Promise<"ok" | StepOutcome> {
    if (!ELEMENT_ACTIONS.has(step.op)) return "ok";
    const timeoutMs = step.timeoutMs ?? this.app.config.timeouts.actionMs;
    const r = await this.observe(ctx, session, timeoutMs + 10_000, async (page) =>
      this.resolver.resolve(page, target, {
        timeoutMs,
        signal: ctx.signal,
        screenshot: async (p) => {
          const { file, rel } = this.app.runs.store.artifactPath(ctx.runId, "screenshots", `${step.id}-unresolved-${session}`, "png");
          await p.screenshot({ path: file, timeout: this.app.config.timeouts.actionMs });
          return rel;
        },
      }),
    );
    if (r === "stopped") return { kind: "stopped" };
    if ("error" in r) return { kind: "blocked", note: r.error };
    if (r.ok) return "ok";
    this.app.runs.event(ctx.runId, {
      type: "action",
      actor: "replay",
      status: `ERROR:${r.code}`.slice(0, 32),
      summary: `${step.op} not executed: ${r.message}`,
      caseId: this.app.runs.store.get(ctx.runId).currentCaseId,
      stepId: step.id,
      sessionId: session,
      actual: r.message,
      ...(r.diagnostics.screenshot ? { evidence: [r.diagnostics.screenshot] } : {}),
      data: { diagnostics: diagnosticsData(r.diagnostics) },
    });
    return { kind: "blocked", note: r.message, diagnosed: true };
  }

  /** After an assertion: does its target match several elements? */
  private async ambiguity(ctx: RunCtx, session: string, target: Target): Promise<string | undefined> {
    const r = await this.observe(ctx, session, 10_000, (page) => this.resolver.resolve(page, target, { timeoutMs: 0, visible: false }));
    if (r === "stopped" || "error" in r || r.ok) return undefined;
    if (r.code === "TARGET_AMBIGUOUS" || r.code === "CONTAINER_AMBIGUOUS") return `${r.message} (the assertion cannot tell which one it checked)`;
    return undefined;
  }

  /** Runs a read-only page inspection in the operation queue, without recording it as a tool call. */
  private async observe<T>(ctx: RunCtx, session: string, timeoutMs: number, fn: (page: import("playwright").Page) => Promise<T>): Promise<T | { error: string } | "stopped"> {
    if (this.app.runs.gate(ctx.runId).state === "STOPPED") return "stopped";
    const outcome = await this.app.scheduler.submit<T>({
      id: `replay-resolve-${ctx.runId}-${Date.now()}`,
      kind: "observation",
      label: "replay_resolve",
      sessionId: session,
      timeoutMs,
      admit: () => (this.app.dialogs.current(session) ? { ok: false, reason: "DIALOG_PENDING" } : { ok: true }),
      run: async () => fn(this.app.sessions.page(session).page),
    });
    if (outcome.status === "ok") return outcome.value;
    if (outcome.status === "error") return { error: redact(outcome.error.message.split("\n")[0] ?? "error") };
    return { error: `target resolution ${outcome.status}${outcome.status === "blocked" ? `: ${outcome.reason}` : ""}` };
  }

  /**
   * One tool call. A call the gate refused because the human paused the run (or step mode waits for
   * a permit) had no side effects; it is repeated once the run may continue.
   */
  private async call(ctx: RunCtx, tool: ReplayTool, args: Record<string, unknown>): Promise<ToolResult | "stopped"> {
    const gate = this.app.runs.gate(ctx.runId);
    for (;;) {
      if (ctx.signal.aborted) return "stopped";
      const r = await ctx.tools.call(tool, tool === "browser_handle_dialog" ? args : { run: ctx.runId, ...args }, ctx.signal);
      if (r.status !== "BLOCKED") {
        if (r.status === "DIALOG_PENDING") ctx.pendingDialog = { dialog: String(r.dialog), type: String(r.type), message: String(r.message ?? "") };
        return r;
      }
      if (r.reason === "STOPPED") return "stopped";
      if (r.reason !== "PAUSED" && r.reason !== "PAUSE_REQUESTED") return r;
      const resumed = await gate.waitFor((s) => s.control === "STOPPED" || (s.control === "RUNNING" && (!s.stepMode || s.stepPermits > 0)), this.app.config.timeouts.humanWaitMs, ctx.signal);
      if (!resumed && !ctx.signal.aborted && gate.state !== "STOPPED") ctx.halt = `the run stayed paused for more than ${Math.round(this.app.config.timeouts.humanWaitMs / 1000)} s`;
      if (!resumed || gate.state === "STOPPED") return "stopped";
    }
  }

  private outcome(ctx: RunCtx, r: ToolResult | "stopped", kind: "action" | "assert" | "wait" = "action"): StepOutcome {
    if (r === "stopped") return { kind: "stopped" };
    const err = truncate(`${r.status}${r.code ? ` ${String(r.code)}` : ""}${r.reason ? ` ${r.reason}` : ""}: ${r.error ?? ""}`.replace(/: $/, ""), 300);
    switch (r.status) {
      case "OK":
        return { kind: "ok", result: r };
      case "DIALOG_PENDING":
        // The next step must answer it; the triggering operation's own outcome comes with the answer.
        return { kind: "ok", result: r };
      case "FAILED":
        return kind === "assert"
          ? { kind: "fail", note: `expected ${String(r.expected ?? "")}, observed ${String(r.actual ?? "")}`.slice(0, 500) }
          : { kind: "blocked", note: err };
      case "TIMEOUT":
        return kind === "wait" ? { kind: "blocked", note: `condition not met: ${String(r.expected ?? "")} (last observed ${String(r.actual ?? "")})`.slice(0, 500) } : { kind: "blocked", note: err };
      case "UNCERTAIN":
        return { kind: "uncertain", note: err };
      default:
        void ctx;
        return { kind: "blocked", note: err };
    }
  }

  // Values and targets ---------------------------------------------------------------------------

  private value(ctx: RunCtx, v: Value): string {
    try {
      return ctx.data.resolve(v, ctx.stepId, (name) => ctx.vars.get(name, this.site(ctx))).value;
    } catch (e) {
      if (e instanceof DataError) throw new StepBlocked(e.message);
      throw e;
    }
  }

  private site(ctx: RunCtx): VarSite {
    return { caseId: ctx.caseId, role: ctx.role, stepId: ctx.stepId };
  }

  private dataProvider(params: Record<string, string>, opts: ReplayStartInput["data"], scenarioId: string): TestDataProvider {
    if (opts?.seed !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(opts.seed)) throw new ReplayError("seed must be 8 to 64 letters, digits, '_' or '-'", "INVALID_DATA");
    const clock = opts?.clock === undefined ? undefined : new Date(opts.clock);
    if (clock && Number.isNaN(clock.getTime())) throw new ReplayError("clock must be an ISO date and time", "INVALID_DATA");
    const { replay } = this.app.config;
    // Fresh data never repeats a value an earlier replay of the scenario generated; a deliberate
    // reproduction (given seed) uses the same values again.
    const avoid = opts?.seed
      ? []
      : this.app.runs.store
          .listRuns()
          .filter((r) => r.replay?.scenarioId === scenarioId)
          .flatMap((r) => r.replay?.data?.values.map((v) => v.value) ?? []);
    return new TestDataProvider({ params, secretEnv: replay.secretEnv, emailDomain: replay.emailDomain, avoid, ...(opts?.seed ? { seed: opts.seed } : {}), ...(clock ? { clock } : {}) });
  }

  private target(ctx: RunCtx, t: ScenarioTarget): Target {
    if (t.ref) throw new StepBlocked("a snapshot ref cannot be replayed");
    const { within, ref: _ref, ...own } = t;
    const out = { ...own } as Target;
    if (within) {
      const { hasText, ...c } = within;
      out.within = { ...c, ...(hasText !== undefined ? { hasText: this.value(ctx, hasText) } : {}) } as Container;
    }
    return out;
  }

  private end(runId: string, outcome: string, notRun?: CaseResult): RunRecord {
    if (notRun) for (const c of this.app.runs.store.get(runId).cases.filter((x) => x.result === "NOT_RUN")) this.app.runs.setCaseResult(runId, c.id, notRun, outcome);
    return this.app.runs.finish(runId, outcome);
  }

  private abortRun(runId: string, outcome: string): RunRecord {
    this.app.log(`replay ${runId}: ${outcome}`);
    try {
      this.app.runs.setStep(runId, undefined);
      return this.app.runs.isTerminal(runId) ? this.app.runs.store.get(runId) : this.app.runs.finish(runId, outcome);
    } catch {
      return this.app.runs.store.get(runId);
    }
  }
}

interface RunCtx {
  runId: string;
  scenario: Scenario;
  data: TestDataProvider;
  vars: VariableStore;
  /** The case being executed (undefined outside cases) and the role of the current step. */
  caseId: string | undefined;
  role: string;
  tools: ToolInvoker;
  /** The step being executed; generated values are recorded against it. */
  stepId: string;
  signal: AbortSignal;
  /** A dialog the last step opened; the next step must answer it. */
  pendingDialog: { dialog: string; type: string; message: string } | undefined;
  /** Why the replay ends before its last case, when not stopped by the human. */
  halt?: string;
}

/** What a fill or select records as the kind of its input (RD3), so values stay protected. */
function inputKind(v: Value): { input?: Record<string, string> } {
  if ("param" in v) return { input: { kind: "param", name: v.param } };
  if ("var" in v) return { input: { kind: "var", name: v.var } };
  if ("secret" in v) return { input: { kind: "secret", name: v.secret } };
  if ("generate" in v) return { input: { kind: "generated", rule: v.generate.kind } };
  if ("concat" in v) {
    const parts = v.concat.map(inputKind);
    const secret = parts.find((p) => p.input?.kind === "secret");
    return secret ?? {};
  }
  return {};
}

function diagnosticsData(d: ResolveDiagnostics): Record<string, unknown> {
  return {
    target: d.target,
    url: d.url,
    matches: d.matches,
    waitedMs: d.waitedMs,
    ...(d.title ? { title: d.title } : {}),
    ...(d.candidates ? { candidates: d.candidates } : {}),
    ...(d.sameRole ? { sameRole: d.sameRole } : {}),
  };
}

/** The run plan of a replay: the scenario's cases and steps, approved by the scenario's approval (RD6). */
export function planMarkdown(s: Scenario, revision: number): string {
  const L = [`# Replay: ${s.title}`, "", `Scenario \`${s.id}\` revision ${revision}${s.sourceRun ? `, recorded in run \`${s.sourceRun}\`` : ""}. Approved scenario revisions are the plan of a replay.`, ""];
  L.push(`Roles: ${s.roles.map((r) => `${r.id} (profile ${r.profileId})`).join(", ")}`, "");
  for (const c of s.cases) {
    L.push(`## ${c.id} — ${c.title}`, "");
    for (const st of c.steps) L.push(`- ${st.id}: ${st.op}${st.role ? ` [${st.role}]` : ""}${st.note ? ` — ${st.note}` : ""}`);
    L.push("");
  }
  return L.join("\n");
}
