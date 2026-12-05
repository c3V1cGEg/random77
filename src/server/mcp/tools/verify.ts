import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RuleIdSchema } from "../../../shared/knowledge.js";
import type { Locator, Page } from "playwright";
import { z } from "zod";
import { describeTarget, TargetSchema, type Target } from "../../browser/index.js";
import { safeUrlForLog, truncate } from "../../security/index.js";
import { describeElement, newIntent } from "./intent.js";
import { defineTool, execute, ToolError, type ToolDeps } from "./runtime.js";
import { pageArg, runArg, sessionArg } from "./common.js";
import { resolvePage, resolveTarget } from "./pageOps.js";

const CHECKS = ["visible", "hidden", "enabled", "disabled", "checked", "unchecked", "text", "exactText", "value", "count", "url", "title", "dialog"] as const;
type Check = (typeof CHECKS)[number];

interface Evaluation {
  pass: boolean;
  actual: string;
}

async function evaluate(page: Page, loc: Locator | undefined, check: Check, expected: string | number | undefined): Promise<Evaluation> {
  const exp = expected === undefined ? "" : String(expected);
  const first = loc?.first();
  switch (check) {
    case "url": {
      const url = page.url();
      return { pass: url.includes(exp), actual: safeUrlForLog(url) };
    }
    case "title": {
      const t = await page.title();
      return { pass: t.includes(exp), actual: t };
    }
    case "count": {
      const n = await loc!.count();
      return { pass: n === Number(expected), actual: String(n) };
    }
    case "hidden": {
      const v = (await loc!.count()) > 0 && (await first!.isVisible());
      return { pass: !v, actual: v ? "visible" : "hidden" };
    }
    default: {
      if ((await loc!.count()) === 0) return { pass: false, actual: "element not found" };
      if (check === "visible") {
        const v = await first!.isVisible();
        return { pass: v, actual: v ? "visible" : "hidden" };
      }
      if (check === "enabled" || check === "disabled") {
        const e = await first!.isEnabled();
        return { pass: check === "enabled" ? e : !e, actual: e ? "enabled" : "disabled" };
      }
      if (check === "checked" || check === "unchecked") {
        const c = await first!.isChecked();
        return { pass: check === "checked" ? c : !c, actual: c ? "checked" : "unchecked" };
      }
      if (check === "value") {
        const v = await first!.inputValue();
        return { pass: v === exp, actual: v };
      }
      const text = ((await first!.innerText()) ?? "").replace(/\s+/g, " ").trim();
      return { pass: check === "exactText" ? text === exp.trim() : text.includes(exp), actual: text };
    }
  }
}

function needsTarget(check: Check): boolean {
  return check !== "url" && check !== "title" && check !== "dialog";
}

/** Polls with auto-waiting semantics until the condition holds or the bounded timeout elapses. */
async function poll(page: Page, loc: Locator | undefined, check: Check, expected: string | number | undefined, timeoutMs: number): Promise<Evaluation & { waitedMs: number }> {
  const start = Date.now();
  let last: Evaluation = { pass: false, actual: "" };
  for (;;) {
    try {
      last = await evaluate(page, loc, check, expected);
    } catch (e) {
      last = { pass: false, actual: (e as Error).message.split("\n")[0] ?? "error" };
    }
    if (last.pass || Date.now() - start >= timeoutMs) return { ...last, waitedMs: Date.now() - start };
    await page.waitForTimeout(Math.min(150, Math.max(0, timeoutMs - (Date.now() - start))));
  }
}

