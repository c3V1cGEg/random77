import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { assertUrlAllowed, safeUrlForLog } from "../../security/index.js";
import type { SessionInfo } from "../../browser/index.js";
import { defineTool, execute, type ToolDeps } from "./runtime.js";
import { optionalRunArg, runArg, sessionArg } from "./common.js";

/** Navigable URL to reopen a session at: origin and path only, never query or fragment (they may hold tokens). */
export function entryUrlOf(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? `${u.origin}${u.pathname}` : undefined;
  } catch {
    return undefined;
  }
}

/** Compact, secret-free session view (URLs stripped of query/fragment). */
export function compactSession(s: SessionInfo): Record<string, unknown> {
  return {
    session: s.sessionId,
    profile: s.profileId,
    ...(s.role ? { role: s.role } : {}),
    state: s.status,
    ...(s.primaryPage.url ? { url: safeUrlForLog(s.primaryPage.url) } : {}),
    ...(s.primaryPage.title ? { title: s.primaryPage.title.slice(0, 120) } : {}),
    ...(s.popups ? { popups: s.popups } : {}),
    ...(s.active ? { active: true } : {}),
  };
}

export function registerSessionTools(server: McpServer, deps: ToolDeps): void {
  const { app } = deps;

  defineTool(
    server,
    "browser_open",
    "Open (or reuse) a named, isolated, persistent Chrome session using a configured profile, optionally navigating to an allowed URL. Always pass sessionId explicitly. Logins are performed manually by the human in the visible window.",
    { run: runArg, sessionId: sessionArg, profileId: z.string().min(1).max(64).describe("Configured profile ID."), url: z.string().url().optional(),
      role: z.string().min(1).max(64).optional().describe("Role label for this session, e.g. 'requester'; defaults to the profile's role."),
    },
    async ({ run, sessionId, profileId, url, role }) => {
      if (url) assertUrlAllowed(url, app.config.policy.allowedDomains);
      return execute(deps, {
        tool: "browser_open",
        kind: "mutation",
        ...(run ? { runId: run } : {}),
        sessionId,
        timeoutMs: app.config.timeouts.navigationMs + 60_000,
        run: async () => {
          const { reused, session } = await app.sessions.open(sessionId, profileId, url, role ? { role } : {});
          const info = await app.sessions.info(sessionId);
          if (run) app.runs.noteSession(run, sessionId, profileId, session.role, url ? entryUrlOf(url) : undefined);
          return { reused, info, warnings: reused ? undefined : session.warnings };
        },
        ok: (v) => ({ ...compactSession(v.info), ...(v.reused ? { reused: true } : {}), ...(v.warnings?.length ? { warning: v.warnings.join("; ") } : {}) }),
        summary: (v, st) => `open session ${sessionId} (profile ${profileId})${v?.reused ? " reused" : ""}: ${st}`,
      });
    },
  );

  defineTool(server, "browser_list", "List named browser sessions with profile, state, current page and active marker.", { run: optionalRunArg }, async ({ run }) =>
    execute(deps, {
      tool: "browser_list",
      kind: "observation",
      ...(run ? { runId: run } : {}),
      run: async () => app.sessions.list(),
      ok: (list) => ({ sessions: list.map(compactSession) }),
    }),
  );

  defineTool(
    server,
    "browser_switch",
    "Mark a session as the logical target (active in browser_list and the run timeline). Others stay open. No window focus; browser tools still need an explicit sessionId.",
    { run: runArg, sessionId: sessionArg },
    async ({ run, sessionId }) =>
      execute(deps, {
        tool: "browser_switch",
        kind: "observation",
        runId: run,
        sessionId,
        run: async () => {
          const previous = app.sessions.activeSession;
          app.sessions.setActive(sessionId);
          const info = await app.sessions.info(sessionId);
          // Optional window activation for the watching human; never awaited, never a failure.
          const autoFocus = app.config.browser.autoFocusOnSwitch;
          if (autoFocus) void app.sessions.focus(sessionId).catch(() => undefined);
          return { previous, info, autoFocus };
        },
        ok: (v) => ({ ...compactSession(v.info), ...(v.previous && v.previous !== sessionId ? { previous: v.previous } : {}), ...(v.autoFocus ? { focus: "requested" } : {}) }),
        summary: (v, st) => `switch to session ${sessionId}${v?.info.role ? ` (${v.info.role})` : ""}${v?.previous && v.previous !== sessionId ? ` from ${v.previous}` : ""}: ${st}`,
      }),
  );

  defineTool(
    server,
    "browser_focus",
    "Make a session active and raise its window for the human (best effort; not needed by tools, not a test failure).",
    { run: runArg, sessionId: sessionArg },
    async ({ run, sessionId }) =>
      execute(deps, {
        tool: "browser_focus",
        kind: "observation",
        runId: run,
        sessionId,
        run: async () => {
          app.sessions.setActive(sessionId);
          const focus = await app.sessions.focus(sessionId);
          return { focus, info: await app.sessions.info(sessionId) };
        },
        ok: (v) => ({
          ...compactSession(v.info),
          page: v.focus.page,
          window: v.focus.native.state,
          ...(v.focus.native.detail && v.focus.native.state !== "focused" ? { note: v.focus.native.detail } : {}),
        }),
        summary: (v, st) => `focus session ${sessionId}${v ? ` (page ${v.focus.page}, window ${v.focus.native.state})` : ""}: ${st}`,
      }),
  );

  defineTool(server, "browser_close", "Close one named browser session (its profile stays on disk). Other sessions are unaffected.", { run: optionalRunArg, sessionId: sessionArg }, async ({ run, sessionId }) =>
    execute(deps, {
      tool: "browser_close",
      kind: "lifecycle",
      ...(run ? { runId: run } : {}),
      sessionId,
      run: async () => app.sessions.close(sessionId),
      ok: () => ({ session: sessionId, state: "closed" }),
      summary: (_v, st) => `close session ${sessionId}: ${st}`,
    }),
  );
}
