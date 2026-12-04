import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { App } from "../../app.js";

export interface ToolDeps {
  app: App;
  /** Transport identity of the calling MCP client (not a run or browser session ID). */
  clientSessionId: () => string | undefined;
}

export function registerTools(_server: McpServer, _deps: ToolDeps): void {
  // Tools are registered by later tasks (T18+).
}
