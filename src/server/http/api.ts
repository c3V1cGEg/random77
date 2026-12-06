import express, { type Request, type Response, type Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { z as zod, type z } from "zod";
import {
  ControlRequestSchema,
  InstructionRequestSchema,
  ExtractionRequestSchema,
  InterventionRequestSchema,
  ReconcileRequestSchema,
  NoteRequestSchema,
  PlanDecisionSchema,
  type KnowledgeSearchResult,
  type KnowledgeView,
  type SelectedRuns,
  type RunDetail,
  type RunSummary,
  type SseMessage,
  type SuiteSummary,
} from "../../shared/api.js";
import type { RunRecord } from "../../shared/run.js";
import { countResults } from "../../shared/run.js";
import { GateError } from "../execution/gate.js";
import type { RunManager } from "../runs/manager.js";
import type { KnowledgeService } from "../knowledge/service.js";
import { STATE_NOTES } from "../knowledge/service.js";
import { branchReview } from "../knowledge/readiness.js";
import { listSelected } from "../knowledge/evidence.js";
import { AttachError } from "../runs/manager.js";
import { renderMarkdown } from "../reporting/report.js";
import { confinePath, PolicyError } from "../security/index.js";
import { draftFromRun } from "../replay/drafts.js";
import type { PreflightInput } from "../replay/preflight.js";
import { PreflightRequestSchema, type PreflightResult } from "../../shared/preflight.js";
import { RepairError, type RepairErrorCode, type ReplayRepairs } from "../replay/repairs.js";
import { ScenarioRepoError, type ScenarioRepoErrorCode, type ScenarioRepository, type ScenarioRevision } from "../replay/repository.js";
import { ReplayError, type ReplayErrorCode, type ReplayHandle, type ReplayStartInput } from "../replay/engine.js";
import { CheckpointError, type CheckpointConfirmation } from "../replay/checkpoint.js";
import { CompareError, compareStored } from "../replay/comparator.js";
import { AuthError, type AuthService } from "../api/auth/service.js";
import { AuthStoreError, type AuthDefinition } from "../api/auth/store.js";
import { VaultError } from "../api/auth/vault.js";
import type { CheckTarget } from "../api/auth/check.js";

/** Auth definitions and values for the Authenticate panel (plan 004 §6.3, §8.3). */
export interface AuthRouteDeps {
  service: AuthService;
  /** The check operation of an auth. */
  checkTarget(def: AuthDefinition): CheckTarget | undefined;
  /** Sends the check request through the API client (policy applies). */
  send(url: string, headers: Record<string, string>, operation: string): Promise<{ status: number; body: string }>;
}

export interface ApiDeps {
  runs: RunManager;
  /** Absent in tests without API testing. */
  auths?: AuthRouteDeps;
  /** Approved knowledge and the clone's branch (plan 003 §12); absent in tests without it. */
  knowledge?: KnowledgeService;
  scenarios: ScenarioRepository;
  /** True while a browser operation of this run is executing. */
  executing(runId: string): boolean;
  /** The replay preflight of a scenario revision. */
  preflight(input: PreflightInput): PreflightResult;
  /** Replay execution: start, resume after reconciliation, checkpoint confirmation. */
  replays: {
    start(input: ReplayStartInput): Promise<ReplayHandle>;
    resume(runId: string): Promise<ReplayHandle>;
    confirmCheckpoint(runId: string, c: CheckpointConfirmation, stepId?: string): { stepId: string };
    isRunning(runId: string): boolean;
  };
  /** Adaptive replay: repairs Claude Code proposed for a replay's failed targets, decided by a human. */
  repairs: ReplayRepairs;
  /** Pending JavaScript dialog payload for the run's sessions, if any. */
  pendingDialog(runId: string): unknown;
  heartbeatMs?: number;
}

/** Artifact types served from a run folder. Anything else (HTML, SVG, scripts) is never served. */
const SERVED_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".webm": "video/webm",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".json": "text/plain; charset=utf-8",
  ".jsonl": "text/plain; charset=utf-8",
};

const EVENT_PAGE = 500;

const SCENARIO_STATUS: Record<ScenarioRepoErrorCode, number> = {
  SCENARIO_NOT_FOUND: 404,
  REVISION_NOT_FOUND: 404,
  INVALID: 400,
  INVALID_SCENARIO: 422,
  REVISION_EXISTS: 409,
  NOT_APPROVABLE: 409,
  RUN_NOT_FINISHED: 409,
};

