import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolDeps } from "./runtime.js";
import { registerSessionTools } from "./session.js";

export type { ToolDeps } from "./runtime.js";

export function registerTools(server: McpServer, deps: ToolDeps): void {
  registerSessionTools(server, deps);
}
