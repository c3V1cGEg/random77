import path from "node:path";
import {
  API_STANDARDS_FOLDER,
  ApplicationIdSchema,
  parseGlossary,
  parseRetiredIds,
  parseRuleDocument,
  type GlossaryEntry,
  type KnowledgeIssue,
  type RetiredId,
  type RuleFrontmatter,
} from "../../shared/knowledge.js";
import { MAX_TEXT_BYTES, type KnowledgeTree } from "./tree.js";

/** docs/knowledge-decisions.md KD6. */

export const ROOT_FILES = new Set(["README.md", "CONTRIBUTING.md", "glossary.md", "retired-ids.yaml", ".gitignore", ".gitattributes", ".editorconfig", ".gitlab-ci.yml"]);
export const ROOT_DIRS = new Set(["applications", "schemas", "tooling", ".github", ".gitlab"]);
/** Body length above which a rule is flagged for review. */
export const MAX_RULE_WORDS = 250;
const IMAGE = /\.(png|jpe?g|gif|svg|webp)$/i;

export interface ValidatedRule {
  path: string;
  frontmatter: RuleFrontmatter;
  body: string;
  bodyLine: number;
}

export interface ValidationResult {
  ok: boolean;
  errors: KnowledgeIssue[];
  warnings: KnowledgeIssue[];
  /** Rules that parsed; the first of duplicate IDs only. Sorted by ID. */
  rules: ValidatedRule[];
  glossary: GlossaryEntry[];
  retired: RetiredId[];
}

const err = (code: string, message: string, file?: string, line?: number): KnowledgeIssue => ({ code, message, ...(file ? { file } : {}), ...(line ? { line } : {}) });

/** Where a path may be. Returns an error message, or undefined when the path is allowed. */
export function pathProblem(p: string): string | undefined {
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === ".." || /[\\\0-\x1f]/.test(s)) || path.posix.isAbsolute(p)) return "invalid path";
  if (parts.length === 1) return ROOT_FILES.has(p) ? undefined : "not an allowed file at the repository root";
  const top = parts[0]!;
  if (!ROOT_DIRS.has(top)) return `'${top}/' is not an allowed folder`;
  if (top !== "applications") return undefined;
  const app = parts[1]!;
  if (!ApplicationIdSchema.safeParse(app).success) return `'${app}' is not a valid application ID (lower-case letters, digits and '-')`;
  if (parts.length === 2) return "files directly under applications/ are not allowed; use applications/<application>/";
  if (parts[2] === "assets") return undefined;
  return p.endsWith(".md") ? undefined : "only Markdown files and assets/ are allowed in an application folder";
}

/** A rule is a Markdown file in an application folder, other than README.md and assets. */
export function isRulePath(p: string): boolean {
  const parts = p.split("/");
  return parts[0] === "applications" && parts.length >= 3 && parts[2] !== "assets" && p.endsWith(".md") && parts[parts.length - 1] !== "README.md";
}

/** Reports lists nested deeper than two levels. Fenced code is skipped. */
export function listDepthIssues(markdown: string, file: string, lineOffset = 1): KnowledgeIssue[] {
  const issues: KnowledgeIssue[] = [];
  let stack: number[] = [];
  let fence: string | undefined;
  markdown.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\t/g, "    ");
    const f = /^\s*(```|~~~)/.exec(line);
    if (f) {
      fence = fence === f[1] ? undefined : (fence ?? f[1]);
      return;
    }
    if (fence || !line.trim()) return;
    const m = /^(\s*)([-*+]|\d+[.)])\s/.exec(line);
    const indent = (m ? m[1]! : /^\s*/.exec(line)![0]).length;
    if (!m) {
      if (indent === 0) stack = [];
      return;
    }
    while (stack.length && stack[stack.length - 1]! > indent) stack.pop();
    if (!stack.length || stack[stack.length - 1]! < indent) stack.push(indent);
    if (stack.length > 2) issues.push(err("LIST_DEPTH", "lists may have at most two levels; use a decision table or split the rule", file, i + lineOffset));
  });
  return issues;
}

interface Link {
  target: string;
  image: boolean;
  alt: string;
  line: number;
}

function links(markdown: string): Link[] {
  const out: Link[] = [];
  let fence = false;
  markdown.split("\n").forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const noCode = line.replace(/`[^`]*`/g, "");
    for (const m of noCode.matchAll(/(!?)\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) out.push({ image: m[1] === "!", alt: m[2]!, target: m[3]!, line: i + 1 });
    for (const m of noCode.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) out.push({ image: true, alt: /\balt\s*=\s*["']([^"']*)["']/i.exec(m[0])?.[1] ?? "", target: m[1]!, line: i + 1 });
  });
  return out;
}