/** A human approving or editing a scenario names themselves; the default is "human". */
const AuthorSchema = zod.string().trim().min(1).max(100).optional();
const ReviseRequestSchema = zod
  .object({
    document: zod.record(zod.string(), zod.unknown()),
    note: zod.string().trim().min(1).max(1000),
    resolve: zod.array(zod.number().int().min(0)).max(500).optional(),
    author: AuthorSchema,
  })
  .strict();
const ApproveRequestSchema = zod.object({ author: AuthorSchema }).strict();
const ReplayStartRequestSchema = PreflightRequestSchema;
const CheckpointConfirmRequestSchema = zod
  .object({
    /** The checkpoint step being confirmed; refused when the replay waits at another one. */
    stepId: zod.string().min(1).max(64).optional(),
    note: zod.string().max(1000),
    variables: zod.record(zod.string().max(64), zod.string().max(500)).optional(),
    author: AuthorSchema,
  })
  .strict();

const RepairDecisionSchema = zod.object({ note: zod.string().max(1000).optional(), author: AuthorSchema }).strict();
const RepairRejectSchema = zod.object({ note: zod.string().trim().min(1).max(1000), author: AuthorSchema }).strict();
const REPAIR_STATUS: Record<RepairErrorCode, number> = {
  NOT_REPLAY: 409,
  NOT_FINISHED: 409,
  STEP_NOT_FOUND: 404,
  NOT_REPAIRABLE: 409,
  INVALID_TARGET: 422,
  PENDING: 409,
  REPAIR_NOT_FOUND: 404,
  DECIDED: 409,
  STALE: 409,
};

const REPLAY_STATUS: Record<ReplayErrorCode, number> = {
  NOT_APPROVED: 409,
  MISSING_PARAMS: 422,
  REPLAY_BUSY: 409,
  SUITE_NOT_FOUND: 404,
  SCENARIO_NOT_FOUND: 404,
  INVALID_DATA: 400,
  PREFLIGHT_FAILED: 422,
  RUN_NOT_FOUND: 404,
  NOT_RESUMABLE: 409,
  RECONCILE_REQUIRED: 409,
  SCENARIO_CHANGED: 409,
};

const AuthRefSchema = zod.object({ origin: zod.string().min(1).max(500), name: zod.string().min(1).max(64) }).strict();
/** The value is checked by the service; zod messages here never quote it. */
const PasteRequestSchema = AuthRefSchema.extend({
  value: zod.string().min(1).max(16_384),
  kind: zod.enum(["bearer", "apiKey", "basic", "cookie"]).optional(),
  user: zod.string().min(1).max(200).optional(),
  expiresIn: zod.number().int().positive().max(31 * 24 * 3600).optional(),
}).strict();

const AUTH_STATUS: Record<AuthError["code"], number> = {
  UNKNOWN_AUTH: 404,
  AUTH_REQUIRED: 409,
  TOKEN_URL_NOT_ALLOWED: 403,
  TOKEN_REQUEST_FAILED: 502,
  ENV_MISSING: 409,
  PASTE_NOT_ALLOWED: 409,
  BAD_VALUE: 400,
  NO_CHECK_OPERATION: 409,
  CHECK_FAILED: 502,
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

/** A `limit` query parameter: an integer from 1 to 1000, or `fallback`. */
const pageLimit = (q: unknown, fallback: number) => {
  const n = Math.trunc(Number(q));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 1000) : fallback;
};

