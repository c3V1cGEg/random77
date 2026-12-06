import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ToolResult } from "../../shared/tools.js";
import { defineTool } from "./tools/runtime.js";

/**
 * Toolsets keep the tool list an agent loads small as the server grows. Every tool schema an MCP
 * client lists is sent to the model with each request, so the cost grows with the number of tools,
 * not with what a session uses. The core (what an ordinary test run needs) is always listed; each
 * optional group is listed only after the agent enables it with `tools_enable` in its MCP session,
 * which notifies the client (`notifications/tools/list_changed`). A new group costs one line in that
 * tool's description, whatever its size.
 *
 * Hiding a tool is not a permission: every tool still goes through the same policy, run control and
 * validation when it is called. The replay engine calls tool code directly and is not affected.
 */
export const TOOLSETS = {
  replay: { tools: ["scenario_record", "scenario_list", "scenario_get", "scenario_revise", "scenario_preflight", "replay_failures", "replay_propose_repair"], purpose: "record and repair replay scenarios, when the human asks" },
  diagnostics: { tools: ["browser_console_logs", "browser_network_errors"], purpose: "console messages, failed requests" },
  input: { tools: ["browser_hover", "browser_scroll", "browser_upload_file"], purpose: "hover, scroll, file upload" },
  windows: { tools: ["browser_switch", "browser_focus"], purpose: "active session, raise its window" },
  skill: { tools: ["get_testing_skill"], purpose: "install or update a native skill, when the human asks" },
  knowledge: { tools: ["knowledge_status", "knowledge_search", "knowledge_read", "knowledge_evidence", "knowledge_write", "knowledge_review"], purpose: "approved business rules and UI standards" },
  api: { tools: ["api_spec_discover", "api_spec_load", "api_specs", "api_operations", "api_operation", "api_schema", "api_spec_diff", "api_request", "api_assert", "api_capture", "api_auth_status"], purpose: "REST API tests from OpenAPI specs" },
} as const satisfies Record<string, { tools: readonly string[]; purpose: string }>;

export type ToolsetName = keyof typeof TOOLSETS;
export const TOOLSET_NAMES = Object.keys(TOOLSETS) as ToolsetName[];

/** Tool name → its optional group; tools not listed here are core. */
export const TOOLSET_OF: ReadonlyMap<string, ToolsetName> = new Map(TOOLSET_NAMES.flatMap((s) => TOOLSETS[s].tools.map((t) => [t, s] as const)));

/**
 * JSON Schema keywords that only constrain values (ID patterns, lengths, ranges, `strict`). They cost
 * tokens in every listed tool and do not help the model choose arguments; the server still validates
 * every call against the full zod schema and names the field that is wrong.
 */
const VALIDATION_ONLY = new Set(["$schema", "pattern", "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minItems", "maxItems"]);

/**
 * The listed form of a tool's input schema: structure, types, enums, required and descriptions. A
 * schema that sets `.meta({ listAs })` (a large object used by many tools, such as an element target)
 * is listed as that short form, after the description of the field that uses it.
 */
export function compactSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactSchema);
  if (!node || typeof node !== "object") return node;
  const { listAs, description } = node as { listAs?: { description?: string }; description?: string };
  if (listAs) return { ...listAs, description: [description, listAs.description].filter(Boolean).join(" ") };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (VALIDATION_ONLY.has(k) || (k === "additionalProperties" && v === false)) continue;
    // `properties` maps field names to schemas: keep every name, compact the schemas.
    out[k] = k === "properties" && v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([n, s]) => [n, compactSchema(s)])) : compactSchema(v);
  }
  return out;
}

/**
 * Wraps tool registration on a client's MCP server: optional tools are registered disabled (not
 * listed, refused when called) unless `enabled` names their group, and `tools_enable` turns groups on
 * for that session only. Call before registering the tools.
 */
export function applyToolsets(server: McpServer, enabled: readonly (ToolsetName | "all")[]): () => void {
  const byName = new Map<string, RegisteredTool>();
  const on = new Set<ToolsetName>(enabled.includes("all") ? TOOLSET_NAMES : (enabled as ToolsetName[]));
  const register = server.registerTool.bind(server) as (...a: unknown[]) => RegisteredTool;
  (server as { registerTool: unknown }).registerTool = (...a: unknown[]) => {
    const t = register(...a);
    byName.set(a[0] as string, t);
    return t;
  };
  return () => {
    const missing = [...TOOLSET_OF.keys()].filter((n) => !byName.has(n));
    if (missing.length) throw new Error(`toolsets name tools that do not exist: ${missing.join(", ")}`);
    for (const [name, set] of TOOLSET_OF) if (!on.has(set)) byName.get(name)!.disable();
    const listed = (s: ToolsetName) => TOOLSETS[s].tools.every((n) => byName.get(n)!.enabled);
    defineTool(
      server,
      "tools_enable",
      `List more tools in this session: ${TOOLSET_NAMES.map((s) => `${s} (${TOOLSETS[s].purpose})`).join("; ")}.`,
      { toolsets: z.array(z.enum(["all", ...TOOLSET_NAMES] as ["all", ...ToolsetName[]])).min(1) },
      async (a): Promise<ToolResult> => {
        const added: string[] = [];
        for (const s of a.toolsets.includes("all") ? TOOLSET_NAMES : (a.toolsets as ToolsetName[]))
          for (const n of TOOLSETS[s].tools) {
            const t = byName.get(n)!;
            if (!t.enabled) {
              t.enable();
              added.push(n);
            }
          }
        return { status: "OK", added, enabled: TOOLSET_NAMES.filter(listed) };
      },
    );
    (server as { registerTool: unknown }).registerTool = register;
    // The SDK lists the full JSON Schema of every tool; list the compact form instead (same tools, same order).
    const listed_ = (): Tool[] =>
      [...byName].filter(([, t]) => t.enabled).map(([name, t]) => {
        const obj = t.inputSchema ? normalizeObjectSchema(t.inputSchema) : undefined;
        const inputSchema = (obj ? compactSchema(toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: "input" })) : { type: "object", properties: {} }) as Tool["inputSchema"];
        return { name, ...(t.title ? { title: t.title } : {}), description: t.description, inputSchema, ...(t.annotations ? { annotations: t.annotations } : {}) };
      });
    server.server.removeRequestHandler("tools/list");
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listed_() }));
  };
}
