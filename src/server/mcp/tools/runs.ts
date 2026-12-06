import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CaseIdSchema, RunIdSchema, SuiteIdSchema } from "../../../shared/ids.js";
import { EVENT_TYPES, type RunEvent } from "../../../shared/events.js";
import { CaseResultSchema, RunModeSchema } from "../../../shared/status.js";
import { countResults } from "../../../shared/run.js";
import { RuleIdSchema } from "../../../shared/knowledge.js";
import type { ToolResult } from "../../../shared/tools.js";
import { confinePath, isUrlAllowed, redact, safeUrlForLog, truncate } from "../../security/index.js";
import { AttachError, CaseResultError } from "../../runs/index.js";
import { defineTool, ToolError, type ToolDeps } from "./runtime.js";

const MAX_PAGE = 200;
const MAX_TEXT = 20_000;
const TEXT_EXT = new Set([".md", ".txt", ".log", ".json", ".jsonl"]);

function requireRun(deps: ToolDeps, runId: string) {
  if (!deps.app.runs.store.has(runId)) throw new ToolError(`run ${runId} does not exist`, "ERROR", "RUN_NOT_FOUND", "List runs with test_run_list.");
  return deps.app.runs.store.get(runId);
}

function requireOpen(deps: ToolDeps, runId: string) {
  const rec = requireRun(deps, runId);
  if (deps.app.runs.isTerminal(runId))
    throw new ToolError(`run ${runId} is ${rec.lifecycle} and cannot be changed`, "ERROR", "RUN_TERMINAL", "Start a new run in the same suite for a rerun.");
  return rec;
}

/** Mutating run tools are reserved for the attached agent; a replaced (stale) agent is rejected. */
function requireAttached(deps: ToolDeps, runId: string) {
  const rec = requireOpen(deps, runId);
  const me = deps.clientSessionId();
  if (!deps.app.runs.touch(runId, me)) {
    const holder = deps.app.runs.attachedClient(runId);
    throw new ToolError(
      holder ? `run ${runId} is attached to another agent session` : `this agent session is not attached to run ${runId}`,
      "BLOCKED",
      "NOT_ATTACHED",
      holder ? "Another agent took over this run; stop working on it." : "Attach explicitly with test_run_attach after checking the run status.",
      "NOT_ATTACHED",
    );
  }
  return rec;
}

/**
 * Brings back the browser sessions of a run that are no longer open (after an application
 * restart). Only profiles configured with `reopenAfterRestart` are reopened, at the session's entry
 * URL when policy still allows it; the others are reported for the agent to reopen with
 * browser_open. Reopening never restores identity or page state: the run keeps requiring
 * reconciliation, so the agent verifies who is signed in and where before any mutation.
 */
async function reopenRunSessions(deps: ToolDeps, runId: string): Promise<Record<string, unknown>[]> {
  const { app } = deps;
  const out: Record<string, unknown>[] = [];
  for (const s of app.runs.store.get(runId).sessions) {
    const base = { session: s.sessionId, profile: s.profileId, ...(s.role ? { role: s.role } : {}) };
    if (app.sessions.has(s.sessionId)) {
      out.push({ ...base, state: "open" });
      continue;
    }
    const profile = app.config.profiles.find((p) => p.id === s.profileId);
    if (!profile?.reopenAfterRestart) {
      out.push({ ...base, state: "closed", reopen: "browser_open with this sessionId, profileId and role" });
      continue;
    }
    const url = s.entryUrl && isUrlAllowed(s.entryUrl, app.config.policy.allowedDomains) ? s.entryUrl : undefined;
    try {
      await app.sessions.open(s.sessionId, s.profileId, url, s.role ? { role: s.role } : {});
      const info = await app.sessions.info(s.sessionId);
      const at = info.primaryPage.url ? safeUrlForLog(info.primaryPage.url) : "about:blank";
      app.runs.recordEvent(runId, {
        type: "session.opened",
        actor: "server",
        status: "reopened",
        sessionId: s.sessionId,
        summary: `reopened session ${s.sessionId} (profile ${s.profileId}) after restart at ${at}${info.primaryPage.title ? ` "${truncate(info.primaryPage.title, 80)}"` : ""}; identity and page state not yet verified`,
      });
      out.push({ ...base, state: "reopened", url: at, ...(info.primaryPage.title ? { title: truncate(info.primaryPage.title, 120) } : {}), verify: true });
    } catch (e) {
      const msg = truncate((e as Error).message, 200);
      app.runs.recordEvent(runId, { type: "session.closed", actor: "server", status: "reopen_failed", sessionId: s.sessionId, summary: `could not reopen session ${s.sessionId}: ${msg}` });
      out.push({ ...base, state: "reopen_failed", error: msg });
    }
  }
  return out;
}

