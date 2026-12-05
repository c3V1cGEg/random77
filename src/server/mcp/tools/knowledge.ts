import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApplicationIdSchema, RuleIdSchema, RuleKindSchema, ScopeSchema, TagSchema } from "../../../shared/knowledge.js";
import type { ToolResult } from "../../../shared/tools.js";
import type { Snapshot } from "../../knowledge/service.js";
import { listSelected, readEvidence } from "../../knowledge/evidence.js";
import { workingTree } from "../../knowledge/guard.js";
import { applyChange, readWorkingFile, reviewChanges, type ChangeOp } from "../../knowledge/change.js";
import { bootstrapKnowledge } from "../../knowledge/bootstrap.js";
import { KnowledgeError } from "../../knowledge/errors.js";
import { checkShareable, imageHashes, prDescription, upstreamChanges } from "../../knowledge/readiness.js";
import { readRevisionTree } from "../../knowledge/approved.js";
import { validateTree } from "../../knowledge/validate.js";
import { buildIndex } from "../../knowledge/indexer.js";
import path from "node:path";
import { RunIdSchema } from "../../../shared/ids.js";
import { defineTool, type ToolDeps } from "./runtime.js";

/** What the agent does in each state (plan §10). */
const NOTES: Record<string, string> = {
  unavailable: "No knowledge repository is configured or found. Plan from the task only and say that knowledge was not available.",
  "not-a-clone": "The configured folder is not a usable clone. Plan from the task only and tell the human.",
  "no-default-branch": "The knowledge repository has no approved baseline yet. Plan from the task only.",
  "fetch-failed": "The approved knowledge could not be updated; results are from the last fetched revision. Say so in the report.",
  invalid: "The approved revision has validation errors; results may be incomplete. Say so in the report.",
  empty: "The knowledge base has zero approved rules. Plan from the task only; do not report deviations from rules that do not exist.",
};

function head(s: Snapshot): Record<string, unknown> {
  const st = s.status;
  return {
    state: st.state,
    ...(st.revision ? { revision: st.revision.slice(0, 12) } : {}),
    ...(st.ruleFiles !== undefined ? { rules: st.ruleFiles } : {}),
    ...(NOTES[st.state] ? { note: NOTES[st.state] } : {}),
  };
}

