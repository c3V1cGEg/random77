import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KnowledgeIssue } from "../../shared/knowledge.js";
import { KnowledgeError } from "./errors.js";
import { git } from "./git.js";
import { assertWritable, resolveInClone, workingTree } from "./guard.js";
import { buildIndex, type KnowledgeIndex } from "./indexer.js";
import type { KnowledgeStatus } from "./status.js";
import { isTextPath, loadWorkingTree, type KnowledgeTree } from "./tree.js";
import { pathProblem, validateTree, type ValidationResult } from "./validate.js";

/**
 * Changes in the working tree of the user's clone (docs/knowledge-decisions.md KD7). The agent
 * decides what to change; these functions enforce the boundaries: branch, paths, validation,
 * retired IDs, and the user's own uncommitted edits.
 */

export const MAX_WRITE_BYTES = 256 * 1024;

/** Content hash of a working-tree file; "absent" when the file does not exist. */
export function fileHash(abs: string): string {
  try {
    return createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  } catch {
    return "absent";
  }
}

/** Hashes of the working-tree files that one client read or wrote: repository path → hash. */
export type ReadHashes = Map<string, string>;

export interface WorkingFile {
  path: string;
  exists: boolean;
  content?: string;
  hash: string;
  /** The file has uncommitted changes (the user's own or from earlier writes). */
  uncommitted: boolean;
}

/** Reads one file of the working tree and records its hash for a later write. */
export async function readWorkingFile(s: KnowledgeStatus, rel: string, reads: ReadHashes): Promise<WorkingFile> {
  if (!s.repoPath || !s.location) throw new KnowledgeError("NOT_AVAILABLE", `the knowledge repository is ${s.state}`);
  const abs = resolveInClone(s.repoPath, rel);
  const exists = fs.existsSync(abs);
  if (exists && !fs.statSync(abs).isFile()) throw new KnowledgeError("BAD_PATH", `'${rel}' is not a file`);
  if (exists && fs.statSync(abs).size > MAX_WRITE_BYTES) throw new KnowledgeError("FILE_TOO_LARGE", `'${rel}' is larger than ${MAX_WRITE_BYTES} bytes`);
  const hash = fileHash(abs);
  reads.set(rel, hash);
  const dirty = await dirtyPaths(s);
  return { path: rel, exists, ...(exists ? { content: fs.readFileSync(abs, "utf8") } : {}), hash, uncommitted: dirty.has(rel) };
}

export type ChangeOp = { action: "write"; path: string; content: string } | { action: "move"; path: string; to: string } | { action: "delete"; path: string };

export interface ChangeResult {
  branch: string;
  action: ChangeOp["action"];
  path: string;
  to?: string;
  /** Validation warnings for the changed files. */
  warnings: KnowledgeIssue[];
}

/**
 * Writes, moves or deletes one file. Refuses: the default branch or a detached HEAD, paths outside
 * the allowed layout, symlinks, a file with uncommitted changes that this client did not read in
 * its current state, a change that adds validation errors, and a retired ID.
 */