async function attachOrThrow(deps: ToolDeps, runId: string, clientId: string, takeover?: boolean) {
  const attach = () => deps.app.runs.attach(runId, clientId, takeover ? { takeover } : {});
  try {
    return await attach();
  } catch (e) {
    if (!(e instanceof AttachError)) throw e;
    // The holder dropped its connection (e.g. the previous Claude Code process exited) and is about
    // to be released: wait for that instead of asking for a takeover.
    const holder = deps.app.runs.attachedClient(runId);
    const releasing = e.code === "ATTACHED_ELSEWHERE" && holder ? deps.app.mcp?.releasingIn(holder) : undefined;
    if (releasing !== undefined && holder) {
      const deadline = Date.now() + releasing + 2_000;
      while (Date.now() < deadline && deps.app.runs.attachedClient(runId) === holder) await new Promise((r) => setTimeout(r, 200));
      if (deps.app.runs.attachedClient(runId) !== holder) {
        try {
          return await attach();
        } catch (e2) {
          if (!(e2 instanceof AttachError)) throw e2;
          e = e2;
        }
      }
    }
    const err = e as AttachError;
    throw new ToolError(err.message, "ERROR", err.code, err.code === "RUN_TERMINAL" ? "Start a new run in the same suite for a rerun." : "Ask the human before taking over with takeover=true.");
  }
}

/**
 * Default event view for agents: what happened, in which case and session, and its outcome. The
 * timeline fields (timestamps, durations, page, raw data) stay in steps.jsonl and `full: true`;
 * the operation ID is kept where reconciliation needs it.
 */
function compactEvent<E extends { ts?: string; actor?: string; status?: string; pageId?: string; durationMs?: number; operationId?: string; data?: unknown }>(e: E) {
  const { ts: _t, pageId: _p, durationMs: _d, data: _x, operationId, actor, status, ...rest } = e;
  return {
    ...rest,
    ...(actor && actor !== "agent" ? { actor } : {}),
    ...(status && status !== "OK" ? { status } : {}),
    ...(operationId && status?.startsWith("UNCERTAIN") ? { operationId } : {}),
  };
}