function linkIssues(file: string, markdown: string, files: Set<string>, lineOffset: number): { errors: KnowledgeIssue[]; warnings: KnowledgeIssue[] } {
  const errors: KnowledgeIssue[] = [];
  const warnings: KnowledgeIssue[] = [];
  for (const l of links(markdown)) {
    const line = l.line + lineOffset - 1;
    const t = l.target;
    if (t.startsWith("#")) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) {
      if (l.image) errors.push(err("ASSET_LINK", `images must be relative files in the repository, not '${t}'`, file, line));
      else if (/^file:/i.test(t)) errors.push(err("ABSOLUTE_LINK", `local file links are not allowed: '${t}'`, file, line));
      continue;
    }
    if (t.startsWith("/") || t.startsWith("\\") || /^[a-z]:[\\/]/i.test(t)) {
      errors.push(err("ABSOLUTE_LINK", `links must be relative: '${t}'`, file, line));
      continue;
    }
    let rel: string;
    try {
      rel = decodeURIComponent(t.split("#")[0]!.split("?")[0]!);
    } catch {
      rel = t;
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), rel));
    if (resolved.startsWith("../") || resolved === "..") {
      errors.push(err("PATH_TRAVERSAL", `the link leaves the repository: '${t}'`, file, line));
      continue;
    }
    const target = resolved.replace(/\/$/, "");
    const exists = files.has(target) || [...files].some((f) => f.startsWith(`${target}/`));
    if (!exists) errors.push(err(l.image ? "ASSET_LINK" : "BROKEN_LINK", `the link target does not exist: '${t}'`, file, line));
    if (l.image) {
      const parts = target.split("/");
      if (isRulePath(file) && !(parts[0] === "applications" && parts[1] === file.split("/")[1] && parts[2] === "assets"))
        errors.push(err("ASSET_LINK", `rule images must be in applications/${file.split("/")[1]}/assets/`, file, line));
      if (!l.alt.trim()) warnings.push(err("MISSING_ALT", `the image '${t}' has no alt text`, file, line));
    }
  }
  return { errors, warnings };
}

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/**
 * The English prose of Markdown: without code blocks, inline code (literal application text), link
 * targets, URLs and HTML comments.
 */
