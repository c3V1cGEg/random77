import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildBundle, loadSkillTree, SKILL_NAMES, SkillBundleError, type SkillName, type SkillTree } from "../../skill/bundle.js";
import { scrubOutgoing } from "../../security/index.js";
import type { ToolDeps } from "./runtime.js";

/**
 * get_testing_skill (§7): read-only distribution of the native skills. Bundle text is returned raw
 * (not JSON-escaped) so byte lengths and checksums apply to exactly what the agent receives.
 */
export function registerSkillTools(server: McpServer, deps: ToolDeps): void {
  const cached = new Map<SkillName, { tree: SkillTree; at: number }>();
  const tree = (name: SkillName): SkillTree => {
    // Re-read at most every few seconds so a resource update is picked up without a restart.
    let c = cached.get(name);
    if (!c || Date.now() - c.at > 5_000) cached.set(name, (c = { tree: loadSkillTree(path.join(deps.app.opts.resourcesDir, "skills", name)), at: Date.now() }));
    return c.tree;
  };
  server.registerTool(
    "get_testing_skill",
    {
      description:
        'A native skill: browser-testing (default) or knowledge-extraction. mode="version" (cheap update check) returns version and bundle ID; mode="bundle" the Markdown install bundle with manifest. Only to install or update; otherwise read the installed files.',
      inputSchema: { mode: z.enum(["bundle", "version"]).default("bundle"), skill: z.enum(SKILL_NAMES).default("browser-testing") },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (a: { mode?: "bundle" | "version"; skill?: SkillName }) => {
      try {
        const t = tree(a.skill ?? "browser-testing");
        if (a.mode === "version") {
          const total = t.files.reduce((n, f) => n + f.bytes.length, 0);
          return { content: [{ type: "text" as const, text: JSON.stringify({ status: "OK", skill: t.name, version: t.version, bundleId: t.bundleId, files: t.files.length, totalBytes: total }) }] };
        }
        return { content: [{ type: "text" as const, text: scrubOutgoing(buildBundle(t, { maxBytes: deps.app.opts.maxSkillBundleBytes }), "get_testing_skill") }] };
      } catch (e) {
        const code = e instanceof SkillBundleError ? e.code : "ERROR";
        deps.app.log(`get_testing_skill failed: ${(e as Error).message}`);
        return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ status: "ERROR", code, error: (e as Error).message }) }] };
      }
    },
  );
}
