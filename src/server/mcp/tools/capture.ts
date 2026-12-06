import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { describeTarget, TargetSchema } from "../../browser/index.js";
import { isSecretRegistered, MIN_SECRET_LENGTH, redact, truncate } from "../../security/index.js";
import { pageArg, runArg, sessionArg } from "./common.js";
import { describeElement, newIntent, VAR_NAME } from "./intent.js";
import { resolvePage, resolveTarget } from "./pageOps.js";
import { defineTool, execute, ToolError, type ToolDeps } from "./runtime.js";

const MAX_SOURCE = 2_000;
const TYPES = {
  string: /^[\s\S]{1,500}$/,
  integer: /^-?\d{1,15}$/,
  id: /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/,
} as const;

/** Whether a value is a valid captured value of the type. */
export function isCaptureType(type: keyof typeof TYPES, value: string): boolean {
  return TYPES[type].test(value);
}

/** Compiles an extraction pattern with at most one capture group. */
export function compilePattern(pattern: string): RegExp {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch (e) {
    throw new ToolError(`invalid pattern: ${(e as Error).message}`, "ERROR", "INVALID_ARGS");
  }
  // Groups of a pattern = entries of a match of the pattern OR'ed with the empty string, minus the whole match.
  const groups = (new RegExp(`${pattern}|`).exec("")?.length ?? 1) - 1;
  if (groups > 1) throw new ToolError("pattern may have at most one capture group", "ERROR", "INVALID_ARGS", "Use (?:...) for groups that should not be captured.");
  return re;
}

/** Extracts and validates a value; returns the value or why it failed. */
export function extractValue(source: string, pattern: string | undefined, type: keyof typeof TYPES): { value?: string; error?: string } {
  const text = source.trim().slice(0, MAX_SOURCE);
  let value = text;
  if (pattern !== undefined) {
    const m = compilePattern(pattern).exec(text);
    if (!m) return { error: "pattern did not match" };
    value = (m[1] ?? m[0]).trim();
  }
  if (!value) return { error: "empty value" };
  if (!TYPES[type].test(value)) return { error: `value is not a valid ${type}` };
  return { value };
}

export function registerCaptureTools(server: McpServer, deps: ToolDeps): void {
  const { app } = deps;
  defineTool(
    server,
    "browser_capture",
    "Read one value (element text, input value or URL), optionally extract it with a regex (one group), validate its type and store it as a run variable, e.g. a new record's ID. Later fills use it with input {kind:'var', name}.",
    {
      run: runArg,
      sessionId: sessionArg,
      pageId: pageArg,
      name: z.string().regex(VAR_NAME).describe("Variable name, e.g. orderId."),
      source: z.enum(["text", "value", "url"]),
      target: TargetSchema.optional().describe("Element (text/value)."),
      pattern: z.string().min(1).max(200).optional(),
      type: z.enum(["string", "integer", "id"]).optional().describe("Default string."),
    },
    async (a) => {
      if (a.source !== "url" && !a.target) throw new ToolError(`source '${a.source}' needs a target`, "ERROR", "INVALID_ARGS");
      if (a.pattern !== undefined) compilePattern(a.pattern);
      const type = a.type ?? "string";
      const intent = a.run ? newIntent("browser_capture", { name: a.name, source: a.source, pattern: a.pattern, type }) : undefined;
      const what = `${a.name} from ${a.source === "url" ? "the URL" : `${a.source} of ${describeTarget(a.target!)}`}`;
      return execute(deps, {
        tool: "browser_capture",
        kind: "observation",
        ...(a.run ? { runId: a.run } : {}),
        ...(intent ? { intent } : {}),
        sessionId: a.sessionId,
        pageId: a.pageId ?? "p1",
        run: async () => {
          const tracked = resolvePage(app, a.sessionId, a.pageId);
          let raw: string;
          if (a.source === "url") raw = tracked.page.url();
          else {
            const loc = await resolveTarget(app, a.sessionId, tracked, a.target!);
            if (intent) await describeElement(intent, tracked.page, a.target!, loc, a.target!.ref ? app.refs.info(a.sessionId, tracked.pageId, a.target!.ref) : undefined);
            const timeout = app.config.timeouts.actionMs;
            raw = a.source === "text" ? await loc.innerText({ timeout }) : await loc.inputValue({ timeout });
          }
          // A token on a page is sealed (§6.8): the agent gets the name, API requests can use it.
          const token = extractValue(raw, a.pattern, "string").value;
          if (a.run && token !== undefined && (redact(token) !== token || isSecretRegistered(token))) {
            if (token.length < MIN_SECRET_LENGTH) return { error: "the value looks like a credential and is too short to seal", seen: "" };
            app.vault.seal(a.run, a.name, token);
            return { sealed: true as const, seen: "" };
          }
          const r = extractValue(raw, a.pattern, type);
          if (r.value !== undefined && redact(r.value) !== r.value) return { error: "the value looks like a credential and is not stored", seen: "" };
          if (r.value !== undefined && a.run && app.vault.isSealed(a.run, a.name)) return { error: `${a.name} is a sealed variable; use another name`, seen: "" };
          return { ...r, seen: truncate(redact(raw.trim()), 200) };
        },
        ok: (v) => ("sealed" in v ? { name: a.name, sealed: true } : v.value !== undefined ? { name: a.name, value: v.value } : { status: "FAILED", error: v.error, actual: v.seen }),
        data: (v) => ("sealed" in v ? { capture: { name: a.name, sealed: true, type } } : v.value !== undefined ? { capture: { name: a.name, value: v.value, type } } : undefined),
        summary: (v, st) => `capture ${what}: ${v && "sealed" in v ? `${a.name} sealed` : v?.value !== undefined ? `${a.name}=${truncate(v.value, 80)}` : v?.error ? `FAILED (${v.error})` : st}`,
      });
    },
  );
}