export function prose(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^\s*(```|~~~)[\s\S]*?^\s*\1.*$/gm, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\]\([^)]*\)/g, "] ")
    .replace(/<?\bhttps?:\/\/[^\s>)]+>?/g, " ");
}

/** A word with a letter outside the English alphabet. */
const FOREIGN_WORD = /[\p{L}\p{M}'’-]*[^\P{L}A-Za-z][\p{L}\p{M}'’-]*/gu;

/** Up to 5 distinct words of `text` that are not English, for a warning. */
export function foreignWords(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(FOREIGN_WORD)) {
    out.add(m[0]);
    if (out.size >= 5) break;
  }
  return [...out];
}

/** A glossary term in another language: in backticks, with the English translation first. */
const isForeignTerm = (g: GlossaryEntry) => g.literal === true && /^english:/i.test(g.definition);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function validateTree(tree: KnowledgeTree): ValidationResult {
  const errors: KnowledgeIssue[] = [];
  const warnings: KnowledgeIssue[] = [];
  const files = new Set(tree.entries.filter((e) => e.kind === "file").map((e) => e.path));

  for (const e of tree.entries) {
    if (e.kind === "symlink") errors.push(err("SYMLINK", "symbolic links are not allowed", e.path));
    else if (e.kind === "other") errors.push(err("NOT_A_FILE", "only regular files are allowed (no submodules or special files)", e.path));
    const problem = pathProblem(e.path);
    if (problem) errors.push(err("PATH_NOT_ALLOWED", problem, e.path));
    if (e.kind === "file" && /\.(md|ya?ml)$/i.test(e.path) && e.size > MAX_TEXT_BYTES) errors.push(err("FILE_TOO_LARGE", `text files may be at most ${MAX_TEXT_BYTES} bytes`, e.path));
    if (e.kind === "file" && IMAGE.test(e.path) && e.path.startsWith("applications/") && e.path.split("/")[2] !== "assets")
      errors.push(err("PATH_NOT_ALLOWED", "images must be in the application's assets/ folder", e.path));
  }

  // Glossary.
  let glossary: GlossaryEntry[] = [];
  const glossaryText = tree.text.get("glossary.md");
  if (glossaryText === undefined) warnings.push(err("NO_GLOSSARY", "glossary.md is missing; run the bootstrap"));
  else {
    const g = parseGlossary(glossaryText);
    errors.push(...g.issues);
    if (g.ok) glossary = g.value;
    const byTerm = new Map<string, GlossaryEntry>();
    for (const e of glossary) {
      const key = e.term.toLowerCase();
      const prev = byTerm.get(key);
      if (prev && prev.scope.toLowerCase() === e.scope.toLowerCase()) errors.push(err("DUPLICATE_TERM", `'${e.term}' is defined twice in the scope '${e.scope}' (line ${prev.line})`, "glossary.md", e.line));
      else if (prev && prev.definition !== e.definition)
        warnings.push(err("CONFLICTING_DEFINITION", `'${e.term}' has different definitions in the scopes '${prev.scope}' and '${e.scope}'; check that they are different concepts`, "glossary.md", e.line));
      if (!prev) byTerm.set(key, e);
    }
    for (const e of glossary)
      for (const a of e.aliases) {
        const other = byTerm.get(a.toLowerCase());
        if (other && other !== e) warnings.push(err("CONFLICTING_DEFINITION", `the alias '${a}' of '${e.term}' is also a preferred term`, "glossary.md", e.line));
      }
  }

  for (const e of glossary) {
    const termWords = foreignWords(e.term);
    if (termWords.length && !e.literal) warnings.push(err("UNMARKED_TERM", `'${e.term}' is not English; write the term in backticks (\`${e.term}\`) and start the definition with "English: <translation>."`, "glossary.md", e.line));
    else if (e.literal && termWords.length && !isForeignTerm(e)) warnings.push(err("NO_TRANSLATION", `'${e.term}' is not English; start the definition with "English: <translation>."`, "glossary.md", e.line));
    const defWords = foreignWords(prose(e.definition));
    if (defWords.length) warnings.push(err("NON_ENGLISH_TEXT", `the definition of '${e.term}' has words that are not English: ${defWords.join(", ")}; write English, and put application text in backticks`, "glossary.md", e.line));
  }

  // Retired IDs.
  let retired: RetiredId[] = [];
  const retiredText = tree.text.get("retired-ids.yaml");
  if (retiredText !== undefined) {
    const r = parseRetiredIds(retiredText);
    errors.push(...r.issues);
    if (r.ok) retired = r.value;
  }
  const retiredById = new Map(retired.map((r) => [r.id, r]));

  // Rules.
  const rules: ValidatedRule[] = [];
  const byId = new Map<string, ValidatedRule>();
  for (const e of tree.entries) {
    if (e.kind !== "file" || !isRulePath(e.path) || pathProblem(e.path)) continue;
    const text = tree.text.get(e.path);
    if (text === undefined) continue;
    const r = parseRuleDocument(text, e.path);
    if (!r.ok) {
      errors.push(...r.issues);
      continue;
    }
    const rule: ValidatedRule = { path: e.path, ...r.value };
    const fm = rule.frontmatter;
    const app = e.path.split("/")[1]!;
    if (fm.application !== app) errors.push(err("APPLICATION_MISMATCH", `application '${fm.application}' does not match the folder applications/${app}/`, e.path, 1));
    const inApiFolder = e.path.split("/")[2] === API_STANDARDS_FOLDER;
    if (fm.kind === "api-standard" && !inApiFolder) errors.push(err("KIND_FOLDER_MISMATCH", `an api-standard rule belongs in applications/${app}/${API_STANDARDS_FOLDER}/`, e.path, 1));
    if (fm.kind !== "api-standard" && inApiFolder) errors.push(err("KIND_FOLDER_MISMATCH", `applications/${app}/${API_STANDARDS_FOLDER}/ holds api-standard rules only; this rule is '${fm.kind}'`, e.path, 1));
    const dup = byId.get(fm.id);
    if (dup) {
      errors.push(err("DUPLICATE_ID", `the ID ${fm.id} is also used in ${dup.path}`, e.path, 1));
      continue;
    }
    const ret = retiredById.get(fm.id);
    if (ret) errors.push(err("RETIRED_ID", `the ID ${fm.id} is retired${ret.replacedBy ? ` (replaced by ${ret.replacedBy})` : ""} and cannot be used again`, e.path, 1));
    byId.set(fm.id, rule);
    rules.push(rule);
  }
  for (const r of retired) if (r.replacedBy && !byId.has(r.replacedBy)) errors.push(err("UNRESOLVED_REFERENCE", `${r.id} is replaced by ${r.replacedBy}, which does not exist`, "retired-ids.yaml"));

  const foreignTerms = glossary.filter(isForeignTerm).map((g) => ({ term: g.term, re: new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(g.term)}(?=$|[^\\p{L}\\p{N}])`, "iu") }));
  const aliasPatterns = glossary.flatMap((g) => g.aliases.map((a) => ({ alias: a, term: g.term, re: new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(a)}(?=$|[^\\p{L}\\p{N}])`, "iu") })));
  for (const rule of rules) {
    const fm = rule.frontmatter;
    for (const rel of fm.related) {
      if (byId.has(rel.id)) continue;
      const ret = retiredById.get(rel.id);
      errors.push(
        ret
          ? err("RETIRED_REFERENCE", `${rel.type} ${rel.id}: the ID is retired${ret.replacedBy ? `; use ${ret.replacedBy}` : ""}`, rule.path, 1)
          : err("UNRESOLVED_REFERENCE", `${rel.type} ${rel.id}: no rule has this ID`, rule.path, 1),
      );
    }
    errors.push(...listDepthIssues(rule.body, rule.path, rule.bodyLine));
    const w = words(rule.body);
    if (w > MAX_RULE_WORDS) warnings.push(err("RULE_TOO_LONG", `${w} words; split long rules into linked rules (about ${MAX_RULE_WORDS} words at most)`, rule.path, rule.bodyLine));
    const text = prose(`${fm.title}\n${rule.body}`);
    for (const a of aliasPatterns) if (a.re.test(text)) warnings.push(err("NON_PREFERRED_TERM", `'${a.alias}' is an alias; use the preferred term '${a.term}'`, rule.path));
    for (const t of foreignTerms) if (t.re.test(text)) warnings.push(err("UNMARKED_TERM", `'${t.term}' is a term in another language; write it as \`${t.term}\``, rule.path));
    const other = foreignWords(text);
    if (other.length) warnings.push(err("NON_ENGLISH_TEXT", `words that are not English: ${other.join(", ")}; write the text in English, and put application text in backticks`, rule.path));
  }

  for (const [file, text] of tree.text) {
    if (!file.endsWith(".md") || pathProblem(file)) continue;
    const l = linkIssues(file, text, files, 1);
    errors.push(...l.errors);
    warnings.push(...l.warnings);
    if (!isRulePath(file) && file !== "glossary.md") errors.push(...listDepthIssues(text, file));
  }

  const order = (a: KnowledgeIssue, b: KnowledgeIssue) => (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0) || a.code.localeCompare(b.code) || a.message.localeCompare(b.message);
  errors.sort(order);
  warnings.sort(order);
  rules.sort((a, b) => (a.frontmatter.id < b.frontmatter.id ? -1 : a.frontmatter.id > b.frontmatter.id ? 1 : 0));
  return { ok: errors.length === 0, errors, warnings, rules, glossary, retired };
}