/** knowledge_status, knowledge_search, knowledge_read (docs/knowledge-decisions.md KD10). Read-only. */
export function registerKnowledgeTools(server: McpServer, deps: ToolDeps): void {
  const k = () => deps.app.knowledge;
  const client = () => deps.clientSessionId() ?? "local";
  const fail = (e: unknown): ToolResult => {
    if (e instanceof KnowledgeError) return { status: "ERROR", code: e.code, error: e.message.slice(0, 1000) };
    throw e;
  };

  defineTool(
    server,
    "knowledge_status",
    "Knowledge state (ready, empty, unavailable, ...), approved revision, rule count, the clone's branch, write permission and uncommitted files. Fetches at most once a minute.",
    {},
    async (): Promise<ToolResult> => {
      const s = await k().load({ fetch: true, fresh: true });
      const st = s.status;
      const wt = await workingTree(st, 20).catch(() => undefined);
      return {
        status: "OK",
        ...head(s),
        ...(st.reason ? { detail: st.reason } : {}),
        ...(st.location ? { approved: st.location.approvedRef } : {}),
        ...(st.branch ? { branch: st.branch } : {}),
        ...(wt
          ? {
              writable: wt.writable,
              ...(wt.refusal ? { writeRefused: wt.refusal.message } : {}),
              uncommitted: wt.changes.map((c) => `${c.status}${c.staged ? " (staged)" : ""}: ${c.from ? `${c.from} -> ` : ""}${c.path}`),
              ...(wt.total > wt.changes.length ? { uncommittedTotal: wt.total } : {}),
              ...(wt.commitsAhead ? { commitsAhead: wt.commitsAhead } : {}),
            }
          : {}),
        ...(k().application ? { application: k().application } : {}),
        ...(s.validation && !s.validation.ok ? { errors: s.validation.errors.slice(0, 5).map((e) => `${e.file ?? ""}${e.line ? `:${e.line}` : ""} ${e.code}: ${e.message}`) } : {}),
      };
    },
  );

  defineTool(
    server,
    "knowledge_search",
    "Search approved rules by words, ID, ID prefix, scope, tags or kind (default: the configured application). Returns IDs, titles, summaries and glossary matches.",
    {
      query: z.string().max(200).optional().describe("words from the task: features, components, terms"),
      id: RuleIdSchema.optional(),
      prefix: z.string().max(64).regex(/^[A-Z][A-Z0-9.-]*$/).optional().describe("ID prefix, e.g. BR-008 or UX-TABLE"),
      application: ApplicationIdSchema.optional(),
      scope: ScopeSchema.optional(),
      tags: z.array(TagSchema).max(10).optional(),
      kind: RuleKindSchema.optional(),
      limit: z.number().int().min(1).max(50).default(10),
    },
    async (a): Promise<ToolResult> => {
      const s = await k().load();
      const application = a.application ?? k().application;
      const r = k().search(s, {
        ...(a.query ? { query: a.query } : {}),
        ...(a.id ? { id: a.id } : {}),
        ...(a.prefix ? { prefix: a.prefix } : {}),
        ...(application ? { application } : {}),
        ...(a.scope ? { scope: a.scope } : {}),
        ...(a.tags ? { tags: a.tags } : {}),
        ...(a.kind ? { kind: a.kind } : {}),
        limit: a.limit,
      });
      return { status: "OK", ...head(s), total: r.total, results: r.rules, ...(r.glossary.length ? { glossary: r.glossary } : {}) };
    },
  );

  defineTool(
    server,
    "knowledge_read",
    "Read an approved rule with linked rules (depth 0-3, each once), the glossary (glossary: true, optional term), or a working-tree file (path; required before changing a file with uncommitted edits).",
    {
      id: RuleIdSchema.optional(),
      path: z.string().max(300).optional(),
      depth: z.number().int().min(0).max(3).default(1),
      glossary: z.boolean().optional(),
      term: z.string().max(100).optional(),
    },
    async (a): Promise<ToolResult> => {
      if (a.path) {
        const f = await readWorkingFile((await k().load({ fresh: true })).status, a.path, k().reads(client()));
        return { status: "OK", file: f };
      }
      const s = await k().load();
      if (a.glossary) {
        const t = a.term?.toLowerCase();
        const entries = (s.validation?.glossary ?? [])
          .filter((g) => !t || [g.term, ...g.aliases].some((x) => x.toLowerCase().includes(t)))
          .slice(0, 100)
          .map((g) => ({ term: g.term, definition: g.definition, ...(g.aliases.length ? { aliases: g.aliases } : {}), scope: g.scope }));
        return { status: "OK", ...head(s), entries };
      }
      if (!a.id) return { status: "ERROR", error: "give a rule id, or glossary: true" };
      const r = k().read(s, a.id, a.depth);
      if (!r.rule) {
        const retired = s.validation?.retired.find((x) => x.id === a.id);
        return {
          status: "ERROR",
          ...head(s),
          error: retired ? `${a.id} is retired${retired.replacedBy ? `; read ${retired.replacedBy}` : ""}: ${retired.reason}` : `no approved rule has the ID ${a.id}`,
        };
      }
      const { id, title, kind, scope, tags, path: file, body, related } = r.rule;
      return { status: "OK", ...head(s), rule: { id, title, kind, scope, tags, path: file, related, body }, linked: r.linked, ...(r.truncated ? { truncated: true } : {}) };
    },
  );

  defineTool(
    server,
    "knowledge_evidence",
    "Without run: list runs a human selected for knowledge extraction (all suites). With run: its redacted evidence (task, plan, cases, assertions, defects, human notes); no screenshots or paths. Page with cursor/next.",
    {
      run: RunIdSchema.optional(),
      cursor: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async (a): Promise<ToolResult> => {
      const store = deps.app.runs.store;
      if (!a.run) return { status: "OK", ...listSelected(store, a.cursor ?? 0, Math.min(a.limit ?? 20, 50)) };
      if (!store.has(a.run)) return { status: "ERROR", error: `run ${a.run} not found` };
      const rec = store.get(a.run);
      if (!rec.extraction) return { status: "ERROR", error: `run ${a.run} is not selected for knowledge extraction; a human selects it in the UI` };
      return { status: "OK", ...readEvidence(store, rec, a.cursor ?? 0, a.limit ?? 50) };
    },
  );

  defineTool(
    server,
    "knowledge_write",
    "After the user agrees: write, move or delete one file in the clone's working tree, or bootstrap (authorized: true). Refuses the default branch, invalid or unshareable content, retired IDs, unread user edits.",
    {
      action: z.enum(["write", "move", "delete", "bootstrap"]),
      path: z.string().max(300).optional(),
      to: z.string().max(300).optional().describe("move: new path"),
      content: z.string().max(262_144).optional().describe("full file content"),
      authorized: z.boolean().optional(),
    },
    async (a): Promise<ToolResult> => {
      try {
        if (a.action === "bootstrap") {
          const r = await bootstrapKnowledge(k().config, path.join(deps.app.opts.resourcesDir, "knowledge-bootstrap"), { authorized: a.authorized === true });
          return { status: "OK", ...r, next: "The user reviews and commits the new files." };
        }
        if (!a.path) return { status: "ERROR", error: "give path" };
        let op: ChangeOp;
        if (a.action === "write") {
          if (a.content === undefined) return { status: "ERROR", error: "give content" };
          op = { action: "write", path: a.path, content: a.content };
        } else if (a.action === "move") {
          if (!a.to) return { status: "ERROR", error: "give to" };
          op = { action: "move", path: a.path, to: a.to };
        } else op = { action: "delete", path: a.path };
        const s = await k().load({ fresh: true });
        const retired = new Set((s.validation?.retired ?? []).map((x) => x.id));
        const roots = [deps.app.config.artifactRoot, deps.app.config.dataDir];
        let hashes: Set<string> | undefined;
        const check = (rel: string, content: string | Buffer) => checkShareable(rel, content, { roots, runImageHashes: () => (hashes ??= imageHashes(deps.app.config.artifactRoot)) });
        const r = await applyChange(s.status, op, k().reads(client()), { retired, check });
        return { status: "OK", ...r, next: "Call knowledge_review when all files are written." };
      } catch (e) {
        return fail(e);
      }
    },
  );

  defineTool(
    server,
    "knowledge_review",
    "Branch readiness: validation, changed and linked rules, uncommitted files, upstream changes, diff, PR description draft (from learned, why, questions).",
    {
      learned: z.array(z.string().max(500)).max(30).optional(),
      why: z.array(z.string().max(500)).max(30).optional(),
      questions: z.array(z.string().max(500)).max(30).optional(),
    },
    async (a): Promise<ToolResult> => {
      try {
        const s = await k().load({ fetch: true, fresh: true });
        const st = s.status;
        if (!s.tree || !s.validation || !s.index || !st.revision || !st.repoPath || !st.location) return { status: "ERROR", ...head(s), error: `the knowledge repository is ${st.state}` };
        const approved = { revision: st.revision, tree: s.tree, validation: s.validation, index: s.index };
        const wt = await workingTree(st, 50);
        const dirty = (wt?.changes ?? []).flatMap((c) => (c.from ? [c.path, c.from] : [c.path]));
        const upstream = await upstreamChanges(st.repoPath, st.revision, st.location.approvedRef);
        let base = approved;
        if (upstream.base !== st.revision) {
          const tree = await readRevisionTree(st.repoPath, upstream.base);
          const validation = validateTree(tree);
          base = { revision: upstream.base, tree, validation, index: buildIndex(validation, upstream.base) };
        }
        const r = await reviewChanges(st, approved, base);
        const mine = new Set([...r.files.map((f) => f.path), ...dirty]);
        const overlapping = upstream.files.filter((f) => mine.has(f));
        return {
          status: "OK",
          ...head(s),
          ...r,
          uncommitted: (wt?.changes ?? []).map((c) => `${c.status}${c.staged ? " (staged)" : ""}: ${c.from ? `${c.from} -> ` : ""}${c.path}`),
          ...(wt?.refusal ? { writeRefused: wt.refusal.message } : {}),
          ...(upstream.behind ? { upstream: { behind: upstream.behind, commits: upstream.commits, overlapping, hint: upstream.hint } } : {}),
          prDescription: prDescription(r, a),
          next: "The user reviews the working tree, commits, pushes and opens the pull request.",
        };
      } catch (e) {
        return fail(e);
      }
    },
  );
}
