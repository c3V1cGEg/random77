import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { App } from "../app.js";
import { registerTools } from "../mcp/tools/index.js";
import type { ToolResult } from "../../shared/tools.js";

/** Tools a replay may call (RD10); everything else is refused. */
export const REPLAY_TOOLS = [
  "browser_open",
  "browser_navigate",
  "browser_click",
  "browser_fill",
  "browser_select_option",
  "browser_press_key",
  "browser_wait_for",
  "browser_assert",
  "browser_capture",
  "browser_switch",
  "browser_screenshot",
  "browser_handle_dialog",
  "browser_snapshot",
] as const;
export type ReplayTool = (typeof REPLAY_TOOLS)[number];

type Handler = (args: unknown, extra: { signal: AbortSignal }) => Promise<{ content: { type: string; text?: string }[] }>;

/**
 * Calls the MCP tool handlers in process, as the client `clientId`. A replay step therefore goes
 * through exactly the code an agent's tool call does: argument validation, policy, the scheduler,
 * the run gate, dialogs, UNCERTAIN handling and event recording.
 */
export class ToolInvoker {
  private readonly handlers = new Map<string, { shape: z.ZodRawShape; handler: Handler }>();

  constructor(app: App, clientId: string) {
    const allowed = new Set<string>(REPLAY_TOOLS);
    const collector = {
      registerTool: (name: string, config: { inputSchema?: z.ZodRawShape }, handler: Handler) => {
        if (allowed.has(name)) this.handlers.set(name, { shape: config.inputSchema ?? {}, handler });
      },
    };
    // Only registerTool is used for the allowed tools; other registrations (resources, prompts) are ignored.
    const server = new Proxy(collector, { get: (t, k) => (k in t ? t[k as keyof typeof t] : () => undefined) }) as unknown as McpServer;
    registerTools(server, { app, clientSessionId: () => clientId });
  }

  async call(tool: ReplayTool, args: Record<string, unknown>, signal: AbortSignal = new AbortController().signal): Promise<ToolResult> {
    const h = this.handlers.get(tool);
    if (!h) return { status: "ERROR", code: "INVALID_ARGS", error: `tool ${tool} is not available to a replay` };
    const parsed = z.object(h.shape).safeParse(args);
    if (!parsed.success) return { status: "ERROR", code: "INVALID_ARGS", error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 400) };
    const res = await h.handler(parsed.data, { signal });
    const text = res.content.find((c) => c.type === "text")?.text ?? "{}";
    return JSON.parse(text) as ToolResult;
  }
}