export async function applyChange(
  s: KnowledgeStatus,
  op: ChangeOp,
  reads: ReadHashes,
  opts: { retired?: ReadonlySet<string>; check?: (rel: string, content: string | Buffer) => void } = {},
): Promise<ChangeResult> {
  const approvedRetired = opts.retired ?? new Set<string>();
  const { repoPath, branch } = assertWritable(s);
  const touched = op.action === "move" ? [op.path, op.to] : [op.path];
  for (const p of touched) {
    const problem = pathProblem(p);
    if (problem) throw new KnowledgeError("PATH_NOT_ALLOWED", `${p}: ${problem}`);
  }
  const abs = touched.map((p) => resolveInClone(repoPath, p));
  if (op.action === "write" && Buffer.byteLength(op.content) > MAX_WRITE_BYTES) throw new KnowledgeError("FILE_TOO_LARGE", `the content is larger than ${MAX_WRITE_BYTES} bytes`);
  if (op.action !== "write" && !fs.existsSync(abs[0]!)) throw new KnowledgeError("NOT_FOUND", `'${op.path}' does not exist in the working tree`);
  if (op.action === "move" && fs.existsSync(abs[1]!)) throw new KnowledgeError("EXISTS", `'${op.to}' already exists`);
  if (op.action === "write") opts.check?.(op.path, op.content);
  if (op.action === "move") opts.check?.(op.to, fs.readFileSync(abs[0]!));

  // The user's own edits: a file with uncommitted changes is changed only after it was read as it is now.
  const dirty = await dirtyPaths(s);
  for (let i = 0; i < touched.length; i++) {
    const p = touched[i]!;
    if (dirty.has(p) && reads.get(p) !== fileHash(abs[i]!))
      throw new KnowledgeError("UNREAD_CHANGES", `'${p}' has uncommitted changes that you have not read in their current state. Read it with knowledge_read (path) and merge your change into it.`);
  }

  // Validate the working tree with the change applied in memory: refuse new errors.
  const { tree: before, validation: vBefore } = validateWorkingTree(repoPath);
  const after = applyToTree(before, op);
  const vAfter = validateTree(after);
  const known = new Set(vBefore.errors.map(issueKey));
  const added = vAfter.errors.filter((e) => !known.has(issueKey(e)));
  if (added.length) throw new KnowledgeError("INVALID", `the change adds validation errors: ${added.slice(0, 5).map(formatIssue).join("; ")}`);
  const target = op.action === "move" ? op.to : op.path;
  const rule = vAfter.rules.find((r) => r.path === target);
  if (rule && approvedRetired.has(rule.frontmatter.id)) throw new KnowledgeError("RETIRED_ID", `the ID ${rule.frontmatter.id} is retired and cannot be used again`);

  if (op.action === "write") {
    fs.mkdirSync(path.dirname(abs[0]!), { recursive: true });
    fs.writeFileSync(abs[0]!, op.content);
  } else if (op.action === "move") {
    fs.mkdirSync(path.dirname(abs[1]!), { recursive: true });
    fs.renameSync(abs[0]!, abs[1]!);
  } else fs.rmSync(abs[0]!);
  touched.forEach((p, i) => reads.set(p, fileHash(abs[i]!)));
  // The next write or review starts from this tree: keep its validation.
  const stamp = loadWorkingTree(repoPath).stamp;
  if (stamp) validated.set(repoPath, { stamp, validation: vAfter });

  return {
    branch,
    action: op.action,
    path: op.path,
    ...(op.action === "move" ? { to: op.to } : {}),
    warnings: vAfter.warnings.filter((w) => w.file !== undefined && touched.includes(w.file)),
  };
}

/** The last validation of each working tree, by stamp: validation takes most of the time of a write. */
const validated = new Map<string, { stamp: string; validation: ValidationResult }>();

/** Loads and validates a working tree; the validation is reused while no file changes. */
export function validateWorkingTree(repoPath: string): { tree: KnowledgeTree; validation: ValidationResult } {
  const tree = loadWorkingTree(repoPath);
  const hit = validated.get(repoPath);
  if (hit && hit.stamp === tree.stamp) return { tree, validation: hit.validation };
  const validation = validateTree(tree);
  if (tree.stamp) validated.set(repoPath, { stamp: tree.stamp, validation });
  return { tree, validation };
}

function applyToTree(t: KnowledgeTree, op: ChangeOp): KnowledgeTree {
  const entries = t.entries.filter((e) => e.path !== op.path && (op.action !== "move" || e.path !== op.to));
  const text = new Map(t.text);
  text.delete(op.path);
  if (op.action === "write") {
    entries.push({ path: op.path, kind: "file", size: Buffer.byteLength(op.content) });
    if (isTextPath(op.path)) text.set(op.path, op.content);
  } else if (op.action === "move") {
    const old = t.entries.find((e) => e.path === op.path)!;
    entries.push({ ...old, path: op.to });
    const c = t.text.get(op.path);
    text.delete(op.to);
    if (c !== undefined && isTextPath(op.to)) text.set(op.to, c);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, text };
}

const issueKey = (e: KnowledgeIssue) => `${e.code}\0${e.file ?? ""}\0${e.message}`;
export const formatIssue = (e: KnowledgeIssue) => `${e.file ?? ""}${e.line ? `:${e.line}` : ""} ${e.code}: ${e.message}`.trim();

async function dirtyPaths(s: KnowledgeStatus): Promise<Set<string>> {
  const w = await workingTree(s, Number.MAX_SAFE_INTEGER);
  const out = new Set<string>();
  for (const c of w?.changes ?? []) {
    out.add(c.path);
    if (c.from) out.add(c.from);
  }
  return out;
}

export interface FileChange {
  path: string;
  change: "added" | "modified" | "deleted";
}

export interface RuleChange {
  id: string;
  path: string;
  change: "added" | "modified" | "deleted" | "moved";
  from?: string;
  title: string;
}

export interface AffectedRule {
  id: string;
  /** The changed rule that this rule links to, and the relation type. */
  links: { to: string; type: string }[];
}

export interface Review {
  branch?: string;
  writable: boolean;
  validation: { ok: boolean; errors: string[]; warnings: string[] };
  /** Files that differ from the approved revision (committed on the branch or not). */
  files: FileChange[];
  rules: RuleChange[];
  /** Unchanged rules that link to a changed rule (reverse references), in the working tree or the approved revision. */
  affected: AffectedRule[];
  /** Text diff of tracked files against the approved revision, clipped. New untracked files are listed in `files`. */
  diff: string;
  diffTruncated?: true;
}