export function registerVerifyTools(server: McpServer, deps: ToolDeps): void {
  const { app } = deps;
  const cap = () => app.config.timeouts.actionMs * 6;
  const shape = {
    run: runArg,
    sessionId: sessionArg,
    pageId: pageArg,
    check: z.enum(CHECKS).describe("Element checks need a target; text, url, title and dialog (the pending dialog's message) match a part."),
    target: TargetSchema.optional(),
    expected: z.union([z.string().max(500), z.number()]).optional().describe("Expected text/value/count/url fragment/title fragment."),
    timeoutMs: z.number().int().min(0).max(120_000).optional(),
    dialogType: z.enum(["alert", "confirm", "prompt", "beforeunload"]).optional().describe("With check 'dialog': expected dialog type."),
  };
  const assertShape = { ...shape, rules: z.array(RuleIdSchema).max(20).optional().describe("knowledge rule IDs") };
  const validate = (a: { check: Check; target?: Target | undefined; expected?: unknown }) => {
    if (needsTarget(a.check) && !a.target) throw new ToolError(`check '${a.check}' needs a target`, "ERROR", "INVALID_ARGS");
    if (["text", "exactText", "value", "count", "url", "title"].includes(a.check) && a.expected === undefined) throw new ToolError(`check '${a.check}' needs expected`, "ERROR", "INVALID_ARGS");
  };
  const describe = (a: { check: Check; target?: Target | undefined; expected?: unknown }) =>
    `${a.target ? `${describeTarget(a.target)} ` : ""}${a.check}${a.expected !== undefined ? ` ${JSON.stringify(a.expected)}` : ""}`;

  defineTool(
    server,
    "browser_assert",
    "Verify one expected condition with bounded auto-waiting. Returns OK (passed) or FAILED with expected vs actual. Use this — not action success — as evidence for a requirement.",
    assertShape,
    async (a) => {
      validate(a);
      if (a.check === "dialog")
        return execute(deps, {
          tool: "browser_assert",
          kind: "dialog",
          ...(a.run ? { intent: newIntent("browser_assert", { check: a.check, expected: a.expected, dialogType: a.dialogType }) } : {}),
          ...(a.run ? { runId: a.run } : {}),
          ...(a.rules ? { rules: a.rules } : {}),
          sessionId: a.sessionId,
          run: async () => {
            const d = app.dialogs.current(a.sessionId);
            if (!d) return { pass: false, actual: "no dialog pending" };
            const pass = (a.expected === undefined || d.message.includes(String(a.expected))) && (!a.dialogType || d.type === a.dialogType);
            return { pass, actual: `${d.type}: ${d.message}` };
          },
          ok: (v) => {
            const expected = truncate(`${a.dialogType ?? "dialog"} ${JSON.stringify(a.expected ?? "")}`, 300);
            return v.pass ? { passed: true, expected } : { status: "FAILED", passed: false, expected, actual: truncate(v.actual, 300) };
          },
          summary: (v, st) => `assert dialog ${a.dialogType ?? ""} ${JSON.stringify(a.expected ?? "")}: ${v && !v.pass ? "FAILED" : st}`,
        });
      const timeoutMs = Math.min(a.timeoutMs ?? app.config.timeouts.actionMs, cap());
      const intent = a.run ? newIntent("browser_assert", { check: a.check, expected: a.expected, timeoutMs: a.timeoutMs }) : undefined;
      return execute(deps, {
        tool: "browser_assert",
        kind: "observation",
        ...(intent ? { intent } : {}),
        ...(a.run ? { runId: a.run } : {}),
        ...(a.rules ? { rules: a.rules } : {}),
        sessionId: a.sessionId,
        pageId: a.pageId ?? "p1",
        timeoutMs: timeoutMs + 10_000,
        run: async () => {
          const tracked = resolvePage(app, a.sessionId, a.pageId);
          const loc = a.target ? await resolveTarget(app, a.sessionId, tracked, a.target) : undefined;
          if (intent && a.target && loc) await describeElement(intent, tracked.page, a.target, loc, a.target.ref ? app.refs.info(a.sessionId, tracked.pageId, a.target.ref) : undefined);
          return poll(tracked.page, loc, a.check, a.expected, timeoutMs);
        },
        ok: (v) =>
          v.pass ? { passed: true, expected: truncate(describe(a), 300) } : { status: "FAILED", passed: false, expected: truncate(describe(a), 300), actual: truncate(v.actual, 300) },
        summary: (v, st) => `assert ${describe(a)} [${a.sessionId}/${a.pageId ?? "p1"}]: ${v && !v.pass ? "FAILED" : st}${v && !v.pass ? ` (actual ${truncate(v.actual, 120)})` : ""}`,
      });
    },
  );

  defineTool(
    server,
    "browser_wait_for",
    "Wait (bounded) until one condition holds, e.g. after an asynchronous action. Returns OK or TIMEOUT with the last observed value; this is not an assertion verdict.",
    shape,
    async (a) => {
      validate(a);
      if (a.check === "dialog") throw new ToolError("check 'dialog' is only available in browser_assert", "ERROR", "INVALID_ARGS");
      const timeoutMs = Math.min(a.timeoutMs ?? app.config.timeouts.actionMs, cap());
      const intent = a.run ? newIntent("browser_wait_for", { check: a.check, expected: a.expected, timeoutMs: a.timeoutMs }) : undefined;
      return execute(deps, {
        tool: "browser_wait_for",
        kind: "observation",
        ...(intent ? { intent } : {}),
        ...(a.run ? { runId: a.run } : {}),
        sessionId: a.sessionId,
        pageId: a.pageId ?? "p1",
        timeoutMs: timeoutMs + 10_000,
        run: async () => {
          const tracked = resolvePage(app, a.sessionId, a.pageId);
          const loc = a.target ? await resolveTarget(app, a.sessionId, tracked, a.target) : undefined;
          if (intent && a.target && loc) await describeElement(intent, tracked.page, a.target, loc, a.target.ref ? app.refs.info(a.sessionId, tracked.pageId, a.target.ref) : undefined);
          return poll(tracked.page, loc, a.check, a.expected, timeoutMs);
        },
        ok: (v) => (v.pass ? { waitedMs: v.waitedMs, expected: truncate(describe(a), 300) } : { status: "TIMEOUT", error: `condition not met within ${timeoutMs} ms`, expected: truncate(describe(a), 300), actual: truncate(v.actual, 300) }),
        summary: (v, st) => `wait for ${describe(a)}: ${v && !v.pass ? "TIMEOUT" : st}`,
      });
    },
  );
}
