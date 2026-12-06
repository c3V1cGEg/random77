import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { describeTarget, TargetSchema, type Target } from "../../browser/index.js";
import { assertUrlAllowed, isUrlAllowed, safeUrlForLog } from "../../security/index.js";
import { defineTool, execute, type ToolDeps } from "./runtime.js";
import { pageArg, runArg, sessionArg } from "./common.js";
import { checkInput, describeElement, InputKindSchema, newIntent, protectValue, type InputKind } from "./intent.js";
import { guardMutation, pageDelta, resolvePage, requirePresent, resolveTarget, snapshotBefore } from "./pageOps.js";

type ActionFn = (ctx: { target?: Target }) => Promise<void>;

export function registerActionTools(server: McpServer, deps: ToolDeps): void {
  const { app } = deps;
  const actionMs = () => app.config.timeouts.actionMs;

  /** One state-changing page operation with explicit session/page targeting. */
  const action = (
    tool: string,
    args: { run?: string | undefined; sessionId: string; pageId?: string | undefined; target?: Target | undefined },
    label: string,
    fn: (loc: import("playwright").Locator | undefined, page: import("playwright").Page) => Promise<void>,
    opts: { timeoutMs?: number; intentArgs?: Record<string, unknown>; protect?: { key: string; value: string }; input?: InputKind } = {},
  ) => {
    if (opts.input && args.run) checkInput(app, args.run, opts.input);
    const intent = args.run ? newIntent(tool, { ...opts.intentArgs, ...(opts.input ? { input: opts.input } : {}) }) : undefined;
    // The typed value is shown only after the sensitivity check, so a password never reaches the summary.
    let checked = !opts.protect;
    return execute(deps, {
      tool,
      ...(intent ? { intent } : {}),
      kind: "mutation",
      ...(args.run ? { runId: args.run } : {}),
      sessionId: args.sessionId,
      pageId: args.pageId ?? "p1",
      timeoutMs: opts.timeoutMs ?? actionMs() + 5_000,
      run: async () => {
        const tracked = resolvePage(app, args.sessionId, args.pageId);
        guardMutation(app, tracked, args.target);
        const before = snapshotBefore(app, args.sessionId, tracked);
        const loc = args.target ? await resolveTarget(app, args.sessionId, tracked, args.target) : undefined;
        if (args.target && loc) await requirePresent(tracked, args.target, loc, Math.min(2_000, actionMs()));
        if (intent && args.target && loc) await describeElement(intent, tracked.page, args.target, loc, args.target.ref ? app.refs.info(args.sessionId, tracked.pageId, args.target.ref) : undefined);
        if (intent && opts.protect) {
          await protectValue(intent, opts.protect.key, opts.protect.value, loc, opts.input?.kind === "secret");
          checked = true;
        }
        await fn(loc, tracked.page);
        return pageDelta(app, args.sessionId, tracked, before);
      },
      ok: (delta) => delta,
      summary: (_v, st) => `${label}${checked ? typedText(intent?.args) : ""} [${args.sessionId}/${args.pageId ?? "p1"}]: ${st}`,
    });
  };

  const base = { run: runArg, sessionId: sessionArg, pageId: pageArg };
  const target = TargetSchema;

  defineTool(
    server,
    "browser_navigate",
    "Navigate the session page to an allowed URL (domain policy enforced). Returns final URL/title only.",
    { ...base, url: z.string().url(), waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional() },
    async (a) => {
      assertUrlAllowed(a.url, app.config.policy.allowedDomains);
      return execute(deps, {
        tool: "browser_navigate",
        kind: "mutation",
        ...(a.run ? { intent: newIntent("browser_navigate", { url: a.url, waitUntil: a.waitUntil }) } : {}),
        ...(a.run ? { runId: a.run } : {}),
        sessionId: a.sessionId,
        pageId: a.pageId ?? "p1",
        timeoutMs: app.config.timeouts.navigationMs + 5_000,
        run: async () => {
          const tracked = resolvePage(app, a.sessionId, a.pageId);
          guardMutation(app, tracked, undefined, { navigatingAway: true });
          const resp = await tracked.page.goto(a.url, { waitUntil: a.waitUntil ?? "load", timeout: app.config.timeouts.navigationMs });
          const url = tracked.page.url();
          return { url, title: await tracked.page.title().catch(() => ""), httpStatus: resp?.status() };
        },
        ok: (v) => ({
          url: safeUrlForLog(v.url),
          ...(v.title ? { title: v.title.slice(0, 120) } : {}),
          ...(v.httpStatus && v.httpStatus >= 400 ? { httpStatus: v.httpStatus } : {}),
          ...(isUrlAllowed(v.url, app.config.policy.allowedDomains) ? {} : { warning: "redirected outside allowed domains; do not act on this page" }),
        }),
        summary: (_v, st) => `navigate ${a.sessionId} to ${safeUrlForLog(a.url)}: ${st}`,
      });
    },
  );

  defineTool(
    server,
    "browser_click",
    "Click one element. A successful click is not proof of the expected outcome; verify with browser_assert.",
    { ...base, target, button: z.enum(["left", "right", "middle"]).optional(), double: z.boolean().optional() },
    async (a) =>
      action("browser_click", a, `click ${describeTarget(a.target)}`, async (loc) => {
        const opts = { timeout: actionMs(), ...(a.button ? { button: a.button } : {}) };
        await (a.double ? loc!.dblclick(opts) : loc!.click(opts));
      }, { intentArgs: { button: a.button, double: a.double } }),
  );

  defineTool(server, "browser_fill", "Clear and fill one input/textarea/contenteditable. Password values are not recorded.", { ...base, target, value: z.string().max(5000), input: InputKindSchema.optional() }, async (a) =>
    action("browser_fill", a, `fill ${describeTarget(a.target)}`, async (loc) => loc!.fill(a.value, { timeout: actionMs() }), {
      intentArgs: { value: a.value },
      protect: { key: "value", value: a.value },
      ...(a.input ? { input: a.input } : {}),
    }),
  );

  defineTool(
    server,
    "browser_press_key",
    "Press one key or chord (e.g. Enter, Escape, Control+A) on a target element or the focused element.",
    { ...base, key: z.string().min(1).max(40).regex(/^[A-Za-z0-9+_\-\s]+$|^.$/), target: target.optional() },
    async (a) =>
      action("browser_press_key", a, `press ${a.key}${a.target ? ` on ${describeTarget(a.target)}` : ""}`, async (loc, page) => {
        if (loc) await loc.press(a.key, { timeout: actionMs() });
        else await page.keyboard.press(a.key);
      }, { intentArgs: { key: a.key } }),
  );

  defineTool(
    server,
    "browser_select_option",
    "Select option(s) of a <select> by value or visible label.",
    { ...base, target, values: z.array(z.string().max(200)).min(1).max(20), input: InputKindSchema.optional() },
    async (a) =>
      action("browser_select_option", a, `select ${a.values.length} option(s) in ${describeTarget(a.target)}`, async (loc) => {
        await loc!.selectOption(a.values, { timeout: actionMs() });
      }, { intentArgs: { values: a.values }, ...(a.input ? { input: a.input } : {}) }),
  );

  defineTool(server, "browser_hover", "Hover over one element (menus, tooltips).", { ...base, target }, async (a) =>
    action("browser_hover", a, `hover ${describeTarget(a.target)}`, async (loc) => loc!.hover({ timeout: actionMs() })),
  );

  defineTool(
    server,
    "browser_scroll",
    "Scroll an element into view, or scroll the page by a direction.",
    { ...base, target: target.optional(), direction: z.enum(["up", "down", "top", "bottom"]).optional() },
    async (a) =>
      action("browser_scroll", a, a.target ? `scroll to ${describeTarget(a.target)}` : `scroll ${a.direction ?? "down"}`, async (loc, page) => {
        if (loc) {
          await loc.scrollIntoViewIfNeeded({ timeout: actionMs() });
          return;
        }
        const dir = a.direction ?? "down";
        const vh = page.viewportSize()?.height ?? 800;
        const dy = dir === "top" ? -1e6 : dir === "bottom" ? 1e6 : dir === "down" ? vh * 0.8 : -vh * 0.8;
        await page.mouse.wheel(0, dy);
        await page.waitForTimeout(150);
      }, { intentArgs: { direction: a.direction } }),
  );
}

/** What a fill or select typed, for the step summary: a reader can then repeat the step. Secrets stay redacted. */
export function typedText(args: Record<string, unknown> | undefined): string {
  const quote = (v: string) => JSON.stringify(v.length > 60 ? `${v.slice(0, 59)}…` : v);
  if (args?.redacted) return " with [REDACTED]";
  if (typeof args?.value === "string") return ` with ${quote(args.value)}`;
  if (Array.isArray(args?.values)) return `: ${args.values.map((v) => quote(String(v))).join(", ")}`;
  return "";
}