export interface RevisionFiles {
  revision: string;
  tree: KnowledgeTree;
  validation: ValidationResult;
  index: KnowledgeIndex;
}

/**
 * Validates the working tree and compares it with `base`: the branch point on the approved branch
 * (the approved revision when the branch is up to date). Reverse references come from the working
 * tree, the base and the approved revision.
 */
export async function reviewChanges(s: KnowledgeStatus, approved: RevisionFiles, base: RevisionFiles = approved, maxDiff = 20_000): Promise<Review> {
  if (!s.repoPath || !s.revision) throw new KnowledgeError("NOT_AVAILABLE", `the knowledge repository is ${s.state}`);
  const wt = await workingTree(s, 0);
  const { tree, validation: v } = validateWorkingTree(s.repoPath);
  const index = buildIndex(v);

  const files: FileChange[] = [];
  const mine = new Map(tree.entries.map((e) => [e.path, e]));
  const theirs = new Map(base.tree.entries.map((e) => [e.path, e]));
  for (const [p, e] of mine) {
    const o = theirs.get(p);
    if (!o) files.push({ path: p, change: "added" });
    else if (isTextPath(p) ? tree.text.get(p) !== base.tree.text.get(p) : e.size !== o.size || e.kind !== o.kind) files.push({ path: p, change: "modified" });
  }
  for (const p of theirs.keys()) if (!mine.has(p)) files.push({ path: p, change: "deleted" });
  files.sort((a, b) => (a.path < b.path ? -1 : 1));

  const rules: RuleChange[] = [];
  const oldById = new Map(base.validation.rules.map((r) => [r.frontmatter.id, r]));
  const newById = new Map(v.rules.map((r) => [r.frontmatter.id, r]));
  for (const [id, r] of newById) {
    const o = oldById.get(id);
    if (!o) rules.push({ id, path: r.path, change: "added", title: r.frontmatter.title });
    else if (o.path !== r.path) rules.push({ id, path: r.path, change: "moved", from: o.path, title: r.frontmatter.title });
    else if (tree.text.get(r.path) !== base.tree.text.get(o.path)) rules.push({ id, path: r.path, change: "modified", title: r.frontmatter.title });
  }
  for (const [id, o] of oldById) if (!newById.has(id)) rules.push({ id, path: o.path, change: "deleted", title: o.frontmatter.title });
  rules.sort((a, b) => (a.id < b.id ? -1 : 1));

  const changed = new Set(rules.map((r) => r.id));
  const links = new Map<string, Map<string, string>>();
  for (const idx of [index, base.index, approved.index])
    for (const id of changed)
      for (const ref of idx.rules[id]?.referencedBy ?? []) {
        if (changed.has(ref.id)) continue;
        const m = links.get(ref.id) ?? new Map<string, string>();
        m.set(`${id}\0${ref.type}`, ref.type);
        links.set(ref.id, m);
      }
  const affected: AffectedRule[] = [...links.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([id, m]) => ({ id, links: [...m.keys()].sort().map((k) => ({ to: k.split("\0")[0]!, type: m.get(k)! })) }));

  const tracked = (await git(s.repoPath, ["diff", "--no-color", "--no-ext-diff", base.revision, "--"])).stdout;
  // `git diff` does not show untracked files: a new rule is untracked until the user adds it.
  const shown = new Set([...tracked.matchAll(/^diff --git a\/.* b\/(.*)$/gm)].map((m) => m[1]));
  const d = tracked + files.filter((f) => f.change === "added" && !shown.has(f.path)).map((f) => addedFileDiff(f.path, tree.text.get(f.path))).join("");
  return {
    ...(s.branch ? { branch: s.branch } : {}),
    writable: wt?.writable ?? false,
    validation: { ok: v.ok, errors: v.errors.slice(0, 20).map(formatIssue), warnings: v.warnings.slice(0, 20).map(formatIssue) },
    files,
    rules,
    affected,
    diff: d.length > maxDiff ? d.slice(0, maxDiff) : d,
    ...(d.length > maxDiff ? { diffTruncated: true as const } : {}),
  };
}

/** A unified diff that adds a whole file, for a file that `git diff` does not show (untracked). */
export function addedFileDiff(rel: string, text: string | undefined): string {
  const head = `diff --git a/${rel} b/${rel}\nnew file\n`;
  if (text === undefined) return `${head}Binary file ${rel} added\n`;
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  const body = text === "" ? "" : `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n${text.endsWith("\n") ? "" : "\\ No newline at end of file\n"}`;
  return `${head}--- /dev/null\n+++ b/${rel}\n${body}`;
}
