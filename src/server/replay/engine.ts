import type { App } from "../app.js";
import type { RunRecord } from "../../shared/run.js";
import type { Scenario, ScenarioTarget, Step, Value } from "../../shared/scenario.js";
import type { CaseResult } from "../../shared/status.js";
import type { ToolResult } from "../../shared/tools.js";
import type { Container, Target } from "../browser/index.js";
import { redact, truncate } from "../security/index.js";
import { REPLAY_CLIENT_PREFIX } from "../runs/manager.js";
import { ScenarioRepoError } from "./repository.js";
import { LocatorResolver, type ResolveDiagnostics } from "./locator.js";
import { ToolInvoker, type ReplayTool } from "./invoker.js";
import { DataError, TestDataProvider } from "./data.js";
import { VariableStore, type VarSite } from "./variables.js";

export type ReplayErrorCode = "NOT_APPROVED" | "MISSING_PARAMS" | "REPLAY_BUSY" | "SUITE_NOT_FOUND" | "SCENARIO_NOT_FOUND" | "INVALID_DATA";

export class ReplayError extends Error {
  constructor(
    message: string,
    readonly code: ReplayErrorCode,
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

  constructor(private readonly app: App) {}

  /** Creates the replay run and starts executing it; refuses unapproved revisions and missing parameters. */
  async start(input: ReplayStartInput): Promise<ReplayHandle> {
    const { app } = this;
    let meta;
    try {
      meta = app.scenarios.meta(input.scenarioId);
    } catch (e) {
      if (e instanceof ScenarioRepoError) throw new ReplayError(e.message, "SCENARIO_NOT_FOUND");
      throw e;
    }
    const revision = input.revision ?? app.scenarios.latestApproved(input.scenarioId)?.revision;
    if (revision === undefined) throw new ReplayError(`scenario ${input.scenarioId} has no approved revision`, "NOT_APPROVED");
    let ref;
    try {
      ref = app.scenarios.refFor(input.scenarioId, revision);
    } catch (e) {
      if (e instanceof ScenarioRepoError) throw new ReplayError(e.message, e.code === "NOT_APPROVABLE" ? "NOT_APPROVED" : "SCENARIO_NOT_FOUND");
      throw e;
    }
    const { scenario } = app.scenarios.read(input.scenarioId, revision);
    const params = this.params(scenario, input.params ?? {});
    const data = this.dataProvider(params, input.data);
    const busy = app.runs.executingRun();
    if (busy) throw new ReplayError(`run ${busy} is executing; only one run executes at a time`, "REPLAY_BUSY");
    if (!app.runs.store.listSuites().some((s) => s.id === meta.suiteId)) throw new ReplayError(`suite ${meta.suiteId} does not exist`, "SUITE_NOT_FOUND");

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
    const ac = new AbortController();
    this.running.set(runId, ac);
    const done = this.execute(runId, scenario, data, ac.signal)
      .catch((e: unknown) => this.abortRun(runId, `replay engine error: ${(e as Error).message}`))
      .finally(() => this.running.delete(runId));
    return { runId, done };
  }

  /** Cancels waits of running replays (application shutdown). */
  cancelAll(): void {
    for (const ac of this.running.values()) ac.abort();
  }

  isRunning(runId: string): boolean {
    return this.running.has(runId);
  }

  private params(scenario: Scenario, given: Record<string, string>): Record<string, string> {
    const known = new Set(scenario.params.map((p) => p.name));
    const unknown = Object.keys(given).filter((k) => !known.has(k));
    if (unknown.length) throw new ReplayError(`unknown parameter(s): ${unknown.join(", ")}`, "MISSING_PARAMS");
    const out: Record<string, string> = {};
    const missing: string[] = [];
    for (const p of scenario.params) {
      const v = given[p.name] ?? p.default;
      if (v === undefined) {
        if (p.required !== false) missing.push(p.name);
      } else out[p.name] = v;
    }
    if (missing.length) throw new ReplayError(`missing parameter(s): ${missing.join(", ")}`, "MISSING_PARAMS");
    return out;
  }

  // Execution -----------------------------------------------------------------------------------

  private async execute(runId: string, scenario: Scenario, data: TestDataProvider, signal: AbortSignal): Promise<RunRecord> {
    const { app } = this;
    const tools = new ToolInvoker(app, `${REPLAY_CLIENT_PREFIX}${runId}`);
    const ctx: RunCtx = { runId, scenario, data, vars: new VariableStore(scenario.variables), tools, signal, pendingDialog: undefined, stepId: "", caseId: undefined, role: scenario.roles[0]!.id };
    data.onRealized((d) =>
      app.runs.store.update(runId, (r) => {
        if (r.replay) r.replay.data = d;
      }),
    );

    for (const role of scenario.roles) {
      const r = await this.call(ctx, "browser_open", { sessionId: role.id, profileId: role.profileId, role: role.id });
      if (r === "stopped") return this.end(runId, "stopped by the human");
      if (r.status !== "OK") return this.end(runId, `session ${role.id} could not be opened: ${r.error ?? r.status}`, "BLOCKED");
    }

    let stopped = false;
    for (const c of scenario.cases) {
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
    app.runs.store.update(runId, (r) => {
      if (r.replay) delete r.replay.position;
    });
    const rec = app.runs.store.get(runId);
    if (app.runs.gate(runId).state === "STOPPED") return this.end(runId, "stopped by the human");
    if (ctx.halt) return this.end(runId, ctx.halt);
    return this.end(runId, `replay of scenario ${scenario.id} revision ${rec.replay?.scenarioRevision} finished`);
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
        return { kind: "blocked", note: `manual checkpoint "${truncate(step.instruction, 200)}" is not supported by this replay engine version` };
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

  private dataProvider(params: Record<string, string>, opts: ReplayStartInput["data"]): TestDataProvider {
    if (opts?.seed !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(opts.seed)) throw new ReplayError("seed must be 8 to 64 letters, digits, '_' or '-'", "INVALID_DATA");
    const clock = opts?.clock === undefined ? undefined : new Date(opts.clock);
    if (clock && Number.isNaN(clock.getTime())) throw new ReplayError("clock must be an ISO date and time", "INVALID_DATA");
    const { replay } = this.app.config;
    return new TestDataProvider({ params, secretEnv: replay.secretEnv, emailDomain: replay.emailDomain, ...(opts?.seed ? { seed: opts.seed } : {}), ...(clock ? { clock } : {}) });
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
