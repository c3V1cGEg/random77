import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { compactSnapshot, describeTarget, extractRefInfo, extractRefs, TargetSchema } from "../../browser/index.js";
import { safeUrlForLog } from "../../security/index.js";
import { ToolError, defineTool, execute, type ToolDeps } from "./runtime.js";
import { pageArg, runArg, sessionArg } from "./common.js";
import { resolvePage, resolveTarget } from "./pageOps.js";

interface CachedSnapshot {
  id: string;
  text: string;
  generation: number;
}

/** Cuts at a line boundary at or before `max` characters. */
export function sliceLines(text: string, offset: number, max: number): { chunk: string; next?: number } {
  if (text.length - offset <= max) return { chunk: text.slice(offset) };
  let end = text.lastIndexOf("\n", offset + max);
  if (end <= offset) end = offset + max;
  return { chunk: text.slice(offset, end), next: end + (text[end] === "\n" ? 1 : 0) };
}

export function registerObserveTools(server: McpServer, deps: ToolDeps): void {
  const { app } = deps;
  const cache = new Map<string, CachedSnapshot>();
  let counter = 0;

  defineTool(
    server,
    "browser_snapshot",
    "Bounded accessibility (ARIA) snapshot of a page or one component. Element refs [ref=s1e5] (given for interactive, landmark and other non-cell elements; target table cells and text by role+name or text) belong to this session/page and stay valid until it navigates or changes; refresh after DOM changes or STALE_REF. Long output is truncated with a `cursor` for continuation.",
    {
      run: runArg,
      sessionId: z.string().describe("Explicit browser session ID."),
      pageId: pageArg,
      target: TargetSchema.optional().describe("Scope the snapshot to one component (e.g. {role:'form'} or {testId:'grid'})."),
      depth: z.number().int().min(1).max(50).optional(),
      refs: z.boolean().optional().describe("Include element refs (default true)."),
      maxChars: z.number().int().min(500).max(50_000).optional(),
      cursor: z.string().max(40).optional().describe("Continuation cursor from a truncated snapshot."),
    },
    async (a) =>
      execute(deps, {
        tool: "browser_snapshot",
        kind: "observation",
        ...(a.run ? { runId: a.run } : {}),
        sessionId: a.sessionId,
        pageId: a.pageId ?? "p1",
        timeoutMs: app.config.timeouts.actionMs + 5_000,
        run: async () => {
          const tracked = resolvePage(app, a.sessionId, a.pageId);
          const key = `${a.sessionId}/${tracked.pageId}`;
          const max = Math.min(a.maxChars ?? app.config.snapshot.maxChars, 50_000);
          const generation = app.refs.generation(a.sessionId, tracked.pageId);
          let snap: CachedSnapshot;
          let offset = 0;
          if (a.cursor) {
            const [id, off] = a.cursor.split(":");
            const cached = cache.get(key);
            if (!cached || cached.id !== id || cached.generation !== generation)
              throw new ToolError("snapshot cursor is stale (page changed or another snapshot was taken)", "ERROR", "STALE_CURSOR", "Take a new browser_snapshot, ideally scoped with target.");
            snap = cached;
            offset = Number(off) || 0;
          } else {
            const withRefs = a.refs ?? true;
            const opts = { mode: withRefs ? ("ai" as const) : ("default" as const), timeout: app.config.timeouts.actionMs, ...(a.depth ? { depth: a.depth } : {}) };
            const raw = a.target ? await (await resolveTarget(app, a.sessionId, tracked, a.target)).ariaSnapshot(opts) : await tracked.page.ariaSnapshot(opts);
            const text = withRefs ? app.refs.tagSnapshot(a.sessionId, tracked.pageId, compactSnapshot(raw)) : compactSnapshot(raw);
            if (withRefs) {
              // A full-page AI snapshot renumbers refs; scoped snapshots add to the current set.
              if (!a.target) app.refs.invalidate(a.sessionId, tracked.pageId);
              app.refs.record(a.sessionId, tracked.pageId, extractRefs(text), extractRefInfo(text));
            }
            snap = { id: `s${++counter}`, text, generation: app.refs.generation(a.sessionId, tracked.pageId) };
            cache.set(key, snap);
          }
          const { chunk, next } = sliceLines(snap.text, offset, max);
          const title = offset === 0 ? await tracked.page.title().catch(() => "") : "";
          return { chunk, next, total: snap.text.length, id: snap.id, url: tracked.page.url(), title, offset };
        },
        ok: (v) => ({
          ...(v.offset === 0 ? { url: safeUrlForLog(v.url), ...(v.title ? { title: v.title.slice(0, 120) } : {}) } : {}),
          snapshot: v.chunk,
          ...(v.next !== undefined ? { truncated: true, cursor: `${v.id}:${v.next}`, remainingChars: v.total - v.next, hint: "Prefer a scoped snapshot (target) over continuing." } : {}),
        }),
        summary: (_v, st) => `snapshot ${a.sessionId}/${a.pageId ?? "p1"}${a.target ? ` scope ${describeTarget(a.target)}` : ""}: ${st}`,
      }),
  );
}
