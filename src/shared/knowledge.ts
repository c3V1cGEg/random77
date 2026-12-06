import { z } from "zod";
import { parseDocument } from "yaml";

/**
 * Knowledge base documents (docs/knowledge-decisions.md KD3, KD4).
 * A rule is one Markdown file with YAML frontmatter. The glossary is one Markdown table.
 */

export const RULE_ID_PATTERN = /^[A-Z][A-Z0-9]*(?:[-.][A-Z0-9]+)*$/;
export const RuleIdSchema = z.string().max(64).regex(RULE_ID_PATTERN, "expected an ID such as BR-008.05.02 or UX-TABLE-003");
export const ApplicationIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "expected a lower-case application ID");
export const ScopeSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "expected 'application' or a lower-case module or domain name");
export const TagSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "expected a lower-case tag");

export const RuleKindSchema = z.enum(["business", "ui-standard", "api-standard"]);
export type RuleKind = z.infer<typeof RuleKindSchema>;

/** The folder of `api-standard` rules: `applications/<app>/api-standards/` (plan 004 §11). */
export const API_STANDARDS_FOLDER = "api-standards";

/** A spec ID as the API spec store makes it (`orders-api` or `orders@api.example.test`). */
export const SpecRefSchema = z
  .string()
  .max(330)
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}(@[a-z0-9.-]{1,253}(-\d{1,5})?)?$/, "expected a spec ID such as orders-api");
/** A rule refers to an operation by spec and operationId; the spec itself is not copied into the knowledge base. */
export const OperationRefSchema = z
  .object({
    spec: SpecRefSchema,
    operationId: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\s]+$/, "expected an operationId without spaces"),
  })
  .strict();
export type OperationRef = z.infer<typeof OperationRefSchema>;

export const RelationTypeSchema = z.enum(["relates_to", "depends_on", "refines", "exception_to"]);
export type RelationType = z.infer<typeof RelationTypeSchema>;

