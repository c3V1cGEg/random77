import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolDeps } from "./runtime.js";
import { registerSessionTools } from "./session.js";
import { registerActionTools } from "./actions.js";
import { registerObserveTools } from "./observe.js";
import { registerVerifyTools } from "./verify.js";

export type { ToolDeps } from "./runtime.js";

export function registerTools(server: McpServer, deps: ToolDeps): void {
  registerSessionTools(server, deps);
  registerActionTools(server, deps);
  registerObserveTools(server, deps);
  registerVerifyTools(server, deps);
}
