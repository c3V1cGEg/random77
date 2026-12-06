import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/index.js";
import type { RuleKind } from "../../shared/knowledge.js";
import { buildIndex, serializeIndex, type IndexedRule, type KnowledgeIndex } from "./indexer.js";
import { readRevisionTree } from "./approved.js";
import { knowledgeStatus, type KnowledgeStatus } from "./status.js";
import type { KnowledgeTree } from "./tree.js";
import type { ReadHashes } from "./change.js";
import { validateTree, type ValidationResult } from "./validate.js";

/** The approved revision in memory: its files, validation and index. */
export interface Snapshot {
  status: KnowledgeStatus;
  tree?: KnowledgeTree;
  validation?: ValidationResult;
  index?: KnowledgeIndex;
}

export interface SearchQuery {
  query?: string;
  id?: string;
  prefix?: string;
  application?: string;
  scope?: string;
  tags?: string[];
  kind?: RuleKind;
  /** An API operation the rule refers to: `operationId` or `spec#operationId`. */
  operation?: string;
  limit?: number;
}

export interface SearchHit {
  id: string;
  title: string;
  kind: string;
  scope: string;
  tags: string[];
  summary: string;
  operations?: string[];
}

export interface LinkedRule {
  id: string;
  /** How the rule was reached from the requested rule: relation type and direction. */
  via: string;
  depth: number;
  title: string;
  body?: string;
  missing?: true;
}

/** What the agent does in each state (plan §10). */
export const STATE_NOTES: Record<string, string> = {
  unavailable: "No knowledge repository is configured or found. Plan from the task only and say that knowledge was not available.",
  "not-a-clone": "The configured folder is not a usable clone. Plan from the task only and tell the human.",
  "no-default-branch": "The knowledge repository has no approved baseline yet. Plan from the task only.",
  "fetch-failed": "The approved knowledge could not be updated; results are from the last fetched revision. Say so in the report.",
  invalid: "The approved revision has validation errors; results may be incomplete. Say so in the report.",
  empty: "The knowledge base has zero approved rules. Plan from the task only; do not report deviations from rules that do not exist.",
};

const MAX_BODY = 4_000;
const tokens = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1);

/**
 * Access to the approved knowledge for the MCP tools and the UI (docs/knowledge-decisions.md KD5,
 * KD10). Fetches at most once a minute; the index of each revision is written to the data folder.
 */
export class KnowledgeService {
  private snapshot?: Snapshot;
  private lastFetch = 0;
  private loading?: Promise<Snapshot>;

  constructor(
    private readonly cfg: AppConfig["knowledge"],
    private readonly dataDir: string,
    private readonly log: (m: string) => void = () => {},
    private readonly fetchIntervalMs = 60_000,
  ) {}

  get application(): string | undefined {
    return this.cfg.application;
  }

  get config(): AppConfig["knowledge"] {
    return this.cfg;
  }

  private readonly clientReads = new Map<string, ReadHashes>();

  /** Working-tree files that one MCP client read or wrote, with their hashes (KD7). */
  reads(client: string): ReadHashes {
    let m = this.clientReads.get(client);
    if (!m) this.clientReads.set(client, (m = new Map()));
    return m;
  }

  /**
   * The approved snapshot. `fetch` updates from the remote unless that happened recently; `fresh`
   * re-reads the clone's state (branch, revision) without fetching. Files are read once per revision.
   */
  async load(opts: { fetch?: boolean; fresh?: boolean } = {}): Promise<Snapshot> {
    const fetch = opts.fetch === true && Date.now() - this.lastFetch >= this.fetchIntervalMs;
    if (!fetch && !opts.fresh && this.snapshot) return this.snapshot;
    if (this.loading) return this.loading;
    this.loading = this.refresh(fetch).finally(() => (this.loading = undefined));
    return this.loading;
  }

  private async refresh(fetch: boolean): Promise<Snapshot> {
    if (fetch) this.lastFetch = Date.now();
    const status = await knowledgeStatus(this.cfg, { fetch });
    if (!status.revision || !status.location) return (this.snapshot = { status });
    const same = this.snapshot?.status.revision === status.revision ? this.snapshot : undefined;
    const tree = same?.tree ?? (await readRevisionTree(status.location.repoPath, status.revision));
    const validation = same?.validation ?? validateTree(tree);
    const index = same?.index ?? buildIndex(validation, status.revision);
    if (!same) this.writeIndex(index);
    const failed = status.state === "fetch-failed";
    const state = failed ? "fetch-failed" : !validation.ok ? "invalid" : index.ruleCount ? "ready" : "empty";
    const reason = failed ? status.reason : validation.ok ? undefined : `${validation.errors.length} validation errors at ${status.revision.slice(0, 7)}`;
    const { reason: _drop, ...rest } = status;
    return (this.snapshot = { status: { ...rest, state, ruleFiles: index.ruleCount, ...(reason ? { reason } : {}) }, tree, validation, index });
  }