export const RelationSchema = z
  .object({
    id: RuleIdSchema,
    type: RelationTypeSchema,
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .refine((r) => r.type !== "exception_to" || r.reason !== undefined, { message: "an exception_to relation needs a reason", path: ["reason"] });
export type Relation = z.infer<typeof RelationSchema>;

export const RuleFrontmatterSchema = z
  .object({
    id: RuleIdSchema,
    title: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((t) => !/[\r\n]/.test(t), "the title must be one line"),
    application: ApplicationIdSchema,
    kind: RuleKindSchema,
    scope: ScopeSchema,
    tags: z.array(TagSchema).max(20).default([]),
    related: z.array(RelationSchema).max(50).default([]),
    operations: z.array(OperationRefSchema).max(20).optional(),
  })
  .strict()
  .superRefine((fm, ctx) => {
    const seenTags = new Set<string>();
    fm.tags.forEach((t, i) => {
      if (seenTags.has(t)) ctx.addIssue({ code: "custom", path: ["tags", i], message: `duplicate tag '${t}'` });
      seenTags.add(t);
    });
    const seenRel = new Set<string>();
    fm.related.forEach((r, i) => {
      if (r.id === fm.id) ctx.addIssue({ code: "custom", path: ["related", i, "id"], message: "a rule cannot relate to itself" });
      const key = `${r.type} ${r.id}`;
      if (seenRel.has(key)) ctx.addIssue({ code: "custom", path: ["related", i], message: `duplicate relation ${r.type} ${r.id}` });
      seenRel.add(key);
    });
    const seenOps = new Set<string>();
    fm.operations?.forEach((o, i) => {
      const key = `${o.spec}#${o.operationId}`;
      if (seenOps.has(key)) ctx.addIssue({ code: "custom", path: ["operations", i], message: `duplicate operation ${key}` });
      seenOps.add(key);
    });
  });
export type RuleFrontmatter = z.infer<typeof RuleFrontmatterSchema>;

export interface KnowledgeIssue {
  code: string;
  message: string;
  /** Repository-relative file path, when known. */
  file?: string;
  /** 1-based line in the file, when known. */
  line?: number;
  /** Field path inside the frontmatter, for schema issues. */
  field?: string;
}

export interface RuleDocument {
  frontmatter: RuleFrontmatter;
  /** Markdown after the frontmatter. */
  body: string;
  /** 1-based line where the body starts. */
  bodyLine: number;
}

export type ParseResult<T> = { ok: true; value: T; issues: KnowledgeIssue[] } | { ok: false; issues: KnowledgeIssue[] };

function normalize(text: string): string {
  return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

/** Parses YAML without aliases, custom tags or duplicate keys. */
function parseYaml(src: string, lineOffset: number, file: string | undefined, code: string): { value?: unknown; issues: KnowledgeIssue[] } {
  const doc = parseDocument(src, { schema: "core", uniqueKeys: true, prettyErrors: false, strict: true });
  const issues: KnowledgeIssue[] = doc.errors.map((e) => ({
    code,
    message: e.message.split("\n")[0]!,
    ...(file ? { file } : {}),
    ...(e.linePos?.[0] ? { line: e.linePos[0].line + lineOffset } : {}),
  }));
  if (issues.length) return { issues };
  try {
    return { value: doc.toJS({ maxAliasCount: 0 }), issues };
  } catch (e) {
    return { issues: [{ code, message: (e as Error).message, ...(file ? { file } : {}) }] };
  }
}

function zodIssues(err: z.ZodError, code: string, file?: string, line?: number): KnowledgeIssue[] {
  return err.issues.map((i) => ({
    code,
    message: i.message,
    field: i.path.join("."),
    ...(file ? { file } : {}),
    ...(line ? { line } : {}),
  }));
}

/** Parses one rule document. The file path is only used in issue messages. */
export function parseRuleDocument(text: string, file?: string): ParseResult<RuleDocument> {
  const src = normalize(text);
  const at = file ? { file } : {};
  if (!src.startsWith("---\n")) return { ok: false, issues: [{ code: "NO_FRONTMATTER", message: "a rule must start with YAML frontmatter between '---' lines", ...at, line: 1 }] };
  const end = src.indexOf("\n---", 3);
  const close = end >= 0 && (src[end + 4] === "\n" || end + 4 === src.length) ? end : -1;
  if (close < 0) return { ok: false, issues: [{ code: "NO_FRONTMATTER", message: "the frontmatter has no closing '---' line", ...at, line: 1 }] };
  const yamlSrc = src.slice(4, close + 1);
  const parsed = parseYaml(yamlSrc, 1, file, "FRONTMATTER_YAML");
  if (parsed.issues.length) return { ok: false, issues: parsed.issues };
  if (parsed.value === null || typeof parsed.value !== "object" || Array.isArray(parsed.value))
    return { ok: false, issues: [{ code: "FRONTMATTER_YAML", message: "the frontmatter must be a YAML mapping", ...at, line: 2 }] };
  const fm = RuleFrontmatterSchema.safeParse(parsed.value);
  if (!fm.success) return { ok: false, issues: zodIssues(fm.error, "FRONTMATTER_SCHEMA", file, 1) };
  const body = src.slice(close + 5);
  const bodyLine = src.slice(0, close + 5).split("\n").length;
  if (!body.trim()) return { ok: false, issues: [{ code: "EMPTY_BODY", message: "the rule has no text after the frontmatter", ...at, line: bodyLine }] };
  return { ok: true, value: { frontmatter: fm.data, body, bodyLine }, issues: [] };
}

// --- Glossary (KD4) ---

export const GlossaryEntrySchema = z
  .object({
    term: z.string().trim().min(1).max(100),
    definition: z.string().trim().min(1).max(1000),
    aliases: z.array(z.string().trim().min(1).max(100)).max(20),
    scope: z.string().trim().max(64),
  })
  .strict();
/**
 * `literal`: the Term cell is in backticks, so the term is text exactly as the application shows it
 * (the backticks are not part of the term). A literal term whose definition starts with "English:"
 * is a term in another language.
 */
export type GlossaryEntry = z.infer<typeof GlossaryEntrySchema> & { line: number; literal?: true };

/** A term written in backticks: the text without them, or undefined. */
const unquote = (cell: string): string | undefined => /^`([^`]+)`$/.exec(cell.trim())?.[1]?.trim();

const GLOSSARY_HEADER = ["term", "definition", "aliases", "scope"];

/** Splits one Markdown table row; `\|` is a literal bar. */
function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (s[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

/** Parses the glossary table: `| Term | Definition | Aliases | Scope |`. Rows with issues are skipped. */
export function parseGlossary(text: string, file = "glossary.md"): ParseResult<GlossaryEntry[]> {
  const lines = normalize(text).split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith("|") && splitRow(l).map((c) => c.toLowerCase()).join(",") === GLOSSARY_HEADER.join(","));
  if (start < 0) return { ok: false, issues: [{ code: "GLOSSARY_NO_TABLE", message: "the glossary needs a table with the columns Term | Definition | Aliases | Scope", file }] };
  const sep = lines[start + 1];
  if (!sep || !splitRow(sep).every((c) => /^:?-{3,}:?$/.test(c)) || splitRow(sep).length !== 4)
    return { ok: false, issues: [{ code: "GLOSSARY_NO_TABLE", message: "the glossary table header has no separator row", file, line: start + 2 }] };
  const entries: GlossaryEntry[] = [];
  const issues: KnowledgeIssue[] = [];
  for (let i = start + 2; i < lines.length && lines[i]!.trim().startsWith("|"); i++) {
    const line = i + 1;
    const cells = splitRow(lines[i]!);
    if (cells.length !== 4) {
      issues.push({ code: "GLOSSARY_ROW", message: `expected 4 cells, found ${cells.length}`, file, line });
      continue;
    }
    const [term, definition, aliases, scope] = cells as [string, string, string, string];
    const literal = unquote(term);
    const r = GlossaryEntrySchema.safeParse({
      term: literal ?? term,
      definition,
      aliases: aliases
        .split(",")
        .map((a) => a.trim())
        .filter(Boolean),
      scope,
    });
    if (!r.success) {
      issues.push(...zodIssues(r.error, "GLOSSARY_ROW", file, line));
      continue;
    }
    entries.push({ ...r.data, line, ...(literal !== undefined ? { literal: true as const } : {}) });
  }
  return { ok: true, value: entries, issues };
}

// --- Retired IDs (KD3) ---

export const RetiredIdSchema = z
  .object({
    id: RuleIdSchema,
    replacedBy: RuleIdSchema.optional(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export type RetiredId = z.infer<typeof RetiredIdSchema>;

/** Parses `retired-ids.yaml`: a YAML list of `{ id, replacedBy?, reason }`. An empty file is an empty list. */
export function parseRetiredIds(text: string, file = "retired-ids.yaml"): ParseResult<RetiredId[]> {
  const parsed = parseYaml(normalize(text), 0, file, "RETIRED_IDS_YAML");
  if (parsed.issues.length) return { ok: false, issues: parsed.issues };
  if (parsed.value === null || parsed.value === undefined) return { ok: true, value: [], issues: [] };
  const r = z.array(RetiredIdSchema).max(10_000).safeParse(parsed.value);
  if (!r.success) return { ok: false, issues: zodIssues(r.error, "RETIRED_IDS_SCHEMA", file) };
  return { ok: true, value: r.data, issues: [] };
}
