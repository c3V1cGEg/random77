import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolDeps } from "./runtime.js";
import { registerSessionTools } from "./session.js";
import { registerActionTools } from "./actions.js";
import { registerObserveTools } from "./observe.js";
import { registerVerifyTools } from "./verify.js";
import { registerCaptureTools } from "./capture.js";
import { registerEvidenceTools } from "./evidence.js";
import { registerDialogTools } from "./dialogs.js";
import { registerRunTools } from "./runs.js";
import { registerSkillTools } from "./skill.js";
import { registerScenarioTools } from "./scenarios.js";
import { registerRepairTools } from "./repairs.js";
import { registerKnowledgeTools } from "./knowledge.js";
import { registerApiTools } from "./api.js";

export type { ToolDeps } from "./runtime.js";

export function registerTools(server: McpServer, deps: ToolDeps): void {
  registerRunTools(server, deps);
  registerSessionTools(server, deps);
  registerActionTools(server, deps);
  registerObserveTools(server, deps);
  registerVerifyTools(server, deps);
  registerCaptureTools(server, deps);
  registerEvidenceTools(server, deps);
  registerDialogTools(server, deps);
  registerSkillTools(server, deps);
  registerScenarioTools(server, deps);
  registerRepairTools(server, deps);
  registerKnowledgeTools(server, deps);
  registerApiTools(server, deps);
}