  private writeIndex(index: KnowledgeIndex): void {
    try {
      const dir = path.join(this.dataDir, "knowledge");
      const file = path.join(dir, `index-${index.revision}.json`);
      if (fs.existsSync(file)) return;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, serializeIndex(index));
      pruneIndexes(dir, 3);
    } catch (e) {
      this.log(`knowledge index not written: ${(e as Error).message}`);
    }
  }

  /**
   * Search by ID, ID prefix, text, application, scope, tags and kind. Sorted by relevance, then ID.
   * A rule matches when it contains any word of the query; `allWords` counts the rules that contain
   * every word (only for a query of two or more words).
   */
  search(s: Snapshot, q: SearchQuery): { total: number; allWords?: number; rules: SearchHit[]; glossary: { term: string; definition: string; aliases: string[]; scope: string }[] } {
    const idx = s.index;
    if (!idx) return { total: 0, rules: [], glossary: [] };
    const words = q.query ? tokens(q.query) : [];
    const hits: { id: string; r: IndexedRule; score: number }[] = [];
    let allWords = 0;
    for (const [id, r] of Object.entries(idx.rules)) {
      if (q.id && id !== q.id) continue;
      if (q.prefix && !id.startsWith(q.prefix)) continue;
      if (q.application && r.application !== q.application) continue;
      if (q.scope && r.scope !== q.scope) continue;
      if (q.kind && r.kind !== q.kind) continue;
      if (q.tags?.length && !q.tags.every((t) => r.tags.includes(t))) continue;
      if (q.operation && !(r.operations ?? []).some((o) => o === q.operation || o.endsWith(`#${q.operation}`))) continue;
      let score = 1;
      if (words.length) {
        const title = new Set(tokens(r.title));
        const meta = new Set([...r.tags, r.scope, ...tokens(id), ...(r.operations ?? []).flatMap((o) => tokens(o.split("#")[1]!))]);
        const body = new Set(tokens(s.tree?.text.get(r.path) ?? r.summary));
        let matched = 0;
        score = 0;
        for (const w of words) {
          const t = (title.has(w) ? 10 : 0) + (meta.has(w) ? 5 : 0) + (body.has(w) ? 1 : 0);
          if (t) matched++;
          score += t;
        }
        if (!matched) continue;
        if (matched === words.length) allWords++;
        score += matched * 20;
      }
      hits.push({ id, r, score });
    }
    hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    const limit = q.limit ?? 10;
    const glossary = words.length
      ? (s.validation?.glossary ?? [])
          .filter((g) => [g.term, ...g.aliases].some((t) => tokens(t).some((x) => words.includes(x))))
          .slice(0, 10)
          .map((g) => ({ term: g.term, definition: g.definition, aliases: g.aliases, scope: g.scope }))
      : [];
    return { total: hits.length, ...(words.length > 1 ? { allWords } : {}), rules: hits.slice(0, limit).map(({ id, r }) => ({ id, title: r.title, kind: r.kind, scope: r.scope, tags: r.tags, summary: r.summary, ...(r.operations ? { operations: r.operations } : {}) })), glossary };
  }

  /**
   * One rule with the rules it links to and the rules that link to it, breadth first to `depth`.
   * Each rule is returned once (cycle detection); at most `maxLinked` linked rules.
   */
  read(s: Snapshot, id: string, depth: number, maxLinked = 10): { rule?: IndexedRule & { id: string; body: string }; linked: LinkedRule[]; truncated: boolean } {
    const idx = s.index;
    const r = idx?.rules[id];
    if (!idx || !r) return { linked: [], truncated: false };
    const body = (rid: string) => clip(stripFrontmatter(s.tree?.text.get(idx.rules[rid]!.path) ?? ""));
    const seen = new Set([id]);
    const linked: LinkedRule[] = [];
    let frontier = [id];
    let truncated = false;
    for (let d = 1; d <= depth && frontier.length; d++) {
      const next: string[] = [];
      for (const from of frontier) {
        const fr = idx.rules[from]!;
        const edges = [...fr.related.map((x) => ({ id: x.id, via: `${from} ${x.type} ${x.id}` })), ...fr.referencedBy.map((x) => ({ id: x.id, via: `${x.id} ${x.type} ${from}` }))];
        for (const e of edges) {
          if (seen.has(e.id)) continue;
          seen.add(e.id);
          if (linked.length >= maxLinked) {
            truncated = true;
            continue;
          }
          const t = idx.rules[e.id];
          linked.push(t ? { id: e.id, via: e.via, depth: d, title: t.title, body: body(e.id) } : { id: e.id, via: e.via, depth: d, title: "", missing: true });
          if (t) next.push(e.id);
        }
      }
      frontier = next;
    }
    return { rule: { id, ...r, body: body(id) }, linked, truncated };
  }
}

function stripFrontmatter(text: string): string {
  const t = text.replace(/\r\n?/g, "\n");
  if (!t.startsWith("---\n")) return t.trim();
  const end = t.indexOf("\n---", 3);
  return end < 0 ? t.trim() : t.slice(end + 4).trim();
}

function clip(s: string): string {
  return s.length > MAX_BODY ? `${s.slice(0, MAX_BODY)}\n[... truncated]` : s;
}

/** Deletes all but the `keep` newest index files in `dir`; one file is written for each approved revision. */
export function pruneIndexes(dir: string, keep: number): void {
  const files = fs
    .readdirSync(dir)
    .filter((n) => /^index-[0-9a-f]{7,64}\.json$/.test(n))
    .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
    .sort((a, b) => b.t - a.t || (a.n < b.n ? -1 : 1));
  for (const f of files.slice(keep)) fs.rmSync(path.join(dir, f.n), { force: true });
}