export function registerRunTools(server: McpServer, deps: ToolDeps): void {
  const { app } = deps;
  const runs = app.runs;
  /** Records the approved knowledge revision a plan was made with. Knowledge problems never fail the call. */
  const noteKnowledge = async (runId: string) => {
    try {
      const st = (await app.knowledge.load()).status;
      if (st.revision) runs.setKnowledge(runId, { revision: st.revision, state: st.state });
    } catch (e) {
      app.log(`knowledge revision not recorded for ${runId}: ${(e as Error).message}`);
    }
  };
  const uiUrl = (id: string) => (app.http ? `${app.url}runs/${id}` : undefined);
  const clientId = () => deps.clientSessionId() ?? "unknown";

  defineTool(
    server,
    "test_run_start",
    "Start a new test run (for a new task; never for a continuation — use test_run_attach). Reuses the suite by suiteId or exact suite name. Optionally submit the initial Markdown plan. Returns run ID, artifact directory and UI URL.",
    {
      name: z.string().min(1).max(120),
      suiteId: SuiteIdSchema.optional(),
      suite: z.string().min(1).max(120).optional().describe("Suite name; an existing suite with this name is reused."),
      task: z.string().max(4000).optional(),
      mode: RunModeSchema.exclude(["replay"]).optional().describe("interactive (default; human approves the plan) or autonomous."),
      strategies: z.array(z.string().max(64)).max(20).optional(),
      skillVersion: z.string().max(32).optional(),
      environment: z.string().max(200).optional(),
      plan: z.string().max(100_000).optional().describe("Initial Markdown plan."),
    },
    async (a) => {
      if (a.suiteId && !runs.store.listSuites().some((s) => s.id === a.suiteId)) throw new ToolError(`suite ${a.suiteId} does not exist`, "ERROR", "SUITE_NOT_FOUND");
      const replaying = runs.replayExecuting();
      if (replaying) throw new ToolError(`replay run ${replaying} is executing`, "BLOCKED", "REPLAY_RUNNING", "Only one run executes at a time. Wait until the replay finishes or the human stops it.");
      const rec = runs.create({
        name: a.name,
        ...(a.suiteId ? { suiteId: a.suiteId } : {}),
        ...(a.suite ? { suiteName: a.suite } : {}),
        ...(a.task ? { task: a.task } : {}),
        ...(a.mode ? { mode: a.mode } : {}),
        ...(a.strategies ? { strategies: a.strategies } : {}),
        ...(a.skillVersion ? { skillVersion: a.skillVersion } : {}),
        ...(a.environment ? { environment: a.environment } : {}),
        ...(a.plan ? { plan: a.plan } : {}),
      });
      const att = await attachOrThrow(deps, rec.id, clientId());
      if (a.plan) await noteKnowledge(rec.id);
      const url = uiUrl(rec.id);
      return {
        status: "OK",
        run: rec.id,
        ...(att.interrupted ? { interrupted: att.interrupted } : {}),
        suite: { id: rec.suiteId, name: rec.suiteName },
        dir: path.resolve(runs.store.runDir(rec.id)),
        ...(url ? { ui: url } : {}),
        plan: { state: rec.plan.state, revision: rec.plan.revision },
      };
    },
  );

  defineTool(
    server,
    "test_run_list",
    "List test runs (newest first) with compact IDs, suite, status and resume eligibility. Default: unfinished runs only.",
    {
      suiteId: SuiteIdSchema.optional(),
      filter: z.enum(["unfinished", "all"]).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      offset: z.number().int().min(0).optional(),
    },
    async (a) => {
      const all = runs.store.listRuns(a.suiteId ? { suiteId: a.suiteId } : {}).filter((r) => (a.filter ?? "unfinished") === "all" || (r.lifecycle !== "completed" && r.lifecycle !== "stopped"));
      const offset = a.offset ?? 0;
      const limit = a.limit ?? 20;
      const page = all.slice(offset, offset + limit);
      return {
        status: "OK",
        runs: page.map((r) => {
          const c = countResults(r.cases);
          return {
            run: r.id,
            name: r.name,
            suite: r.suiteName,
            suiteId: r.suiteId,
            lifecycle: r.lifecycle,
            control: r.control,
            started: r.startedAt,
            cases: `${c.PASS} pass, ${c.FAIL} fail, ${c.BLOCKED} blocked, ${c.NOT_RUN} not run`,
            resumable: r.lifecycle === "active" || r.lifecycle === "interrupted",
          };
        }),
        total: all.length,
        ...(offset + limit < all.length ? { nextOffset: offset + limit } : {}),
      };
    },
  );

  defineTool(
    server,
    "test_run_attach",
    "Attach this agent to an existing unfinished run (explicit continuation). Interrupts any other executing run. A run held by another live agent session needs takeover=true (only when the human asked). Returns compact saved progress. Never replays prior steps; re-observe pages and reconcile before mutating.",
    { run: RunIdSchema, takeover: z.boolean().optional() },
    async (a) => {
      requireOpen(deps, a.run);
      const att = await attachOrThrow(deps, a.run, clientId(), a.takeover);
      runs.deliverPending(a.run);
      const browsers = await reopenRunSessions(deps, a.run);
      const url = uiUrl(a.run);
      return {
        status: "OK",
        ...(att.interrupted ? { interrupted: att.interrupted } : {}),
        ...(att.replaced ? { replaced: true } : {}),
        ...runs.status(a.run),
        ...(browsers.length ? { sessions: browsers } : {}),
        dir: path.resolve(runs.store.runDir(a.run)),
        ...(url ? { ui: url } : {}),
        hint: "Verify session identity, authentication and actual page state (browser_snapshot) before continuing; do not repeat completed or uncertain steps blindly.",
      };
    },
  );

  defineTool(server, "test_run_detach", "Detach this agent from a run, leaving it interrupted and resumable. Browser sessions stay open.", { run: RunIdSchema }, async (a) => {
    requireRun(deps, a.run);
    const holder = runs.attachedClient(a.run);
    if (holder && holder !== clientId()) throw new ToolError(`run ${a.run} is attached to another agent session`, "ERROR", "ATTACHED_ELSEWHERE");
    await runs.detach(a.run);
    return { status: "OK", run: a.run, lifecycle: runs.store.get(a.run).lifecycle };
  });

  defineTool(
    server,
    "test_run_status",
    "Compact run state: lifecycle, control (RUNNING/PAUSED/…), plan state, case counts, current case, pending human instructions, uncertain operations and a pending dialog.",
    { run: RunIdSchema },
    async (a) => {
      requireRun(deps, a.run);
      if (runs.attachedClient(a.run) === deps.clientSessionId()) runs.deliverPending(a.run);
      const dialog = deps.app.pendingDialog(a.run);
      return { status: "OK", ...runs.status(a.run), ...(dialog ? { pendingDialog: dialog } : {}) };
    },
  );

  defineTool(
    server,
    "test_run_event",
    "Record a timeline event: plan (Markdown revision), case_start, case_result, step, defect (expected vs actual), observation, note, cleanup, acknowledge (human instructions), reconcile (after UNCERTAIN, interruption or intervention), checkpoint (human-only step, e.g. sign-in; expected = state to continue). Browser calls are recorded automatically.",
    {
      run: RunIdSchema,
      type: z.enum(["plan", "case_start", "case_result", "step", "defect", "observation", "note", "cleanup", "reconcile", "acknowledge", "checkpoint"]),
      cleanupStatus: z.enum(["done", "partial", "failed", "skipped"]).optional().describe("cleanup; default done"),
      instructionIds: z.array(z.string().max(32)).max(20).optional().describe("acknowledge; summary = how you follow them"),
      operationIds: z.array(z.string().max(32)).max(20).optional().describe("reconcile; default all"),
      summary: z.string().min(1).max(500).optional(),
      caseId: CaseIdSchema.optional(),
      title: z.string().max(300).optional(),
      retestOf: CaseIdSchema.optional().describe("case_start: the case this retests"),
      result: CaseResultSchema.optional(),
      plan: z.string().max(100_000).optional().describe("Markdown"),
      cases: z
        .array(z.object({ id: CaseIdSchema, title: z.string().min(1).max(300), strategy: z.string().max(64).optional(), rules: z.array(RuleIdSchema).max(20).optional() }).strict())
        .max(500)
        .optional()
        .describe("plan"),
      expected: z.string().max(2000).optional(),
      actual: z.string().max(2000).optional(),
      evidence: z.array(z.string().max(300)).max(20).optional(),
      sessionId: z.string().max(32).optional(),
      role: z.string().max(64).optional(),
      rules: z.array(RuleIdSchema).max(20).optional().describe("knowledge rule IDs"),
    },
    async (a): Promise<ToolResult> => {
      requireAttached(deps, a.run);
      const common = {
        ...(a.rules?.length ? { rules: a.rules } : {}),
        ...(a.sessionId ? { sessionId: a.sessionId } : {}),
        ...(a.role ? { role: a.role } : {}),
        ...(a.expected ? { expected: a.expected } : {}),
        ...(a.actual ? { actual: a.actual } : {}),
        ...(a.evidence?.length ? { evidence: a.evidence } : {}),
      };
      const need = <T>(v: T | undefined, field: string): T => {
        if (v === undefined || v === "") throw new ToolError(`'${field}' is required for type ${a.type}`, "ERROR", "INVALID_ARGS");
        return v;
      };
      const caseCall = (fn: () => RunEvent): RunEvent => {
        try {
          return fn();
        } catch (e) {
          if (e instanceof CaseResultError) throw new ToolError(e.message, "ERROR", e.code);
          throw e;
        }
      };
      switch (a.type) {
        case "plan": {
          const { rec, event, replan } = runs.submitPlan(a.run, need(a.plan, "plan"), a.cases, a.summary);
          await noteKnowledge(a.run);
          const awaiting = rec.plan.state === "awaiting_approval";
          return {
            status: "OK",
            seq: event.seq,
            plan: { state: rec.plan.state, revision: rec.plan.revision },
            ...(replan ? { control: "REPLAN_REQUIRED" } : {}),
            ...(awaiting ? { hint: "Wait for the human to approve this revision in the run UI (test_run_wait_for_resume / test_run_status); browser mutations are blocked until then." } : {}),
          };
        }
        case "case_start": {
          const ev = caseCall(() => runs.startCase(a.run, need(a.caseId, "caseId"), a.title, a.retestOf, { ...common, ...(a.summary ? { summary: a.summary } : {}) }));
          return { status: "OK", seq: ev.seq };
        }
        case "case_result": {
          const ev = caseCall(() => runs.setCaseResult(a.run, need(a.caseId, "caseId"), need(a.result, "result"), a.summary, common));
          return { status: "OK", seq: ev.seq };
        }
        case "acknowledge": {
          const ids = need(a.instructionIds, "instructionIds");
          const res = runs.acknowledge(a.run, ids, need(a.summary, "summary"));
          if (res.unknown.length) throw new ToolError(`unknown instruction IDs: ${res.unknown.join(", ")}`, "ERROR", "INVALID_ARGS");
          if (res.undelivered.length) throw new ToolError(`instructions not read yet: ${res.undelivered.join(", ")}`, "ERROR", "NOT_DELIVERED", "Read them with test_run_read(what='instructions') first.");
          const remaining = runs.store.get(a.run).instructions.filter((i) => i.state !== "acknowledged").map((i) => i.id);
          return { status: "OK", acknowledged: res.acknowledged, ...(remaining.length ? { pending: remaining } : {}) };
        }
        case "reconcile": {
          const ev = runs.reconcile(a.run, need(a.summary, "summary"), a.operationIds);
          const st = runs.store.get(a.run);
          return { status: "OK", seq: ev.seq, reconcileRequired: st.reconcileRequired, ...(st.uncertain.length ? { uncertain: st.uncertain.map((u) => u.operationId) } : {}) };
        }
        case "checkpoint": {
          const caseId = a.caseId ?? runs.store.get(a.run).currentCaseId;
          const instruction = need(a.summary, "summary");
          const expectedState = need(a.expected, "expected");
          const ev = runs.event(a.run, {
            type: "checkpoint",
            actor: "agent",
            summary: instruction,
            ...(caseId ? { caseId } : {}),
            ...common,
            data: { checkpoint: { instruction: redact(instruction), expectedState: redact(expectedState), ...(a.sessionId ? { sessionId: a.sessionId } : {}) } },
          });
          return {
            status: "OK",
            seq: ev.seq,
            next: "Tell the human what to do. Then wait for the expected state with browser_wait_for; repeat on TIMEOUT. If the human pauses the run, call test_run_wait_for_resume.",
          };
        }
        default: {
          const type = a.type === "step" ? "action" : a.type;
          const caseId = a.caseId ?? runs.store.get(a.run).currentCaseId;
          const ev = runs.event(a.run, { type, actor: "agent", summary: need(a.summary, "summary"), ...(caseId ? { caseId } : {}), ...(a.type === "defect" ? { status: "DEFECT" } : a.type === "cleanup" ? { status: a.cleanupStatus ?? "done" } : {}), ...common });
          return { status: "OK", seq: ev.seq };
        }
      }
    },
  );

  defineTool(
    server,
    "test_run_read",
    "Scoped, paginated read of persisted run state: plan, cases, instructions, captured variables, events (afterSeq/limit, optional types/caseId), or a run-relative text file (offset/limit chars).",
    {
      run: RunIdSchema,
      what: z.enum(["plan", "cases", "instructions", "events", "file", "variables"]),
      afterSeq: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(MAX_PAGE).optional(),
      types: z
        .array(z.enum(EVENT_TYPES))
        .max(EVENT_TYPES.length)
        .optional()
        .meta({ listAs: { type: "array", items: { type: "string" }, description: "Event types, e.g. action, assertion, defect, case.result, instruction.queued" } }),
      caseId: CaseIdSchema.optional(),
      path: z.string().max(300).optional().describe("Run-relative text file, e.g. logs/console.txt or report.md."),
      offset: z.number().int().min(0).optional(),
      full: z.boolean().optional().describe("events: include timestamps, operation IDs, durations and data."),
    },
    async (a): Promise<ToolResult> => {
      const rec = requireRun(deps, a.run);
      const offset = a.offset ?? 0;
      const chars = Math.min(a.limit ? a.limit * 100 : MAX_TEXT, MAX_TEXT);
      const textPage = (text: string) => ({
        text: text.slice(offset, offset + chars),
        total: text.length,
        ...(offset + chars < text.length ? { nextOffset: offset + chars } : {}),
      });
      switch (a.what) {
        case "plan":
          return { status: "OK", revision: rec.plan.revision, state: rec.plan.state, ...textPage(runs.store.readPlan(a.run)) };
        case "cases": {
          const limit = a.limit ?? 100;
          return {
            status: "OK",
            cases: rec.cases.slice(offset, offset + limit).map((c) => ({ id: c.id, title: c.title, result: c.result, ...(c.note ? { note: truncate(c.note, 200) } : {}) })),
            total: rec.cases.length,
            ...(offset + limit < rec.cases.length ? { nextOffset: offset + limit } : {}),
          };
        }
        case "instructions":
          runs.deliverPending(a.run);
          return { status: "OK", instructions: runs.store.get(a.run).instructions.map((i) => ({ id: i.id, state: i.state, text: i.text, author: i.author, at: i.createdAt })) };
        case "variables":
          return { status: "OK", variables: runs.variables(a.run), ...(deps.app.vault.sealedNames(a.run).length ? { sealed: deps.app.vault.sealedNames(a.run) } : {}) };
        case "events": {
          const limit = a.limit ?? 50;
          const evs = runs.store.events(a.run, { afterSeq: a.afterSeq ?? 0, limit: limit + 1, ...(a.types ? { types: a.types } : {}), ...(a.caseId ? { caseId: a.caseId } : {}) });
          const page = evs.slice(0, limit);
          return {
            status: "OK",
            events: page.map(({ runId: _r, ...e }) => (a.full ? e : compactEvent(e))),
            ...(evs.length > limit ? { nextAfterSeq: page.at(-1)!.seq } : {}),
            lastSeq: runs.store.get(a.run).lastSeq,
          };
        }
        case "file": {
          const rel = a.path;
          if (!rel) throw new ToolError("'path' is required for what=file", "ERROR", "INVALID_ARGS");
          if (!TEXT_EXT.has(path.extname(rel).toLowerCase())) throw new ToolError("only text files can be read; screenshots are referenced by path", "ERROR", "INVALID_ARGS");
          let file: string;
          try {
            file = confinePath(runs.store.runDir(a.run), rel, { mustExist: true });
          } catch (e) {
            throw new ToolError((e as Error).message, "ERROR", "INVALID_PATH");
          }
          return { status: "OK", path: rel, ...textPage(fs.readFileSync(file, "utf8")) };
        }
      }
    },
  );

  defineTool(
    server,
    "test_run_wait_for_resume",
    "Bounded wait while the run is paused or its plan awaits approval. Returns when the human resumes, steps, stops, approves or adds an instruction; TIMEOUT if still waiting.",
    { run: RunIdSchema, timeoutMs: z.number().int().min(1000).max(120_000).optional() },
    async (a, extra): Promise<ToolResult> => {
      requireAttached(deps, a.run);
      const gate = runs.gate(a.run);
      const pendingCount = () => runs.store.get(a.run).instructions.filter((i) => i.state === "queued").length;
      const startPending = pendingCount();
      const paused = () => {
        const s = gate.snapshot();
        const r = runs.store.get(a.run);
        const awaitingPlan = r.mode === "interactive" && r.plan.revision > 0 && (r.plan.state !== "approved" || r.plan.approvedRevision !== r.plan.revision);
        return s.control === "PAUSED" || s.control === "PAUSE_REQUESTED" || s.control === "REPLAN_REQUIRED" || (s.control === "RUNNING" && s.stepMode && s.stepPermits === 0) || awaitingPlan;
      };
      let stopInstr = () => {};
      const instr = new Promise<void>((resolve) => {
        stopInstr = runs.store.onRun((r) => {
          if (r.id === a.run && (pendingCount() > startPending || !paused())) resolve();
        });
      });
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      extra.signal.addEventListener("abort", onAbort);
      try {
        const max = app.config.timeouts.waitForResumeMaxMs;
        await Promise.race([gate.waitFor(() => !paused(), Math.min(a.timeoutMs ?? max, max), ac.signal), instr]);
      } finally {
        ac.abort();
        stopInstr();
        extra.signal.removeEventListener("abort", onAbort);
      }
      const delivered = runs.deliverPending(a.run);
      const st = runs.status(a.run);
      const ackHint = "Human instruction(s) delivered in pendingInstructions; acknowledge them with test_run_event(type='acknowledge') before mutating.";
      if (paused())
        return { status: "TIMEOUT", ...st, hint: delivered.length ? ackHint : "Still paused. Wait again or report that the run is paused; do not retry blocked actions." };
      return { status: "OK", ...st, ...(delivered.length ? { hint: ackHint } : {}) };
    },
  );

  defineTool(
    server,
    "test_run_report",
    "Write report.md (optionally report.json) of a finished run from its saved timeline; nothing re-runs. Returns path and counts; do not print the report unless asked.",
    {
      run: RunIdSchema,
      json: z.boolean().optional().describe("Also write machine-readable report.json."),
      followUps: z
        .array(z.object({ rules: z.array(RuleIdSchema).max(20).optional(), test: z.string().min(1).max(500), reason: z.string().min(1).max(500) }).strict())
        .max(20)
        .optional()
        .describe("Recommended Follow-up Tests (not run); replaces the stored list"),
    },
    async (a): Promise<ToolResult> => {
      requireRun(deps, a.run);
      const r = runs.generateReport(a.run, { json: a.json, ...(a.followUps ? { followUps: a.followUps.map((f) => ({ rules: f.rules ?? [], test: f.test, reason: f.reason })) } : {}) });
      const dir = runs.store.runDir(a.run);
      return {
        status: "OK",
        path: path.join(dir, r.path),
        ...(r.jsonPath ? { jsonPath: path.join(dir, r.jsonPath) } : {}),
        relativePath: r.path,
        throughSeq: r.throughSeq,
        counts: r.data.counts,
        defects: r.data.defects.length,
        ...(r.data.limitations.length ? { limitations: r.data.limitations } : {}),
      };
    },
  );

  defineTool(
    server,
    "test_run_finish",
    "Finish the run (completed, or stopped if the human stopped it). Remaining cases stay NOT_RUN. Terminal runs cannot be reopened. Then offer a report.",
    { run: RunIdSchema, outcome: z.string().max(2000).optional().describe("Short overall outcome.") },
    async (a) => {
      requireAttached(deps, a.run);
      await deps.app.saveRecordings(a.run);
      const rec = runs.finish(a.run, a.outcome);
      return { status: "OK", run: rec.id, lifecycle: rec.lifecycle, counts: countResults(rec.cases), hint: "Offer the human a Markdown report; generate it with test_run_report only if they want it (or asked before)." };
    },
  );
}
