import type { RelationType, RuleKind } from "../../shared/knowledge.js";
import type { ValidationResult } from "./validate.js";

/**
 * The search index of one revision (docs/knowledge-decisions.md KD6). Derived data: it is generated
 * from the rules, never edited, and not committed. The same rules give the same bytes.
 */
export interface IndexedRule {
  path: string;
  title: string;
  application: string;
  kind: RuleKind;
  scope: string;
  tags: string[];
  /** First paragraph of the rule, up to 300 characters. */
  summary: string;
  related: { id: string; type: RelationType; reason?: string }[];
  /** API operations the rule refers to, as `spec#operationId`. */
  operations?: string[];
  /** Rules that link to this rule. */
  referencedBy: { id: string; type: RelationType }[];
}

export interface KnowledgeIndex {
  schemaVersion: 1;
  /** Commit ID of the indexed revision; absent for a working tree. */
  revision?: string;
  ruleCount: number;
  rules: Record<string, IndexedRule>;
  glossary: { term: string; aliases: string[]; scope: string }[];
  /** References to IDs that no rule has. */
  unresolved: { from: string; id: string; type: RelationType }[];
  errors: number;
  warnings: number;
}

const byId = <T extends { id: string; type: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.type < b.type ? -1 : a.type > b.type ? 1 : 0);

export function summarize(body: string): string {
  const para =
    body
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .find((p) => p && !p.startsWith("#") && !p.startsWith("|") && !p.startsWith("!") && !p.startsWith("```")) ?? "";
  const one = para.replace(/\s+/g, " ");
  return one.length > 300 ? `${one.slice(0, 297)}...` : one;
}

export function buildIndex(v: ValidationResult, revision?: string): KnowledgeIndex {
  const ids = new Set(v.rules.map((r) => r.frontmatter.id));
  const rules: Record<string, IndexedRule> = {};
  const unresolved: KnowledgeIndex["unresolved"] = [];
  for (const r of v.rules) {
    const fm = r.frontmatter;
    rules[fm.id] = {
      path: r.path,
      title: fm.title,
      application: fm.application,
      kind: fm.kind,
      scope: fm.scope,
      tags: [...fm.tags].sort(),
      summary: summarize(r.body),
      related: fm.related.map((x) => ({ id: x.id, type: x.type, ...(x.reason ? { reason: x.reason } : {}) })).sort(byId),
      ...(fm.operations?.length ? { operations: fm.operations.map((o) => `${o.spec}#${o.operationId}`).sort() } : {}),
      referencedBy: [],
    };
  }
  for (const r of v.rules)
    for (const rel of r.frontmatter.related) {
      if (ids.has(rel.id)) rules[rel.id]!.referencedBy.push({ id: r.frontmatter.id, type: rel.type });
      else unresolved.push({ from: r.frontmatter.id, id: rel.id, type: rel.type });
    }
  for (const r of Object.values(rules)) r.referencedBy.sort(byId);
  unresolved.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : byId(a, b)));
  const sortedIds = Object.keys(rules).sort();
  return {
    schemaVersion: 1,
    ...(revision ? { revision } : {}),
    ruleCount: sortedIds.length,
    rules: Object.fromEntries(sortedIds.map((id) => [id, rules[id]!])),
    glossary: v.glossary
      .map((g) => ({ term: g.term, aliases: [...g.aliases], scope: g.scope }))
      .sort((a, b) => (a.term.toLowerCase() < b.term.toLowerCase() ? -1 : a.term.toLowerCase() > b.term.toLowerCase() ? 1 : a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0)),
    unresolved,
    errors: v.errors.length,
    warnings: v.warnings.length,
  };
}

/** Stable JSON: object keys sorted, two-space indent, final newline. */
export function serializeIndex(index: KnowledgeIndex): string {
  const sortKeys = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(sortKeys) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortKeys((x as Record<string, unknown>)[k])])) : x;
  return `${JSON.stringify(sortKeys(index), null, 2)}\n`;
}