/** Local UI API (§8): run list/detail, live timeline over SSE, human controls, run-scoped artifacts. */
export function createApiRouter(deps: ApiDeps): Router {
  const { runs } = deps;
  const router = express.Router();

  const summary = (r: RunRecord): RunSummary => ({
    id: r.id,
    suiteId: r.suiteId,
    name: r.name,
    lifecycle: r.lifecycle,
    control: r.control,
    plan: r.plan.state,
    startedAt: r.startedAt,
    ...(r.endedAt ? { endedAt: r.endedAt } : {}),
    counts: countResults(r.cases),
    executing: deps.executing(r.id),
    attached: runs.attachedClient(r.id) !== undefined,
    resumable: r.lifecycle === "active" || r.lifecycle === "interrupted",
    ...(r.replay ? { replay: { scenarioId: r.replay.scenarioId, revision: r.replay.scenarioRevision, ...(r.replay.replayOf ? { replayOf: r.replay.replayOf } : {}) } } : {}),
  });

  const runOf = (req: Request): RunRecord => {
    const id = String(req.params.id ?? "");
    if (!runs.store.has(id)) throw new HttpError(404, `run ${id} not found`);
    return runs.store.get(id);
  };

  const repairId = (req: Request): number => {
    const n = Number(req.params.rid);
    if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, "repair not found");
    return n;
  };

  /** Maps domain errors to HTTP status codes; never leaks stack traces. */
  const fail = (res: Response, e: unknown): void => {
    const status =
      e instanceof HttpError
        ? e.status
        : e instanceof ScenarioRepoError
          ? SCENARIO_STATUS[e.code]
          : e instanceof ReplayError
            ? REPLAY_STATUS[e.code]
            : e instanceof RepairError
              ? REPAIR_STATUS[e.code]
            : e instanceof CheckpointError
              ? e.code === "NO_CHECKPOINT"
                ? 409
                : 400
              : e instanceof CompareError
                ? e.code === "RUN_NOT_FOUND"
                  ? 404
                  : 409
              : e instanceof AuthError
                ? AUTH_STATUS[e.code]
              : e instanceof AuthStoreError
                ? e.code === "UNKNOWN_AUTH" ? 404 : 400
              : e instanceof VaultError
                ? 400
              : e instanceof GateError || e instanceof AttachError
                ? 409
                : e instanceof PolicyError
                  ? 403
                  : e instanceof RangeError
                    ? 400
                    : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent)
      res.status(status).json({
        error: status === 500 ? "internal error" : (e as Error).message,
        ...(e instanceof ScenarioRepoError ? { code: e.code, ...(e.issues.length ? { issues: e.issues.slice(0, 50) } : {}) } : {}),
        ...(e instanceof AuthError || e instanceof AuthStoreError ? { code: e.code, ...(e instanceof AuthError && e.hint ? { hint: e.hint } : {}) } : {}),
        ...(e instanceof ReplayError || e instanceof CheckpointError || e instanceof CompareError || e instanceof RepairError ? { code: e.code } : {}),
        ...(e instanceof ReplayError && e.preflight ? { preflight: e.preflight } : {}),
      });
  };
  /** Wraps a handler (sync or async). */
  const h =
    (fn: (req: Request, res: Response) => unknown) =>
    (req: Request, res: Response): void => {
      const send = (out: unknown) => {
        if (out !== undefined && !res.headersSent) res.json(out);
      };
      try {
        const out = fn(req, res);
        if (out instanceof Promise) out.then(send, (e: unknown) => fail(res, e));
        else send(out);
      } catch (e) {
        fail(res, e);
      }
    };

  router.get(
    "/suites",
    h(() => {
      const out: SuiteSummary[] = runs.store.listSuites().map((s) => {
        const list = runs.store.listRuns({ suiteId: s.id });
        const latest = list[0];
        return {
          id: s.id,
          name: s.name,
          latestStatus: latest ? (latest.lifecycle === "completed" || latest.lifecycle === "stopped" ? latest.lifecycle : latest.control === "RUNNING" ? latest.lifecycle : `${latest.lifecycle} (${latest.control})`) : "no runs",
          lastRunAt: latest?.startedAt ?? "",
          runCount: list.length,
          ...(latest ? { latestRunId: latest.id, latestCounts: countResults(latest.cases) } : {}),
        };
      });
      return { suites: out.sort((a, b) => b.lastRunAt.localeCompare(a.lastRunAt)) };
    }),
  );

  router.get(
    "/suites/:id",
    h((req) => {
      const id = String(req.params.id);
      if (!runs.store.listSuites().some((s) => s.id === id)) throw new HttpError(404, `suite ${id} not found`);
      const s = runs.store.getSuite(id);
      const list = runs.store.listRuns({ suiteId: id });
      const limit = pageLimit(req.query.limit, 50);
      return { suite: { id: s.id, name: s.name }, runs: list.slice(0, limit).map(summary), total: list.length };
    }),
  );

  /** Why a run cannot be deleted now, or undefined. */
  const deleteBlock = (r: RunRecord): string | undefined =>
    deps.executing(r.id) || deps.replays.isRunning(r.id) ? `run ${r.id} is executing; stop it first` : runs.attachedClient(r.id) !== undefined ? `run ${r.id} is attached to an agent session; stop it first` : undefined;

  router.delete(
    "/suites/:id",
    h((req) => {
      const id = String(req.params.id);
      if (!runs.store.listSuites().some((s) => s.id === id)) throw new HttpError(404, `suite ${id} not found`);
      const list = runs.store.listRuns({ suiteId: id });
      for (const r of list) {
        const why = deleteBlock(r);
        if (why) throw new HttpError(409, why);
      }
      for (const r of list) runs.deleteRun(r.id);
      return { deleted: list.map((r) => r.id) };
    }),
  );

  router.get(
    "/runs",
    h((req) => {
      const unfinished = req.query.filter === "unfinished";
      const list = runs.store.listRuns().filter((r) => !unfinished || r.lifecycle === "active" || r.lifecycle === "interrupted");
      const limit = pageLimit(req.query.limit, 100);
      const offset = Math.max(0, Math.trunc(Number(req.query.offset)) || 0);
      return { runs: list.slice(offset, offset + limit).map(summary), total: list.length, ...(offset + limit < list.length ? { nextOffset: offset + limit } : {}) };
    }),
  );

  router.get(
    "/runs/:id",
    h((req) => {
      const r = runOf(req);
      const dialog = deps.pendingDialog(r.id);
      const out: RunDetail = {
        run: r,
        plan: runs.store.readPlan(r.id),
        executing: deps.executing(r.id),
        attached: runs.attachedClient(r.id) !== undefined,
        ...(dialog ? { pendingDialog: dialog } : {}),
      };
      return out;
    }),
  );

  router.get(
    "/runs/:id/events",
    h((req) => {
      const r = runOf(req);
      const after = Math.max(0, Number(req.query.afterSeq ?? 0) || 0);
      const limit = Math.min(EVENT_PAGE, Math.max(1, Number(req.query.limit ?? EVENT_PAGE) || EVENT_PAGE));
      const evs = runs.store.events(r.id, { afterSeq: after, limit: limit + 1 });
      const page = evs.slice(0, limit);
      return { events: page, lastSeq: r.lastSeq, ...(evs.length > limit ? { nextAfterSeq: page[page.length - 1]!.seq } : {}) };
    }),
  );

  /**
   * Live timeline (SSE). Each event carries `id: <seq>`, so the browser's automatic reconnect sends
   * Last-Event-ID and receives exactly the events it missed, in order, before live ones.
   */
  router.get(
    "/runs/:id/stream",
    h((req, res) => {
      const r = runOf(req);
      const header = req.headers["last-event-id"];
      let lastSent = Math.max(0, Number(typeof header === "string" && header ? header : (req.query.afterSeq ?? 0)) || 0);
      res.status(200).set({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders();
      let lastSummary = "";
      const send = (msg: SseMessage, id?: number) => {
        res.write(`${id !== undefined ? `id: ${id}\n` : ""}data: ${JSON.stringify(msg)}\n\n`);
      };
      res.write("retry: 2000\n\n");
      lastSummary = JSON.stringify(summary(r));
      send({ kind: "run", run: summary(r) });
      // Replay synchronously; no store event can interleave before the live subscription below.
      for (;;) {
        const page = runs.store.events(r.id, { afterSeq: lastSent, limit: EVENT_PAGE });
        for (const ev of page) {
          send({ kind: "event", event: ev }, ev.seq);
          lastSent = ev.seq;
        }
        if (page.length < EVENT_PAGE) break;
      }
      const offEvent = runs.store.onEvent((ev) => {
        if (ev.runId !== r.id || ev.seq <= lastSent) return;
        lastSent = ev.seq;
        send({ kind: "event", event: ev }, ev.seq);
      });
      const sendSummary = () => {
        const sum = summary(runs.store.get(r.id));
        const key = JSON.stringify(sum);
        if (key === lastSummary) return;
        lastSummary = key;
        send({ kind: "run", run: sum });
      };
      const offRun = runs.store.onRun((rec) => {
        if (rec.id === r.id) sendSummary();
      });
      // Operation start/settle (executing indicator) does not change run.json; follow the gate as well.
      const offGate = runs.gate(r.id).onChange(() => queueMicrotask(sendSummary));
      const ping = setInterval(() => res.write(": ping\n\n"), deps.heartbeatMs ?? 15_000);
      req.on("close", () => {
        clearInterval(ping);
        offEvent();
        offRun();
        offGate();
      });
      return undefined;
    }),
  );

  router.delete(
    "/runs/:id",
    h((req) => {
      const r = runOf(req);
      const why = deleteBlock(r);
      if (why) throw new HttpError(409, why);
      runs.deleteRun(r.id);
      return { deleted: [r.id] };
    }),
  );

  router.post(
    "/runs/:id/control",
    h((req) => {
      const r = runOf(req);
      const { action } = parse(ControlRequestSchema, req.body);
      return { run: summary(runs.control(r.id, action)) };
    }),
  );

  router.post(
    "/runs/:id/plan",
    h((req) => {
      const r = runOf(req);
      const d = parse(PlanDecisionSchema, req.body);
      return { run: summary(runs.decidePlan(r.id, d.decision, d.revision, d.comment)) };
    }),
  );

  router.post(
    "/runs/:id/notes",
    h((req) => {
      const r = runOf(req);
      const n = parse(NoteRequestSchema, req.body);
      return { event: runs.addNote(r.id, n.text, n.author ?? "human", n.refSeq) };
    }),
  );

  router.post(
    "/runs/:id/instructions",
    h((req) => {
      const r = runOf(req);
      const i = parse(InstructionRequestSchema, req.body);
      return { instruction: runs.addInstruction(r.id, i.text, i.author ?? "human") };
    }),
  );

  router.post(
    "/runs/:id/intervention",
    h((req) => {
      const r = runOf(req);
      const i = parse(InterventionRequestSchema, req.body);
      if (i.sessionId && !r.sessions.some((s) => s.sessionId === i.sessionId)) throw new HttpError(400, `session ${i.sessionId} is not part of this run`);
      return { event: runs.intervene(r.id, i.description, i.sessionId) };
    }),
  );

  // --- Knowledge (plan 003 §12): read-only view; changes stay with the agent and the user ------

  const selectedPage = (cursor: number): SelectedRuns => {
    const p = listSelected(runs.store, cursor, 50);
    return {
      total: p.total,
      runs: p.runs.map((r) => ({ id: r.id, suite: r.suite, name: r.name, selectedAt: r.selectedAt, ...(r.outcome ? { outcome: r.outcome } : {}), counts: r.counts })),
      ...(p.next !== undefined ? { next: p.next } : {}),
    };
  };

  router.get(
    "/knowledge",
    h(async () => {
      const view: KnowledgeView = { state: "unavailable", selected: selectedPage(0) };
      const k = deps.knowledge;
      if (!k) return view;
      const s = await k.load({ fetch: true, fresh: true });
      const st = s.status;
      const review = await branchReview(s).catch(() => undefined);
      return {
        ...view,
        state: st.state,
        ...(st.reason ? { reason: st.reason } : {}),
        ...(STATE_NOTES[st.state] ? { note: STATE_NOTES[st.state] } : {}),
        ...(st.repoPath ?? k.config.repoPath ? { repoPath: st.repoPath ?? k.config.repoPath } : {}),
        ...(st.location ? { remote: st.location.remote, approvedRef: st.location.approvedRef } : {}),
        ...(st.revision ? { revision: st.revision.slice(0, 12) } : {}),
        ...(st.ruleFiles !== undefined ? { rules: st.ruleFiles } : {}),
        ...(k.application ? { application: k.application } : {}),
        ...(s.validation && !s.validation.ok ? { errors: s.validation.errors.slice(0, 10).map((e) => `${e.file ?? ""}${e.line ? `:${e.line}` : ""} ${e.code}: ${e.message}`) } : {}),
        ...(review
          ? {
              branch: {
                ...(st.branch ? { name: st.branch } : {}),
                writable: review.writable,
                ...(review.writeRefused ? { writeRefused: review.writeRefused } : {}),
                uncommitted: review.uncommitted,
                rules: review.rules,
                affected: review.affected,
                validation: review.validation,
                ...(review.upstream ? { upstream: review.upstream } : {}),
                prDescription: review.prDescription,
              },
            }
          : {}),
      } satisfies KnowledgeView;
    }),
  );

  router.get(
    "/knowledge/selected",
    h((req) => {
      const cursor = Number(req.query.cursor ?? 0);
      return selectedPage(Number.isInteger(cursor) && cursor >= 0 ? cursor : 0);
    }),
  );

  router.get(
    "/knowledge/search",
    h(async (req) => {
      const k = deps.knowledge;
      const q = typeof req.query.q === "string" ? req.query.q.slice(0, 200) : "";
      if (!k) return { state: "unavailable", total: 0, rules: [] } satisfies KnowledgeSearchResult;
      const s = await k.load();
      const r = k.search(s, { ...(q ? { query: q } : {}), ...(k.application ? { application: k.application } : {}), limit: 20 });
      return { state: s.status.state, total: r.total, ...(r.allWords !== undefined ? { allWords: r.allWords } : {}), rules: r.rules } satisfies KnowledgeSearchResult;
    }),
  );

  // Selects the run as evidence for knowledge extraction; nothing else happens (plan 003 §7).
  router.post(
    "/runs/:id/knowledge-extraction",
    h((req) => {
      const r = runOf(req);
      const x = parse(ExtractionRequestSchema, req.body);
      return { extraction: runs.setExtraction(r.id, x.include, x.author ?? "human").extraction ?? null };
    }),
  );

  router.post(
    "/runs/:id/reconcile",
    h((req) => {
      const r = runOf(req);
      const i = parse(ReconcileRequestSchema, req.body);
      if (!r.reconcileRequired) throw new HttpError(409, "nothing to reconcile");
      runs.reconcile(r.id, i.summary, i.operationIds, "human");
      return { run: summary(runs.store.get(r.id)) };
    }),
  );

  // --- Scenarios (RD5): drafts from runs, revisions, and approval by a human -------------------

  const { scenarios } = deps;
  const revisionOut = (r: ScenarioRevision) => ({ scenario: r.meta, revision: r.revision, document: r.scenario });
  const revNumber = (req: Request): number => {
    const n = Number(req.params.rev);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "revision must be a positive integer");
    return n;
  };

  router.get(
    "/scenarios",
    h((req) => {
      const suiteId = typeof req.query.suiteId === "string" ? req.query.suiteId : undefined;
      return { scenarios: scenarios.list(suiteId ? { suiteId } : {}) };
    }),
  );

  router.get(
    "/scenarios/:id",
    h((req) => ({ scenario: scenarios.meta(String(req.params.id)) })),
  );

  router.get(
    "/scenarios/:id/revisions/:rev",
    h((req) => revisionOut(scenarios.read(String(req.params.id), revNumber(req)))),
  );

  /** The replay preflight: read-only, so the UI can show it before the human confirms. */
  router.post(
    "/scenarios/:id/preflight",
    h((req) => {
      const b = parse(PreflightRequestSchema, req.body ?? {});
      scenarios.meta(String(req.params.id));
      return { preflight: deps.preflight({ scenarioId: String(req.params.id), ...b } as PreflightInput) };
    }),
  );

  // --- Replays (RD6): start after the preflight, status, checkpoints, resume after reconciliation ---

  /** Starts a replay of a scenario revision; refused (with the preflight) unless the preflight passes. Control is the run's /control. */
  router.post(
    "/scenarios/:id/replays",
    h(async (req, res) => {
      const b = parse(ReplayStartRequestSchema, req.body ?? {});
      scenarios.meta(String(req.params.id));
      const handle = await deps.replays.start({ scenarioId: String(req.params.id), ...b } as ReplayStartInput);
      res.status(202);
      return { run: summary(runs.store.get(handle.runId)), replay: replayStatus(runs.store.get(handle.runId)) };
    }),
  );

  const replayStatus = (r: RunRecord) => {
    if (!r.replay) throw new HttpError(404, `run ${r.id} is not a replay`);
    const { vars: _vars, ...info } = r.replay;
    return {
      ...info,
      /** Names of the variables captured so far (values are in the run's events). */
      captured: Object.keys(r.replay.vars ?? {}),
      executing: deps.replays.isRunning(r.id),
      lifecycle: r.lifecycle,
      control: r.control,
      ...(r.currentCaseId ? { currentCase: r.currentCaseId } : {}),
      counts: countResults(r.cases),
      reconcileRequired: r.reconcileRequired,
      uncertain: r.uncertain,
      ...(r.outcome ? { outcome: r.outcome } : {}),
    };
  };

  router.get(
    "/runs/:id/replay",
    h((req) => ({ replay: replayStatus(runOf(req)) })),
  );

  /**
   * Case and step comparison of a replay with its source run (default: the run its scenario was
   * recorded from; `?with=` names an earlier replay of the same scenario). Read-only.
   */
  router.get(
    "/runs/:id/compare",
    h((req) => {
      const r = runOf(req);
      const other = typeof req.query.with === "string" && req.query.with ? req.query.with : undefined;
      return { comparison: compareStored(runs.store, scenarios, r.id, other) };
    }),
  );

  /**
   * The report of a run as Markdown, built from its saved events on each request (also while the run
   * is active), and the report files saved in the run folder, if any. Nothing is written.
   */
  router.get(
    "/runs/:id/report",
    h((req) => {
      const r = runOf(req);
      const data = runs.reportData(r.id);
      const events = runs.store.events(r.id);
      const saved = events.filter((e) => e.type === "report.generated").at(-1);
      const savedSeq = (saved?.data as { throughSeq?: number } | undefined)?.throughSeq ?? 0;
      const files = ["report.md", "report.json"].filter((f) => runs.store.fileSize(r.id, f) !== undefined);
      return {
        markdown: renderMarkdown(data),
        throughSeq: data.throughSeq,
        counts: data.counts,
        files,
        // Newer events (a note, for example) are not in the saved files; writing the files is itself an event and does not count.
        ...(saved ? { saved: { at: saved.ts, throughSeq: savedSeq, stale: events.some((e) => e.seq > savedSeq && e.type !== "report.generated") } } : {}),
      };
    }),
  );

  /**
   * Writes report.md and report.json of a finished run from its saved events, as `test_run_report`
   * does for an agent. A replay has no agent: this is how the human gets its report.
   */
  router.post(
    "/runs/:id/report",
    h((req) => {
      const r = runOf(req);
      if (r.lifecycle !== "completed" && r.lifecycle !== "stopped") throw new HttpError(409, `run ${r.id} is ${r.lifecycle}; a report is written once it has finished`);
      const out = runs.generateReport(r.id, { json: true });
      return { path: out.path, ...(out.jsonPath ? { jsonPath: out.jsonPath } : {}), throughSeq: out.throughSeq, counts: out.data.counts, limitations: out.data.limitations };
    }),
  );

  /** Repairs proposed for a replay's failed targets, with their state; not a replay run → 409. */
  router.get(
    "/runs/:id/repairs",
    h((req) => {
      const r = runOf(req);
      return { repairs: deps.repairs.list(r.id) };
    }),
  );

  /** The human approves a repair: it becomes a new approved revision of the scenario. */
  router.post(
    "/runs/:id/repairs/:rid/approve",
    h((req) => {
      const r = runOf(req);
      const b = parse(RepairDecisionSchema, req.body ?? {});
      const out = deps.repairs.approve(r.id, repairId(req), b.author ?? "human", b.note);
      return { repair: out.repair, revision: out.revision };
    }),
  );

  router.post(
    "/runs/:id/repairs/:rid/reject",
    h((req) => {
      const r = runOf(req);
      const b = parse(RepairRejectSchema, req.body);
      return { repair: deps.repairs.reject(r.id, repairId(req), b.author ?? "human", b.note) };
    }),
  );

  /** The human confirms the checkpoint the replay waits at, with a note and the values it provides. */
  router.post(
    "/runs/:id/checkpoint",
    h((req) => {
      const r = runOf(req);
      const b = parse(CheckpointConfirmRequestSchema, req.body);
      const out = deps.replays.confirmCheckpoint(r.id, { note: b.note, ...(b.variables ? { variables: b.variables } : {}), by: b.author ?? "human" }, b.stepId);
      return { confirmed: out.stepId, replay: replayStatus(runs.store.get(r.id)) };
    }),
  );

  /** Continues a replay a restart interrupted; refused until the human recorded a reconciliation. */
  router.post(
    "/runs/:id/replay/resume",
    h(async (req, res) => {
      const r = runOf(req);
      parse(zod.object({}).strict(), req.body ?? {});
      await deps.replays.resume(r.id);
      res.status(202);
      return { run: summary(runs.store.get(r.id)), replay: replayStatus(runs.store.get(r.id)) };
    }),
  );

  router.post(
    "/runs/:id/scenario",
    h((req, res) => {
      const r = runOf(req);
      const author = parse(ApproveRequestSchema, req.body).author ?? "human";
      const d = draftFromRun(runs.store, scenarios, r.id, author);
      res.status(201);
      return { ...revisionOut(d), legacy: d.legacy, omitted: d.omitted };
    }),
  );

  router.post(
    "/scenarios/:id/revisions",
    h((req, res) => {
      const b = parse(ReviseRequestSchema, req.body);
      const d = scenarios.addRevision(String(req.params.id), { doc: b.document, note: b.note, createdBy: b.author ?? "human", ...(b.resolve ? { resolve: b.resolve } : {}) });
      res.status(201);
      return revisionOut(d);
    }),
  );

  router.post(
    "/scenarios/:id/revisions/:rev/approve",
    h((req) => {
      const b = parse(ApproveRequestSchema, req.body);
      const id = String(req.params.id);
      scenarios.approve(id, revNumber(req), b.author ?? "human");
      return { scenario: scenarios.meta(id) };
    }),
  );

  /** Run-scoped artifacts only: confined to the run folder, allow-listed types, never rendered as HTML. */
  router.get(
    "/runs/:id/files/*file",
    h((req, res) => {
      const r = runOf(req);
      const parts = req.params.file as unknown as string[] | string;
      const rel = Array.isArray(parts) ? parts.join("/") : String(parts);
      const type = SERVED_TYPES[path.extname(rel).toLowerCase()];
      if (!type) throw new HttpError(415, "file type is not served");
      let file: string;
      try {
        file = confinePath(runs.store.runDir(r.id), rel, { mustExist: true });
      } catch (e) {
        throw new HttpError(e instanceof PolicyError && /not found/.test(e.message) ? 404 : 403, (e as Error).message);
      }
      if (!fs.statSync(file).isFile()) throw new HttpError(404, "not a file");
      res.set({
        "Content-Type": type,
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
        "Content-Disposition": `inline; filename="${path.basename(file).replace(/[^\w.-]/g, "_")}"`,
      });
      res.send(fs.readFileSync(file));
      return undefined;
    }),
  );

  /**
   * The Authenticate panel (plan 004 §6.3, §8.3). Definitions hold no values. A pasted value goes to
   * the vault and is never part of an answer, an error or the log; answers carry the state only.
   */
  const authDeps = (): AuthRouteDeps => {
    if (!deps.auths) throw new HttpError(404, "API testing is not available");
    return deps.auths;
  };
  router.get(
    "/auths",
    h((req) => {
      const a = authDeps();
      const origin = typeof req.query.origin === "string" ? req.query.origin : undefined;
      return { auths: a.service.store.list(origin).map((d) => a.service.row(d)) };
    }),
  );
  router.post(
    "/auths",
    h((req) => {
      const a = authDeps();
      const d = a.service.store.put(req.body);
      return { auth: a.service.row(d) };
    }),
  );
  router.delete(
    "/auths",
    h((req) => {
      const a = authDeps();
      const { origin, name } = parse(AuthRefSchema, req.body);
      const d = a.service.definition(origin, name);
      a.service.forget(d.origin, d.name);
      a.service.store.delete(d.origin, d.name);
      return { deleted: { origin: d.origin, name: d.name } };
    }),
  );
  router.post(
    "/auths/paste",
    h((req) => {
      const a = authDeps();
      const b = parse(PasteRequestSchema, req.body);
      a.service.paste(b.origin, b.name, { value: b.value, ...(b.kind ? { kind: b.kind } : {}), ...(b.user ? { user: b.user } : {}), ...(b.expiresIn ? { expiresIn: b.expiresIn } : {}) });
      return { auth: a.service.row(a.service.definition(b.origin, b.name)) };
    }),
  );
  router.post(
    "/auths/test",
    h(async (req) => {
      const a = authDeps();
      const { origin, name } = parse(AuthRefSchema, req.body);
      const d = a.service.definition(origin, name);
      const target = a.checkTarget(d);
      const check = await a.service.test(d.origin, d.name, target, (url, headers) => a.send(url, headers, target?.operation ?? "check"));
      return { auth: a.service.row(d), check };
    }),
  );
  router.post(
    "/auths/forget",
    h((req) => {
      const a = authDeps();
      const { origin, name } = parse(AuthRefSchema, req.body);
      const d = a.service.definition(origin, name);
      a.service.forget(d.origin, d.name);
      return { auth: a.service.row(d) };
    }),
  );

  router.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not found" });
  });
  return router;
}
