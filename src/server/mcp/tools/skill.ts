import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildBundle, loadSkillTree, SkillBundleError, type SkillTree } from "../../skill/bundle.js";
import type { ToolDeps } from "./runtime.js";

/**
 * get_testing_skill (§7): read-only distribution of the native skill. Bundle text is returned raw
 * (not JSON-escaped) so byte lengths and checksums apply to exactly what the agent receives.
 */
export function registerSkillTools(server: McpServer, deps: ToolDeps): void {
  let cached: { tree: SkillTree; at: number } | undefined;
  const tree = (): SkillTree => {
    // Re-read at most every few seconds so a resource update is picked up without a restart.
    if (!cached || Date.now() - cached.at > 5_000) cached = { tree: loadSkillTree(path.join(deps.app.opts.resourcesDir, "skills", "browser-testing")), at: Date.now() };
    return cached.tree;
  };
  server.registerTool(
    "get_testing_skill",
    {
      description:
        'Distribution of the native browser-testing skill. mode="version" (cheap update check) returns version and bundle ID; mode="bundle" returns the complete Markdown installation bundle with bootstrap instructions, manifest (bytes, SHA-256) and file boundaries. Use only to install or update; during testing read the installed local files.',
      inputSchema: { mode: z.enum(["bundle", "version"]).default("bundle") },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (a: { mode?: "bundle" | "version" }) => {
      try {
        const t = tree();
        if (a.mode === "version") {
          const total = t.files.reduce((n, f) => n + f.bytes.length, 0);
          return { content: [{ type: "text" as const, text: JSON.stringify({ status: "OK", skill: t.name, version: t.version, bundleId: t.bundleId, files: t.files.length, totalBytes: total }) }] };
        }
        return { content: [{ type: "text" as const, text: buildBundle(t, { maxBytes: deps.app.opts.maxSkillBundleBytes }) }] };
      } catch (e) {
        const code = e instanceof SkillBundleError ? e.code : "ERROR";
        deps.app.log(`get_testing_skill failed: ${(e as Error).message}`);
        return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ status: "ERROR", code, error: (e as Error).message }) }] };
      }
    },
  );
}
