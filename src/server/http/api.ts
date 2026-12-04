import express, { type Request, type Response, type Router } from "express";
import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import {
  ControlRequestSchema,
  InstructionRequestSchema,
  InterventionRequestSchema,
  NoteRequestSchema,
  PlanDecisionSchema,
  type RunDetail,
  type RunSummary,
  type SseMessage,
  type SuiteSummary,
} from "../../shared/api.js";
import type { RunRecord } from "../../shared/run.js";
import { countResults } from "../../shared/run.js";
import { GateError } from "../execution/gate.js";
import type { RunManager } from "../runs/manager.js";
import { AttachError } from "../runs/manager.js";
import { confinePath, PolicyError } from "../security/index.js";

export interface ApiDeps {
  runs: RunManager;
  /** True while a browser operation of this run is executing. */
  executing(runId: string): boolean;
  /** Pending JavaScript dialog payload for the run's sessions, if any. */
  pendingDialog(runId: string): unknown;
  /** Invalidates element refs of sessions a human changed manually. */
  invalidateSessions(sessionIds: string[]): void;
  heartbeatMs?: number;
}

/** Artifact types served from a run folder. Anything else (HTML, SVG, scripts) is never served. */
const SERVED_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".json": "text/plain; charset=utf-8",
  ".jsonl": "text/plain; charset=utf-8",
};

const EVENT_PAGE = 500;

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
  });

  const runOf = (req: Request): RunRecord => {
    const id = String(req.params.id ?? "");
    if (!runs.store.has(id)) throw new HttpError(404, `run ${id} not found`);
    return runs.store.get(id);
  };

  /** Wraps a handler: maps domain errors to HTTP status codes; never leaks stack traces. */
  const h =
    (fn: (req: Request, res: Response) => unknown) =>
    (req: Request, res: Response): void => {
      try {
        const out = fn(req, res);
        if (out !== undefined && !res.headersSent) res.json(out);
      } catch (e) {
        const status =
          e instanceof HttpError ? e.status : e instanceof GateError || e instanceof AttachError ? 409 : e instanceof PolicyError ? 403 : e instanceof RangeError ? 400 : 500;
        if (status === 500) console.error(e);
        if (!res.headersSent) res.status(status).json({ error: status === 500 ? "internal error" : (e as Error).message });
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
      return { suite: { id: s.id, name: s.name }, runs: runs.store.listRuns({ suiteId: id }).map(summary) };
    }),
  );

  router.get(
    "/runs",
    h((req) => {
      const unfinished = req.query.filter === "unfinished";
      return { runs: runs.store.listRuns().filter((r) => !unfinished || r.lifecycle === "active" || r.lifecycle === "interrupted").map(summary) };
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
      const ev = runs.intervene(r.id, i.description, i.sessionId);
      deps.invalidateSessions((ev.data?.sessions as string[] | undefined) ?? []);
      return { event: ev };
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
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; sandbox",
        "Content-Disposition": `inline; filename="${path.basename(file).replace(/[^\w.-]/g, "_")}"`,
      });
      res.send(fs.readFileSync(file));
      return undefined;
    }),
  );

  router.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not found" });
  });
  return router;
}
