import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redact } from "../security/index.js";
import { readRevisionTree } from "./approved.js";
import { reviewChanges, type Review } from "./change.js";
import { workingTree, type WorkingTreeChange } from "./guard.js";
import { buildIndex } from "./indexer.js";
import type { Snapshot } from "./service.js";
import { validateTree } from "./validate.js";
import { KnowledgeError } from "./errors.js";
import { git } from "./git.js";

/**
 * Branch readiness (docs/knowledge-decisions.md KD9): content that may not leave the machine, the
 * upstream changes since the branch point, and a pull request description draft. The user commits,
 * pushes and opens the pull request.
 */

const IMAGE = /\.(png|jpe?g|gif|svg|webp)$/i;
const RUN_ID = /\br_[a-z0-9]{6,16}\b/;
/**
 * A path that can only be on a computer: a Windows drive path or a path below `~`. Paths that start
 * with `/` are allowed: application routes and API paths of any length are knowledge content.
 */
const LOCAL_PATH = /(?<![\w:/.~-])(?:[A-Za-z]:[\\/]|~[\\/])[^\s"'<>|()]*/;

export interface ShareableContext {
  /** Local folders whose paths must not appear (the artifact root and the data folder). */
  roots: string[];
  /** The user's home folder (default: the home folder of the server's user). */
  home?: string;
  /** Hashes of the images in the run folders (computed on demand). */
  runImageHashes: () => Set<string>;
}

const variants = (p: string) => {
  const abs = path.resolve(p);
  return [...new Set([abs, abs.split(path.sep).join("/"), abs.split(path.sep).join("\\")])].filter((x) => x.length > 3);
};
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The home folder and every path below it, in both separator styles. */
const homePath = (home: string) => {
  const v = variants(home);
  return v.length ? new RegExp(`(?:${v.map(escape).join("|")})(?![\\w.-])[^\\s"'<>|()]*`, "g") : undefined;
};

/** Throws UNSHAREABLE when a file may not be written into the knowledge repository. */
export function checkShareable(rel: string, content: string | Buffer, ctx: ShareableContext): void {
  const refuse = (why: string) => {
    throw new KnowledgeError("UNSHAREABLE", `${rel}: ${why}. Knowledge must not contain run data or local information.`);
  };
  if (IMAGE.test(rel)) {
    if (!/^applications\/[^/]+\/assets\//.test(rel)) refuse("images belong in applications/<app>/assets/");
    const hash = createHash("sha256").update(content).digest("hex");
    if (ctx.runImageHashes().has(hash)) refuse("the image is a copy of a run screenshot or evidence file");
    if (!/\.svg$/i.test(rel)) return;
  }
  const text = typeof content === "string" ? content : content.toString("utf8");
  if (redact(text) !== text) refuse("the content contains a secret (password, token, key or similar)");
  const run = RUN_ID.exec(text);
  if (run) refuse(`the content contains the run ID ${run[0]}`);
  for (const root of ctx.roots) for (const v of variants(root)) if (text.includes(v)) refuse("the content contains a path of the local run or data folder");
  const home = homePath(ctx.home ?? os.homedir());
  if (home?.test(text)) refuse("the content contains a path in the user's home folder");
  const local = LOCAL_PATH.exec(text);
  if (local) refuse(`the content contains the local path ${local[0]}`);
}

/** Hashes of all image files below `root` (the run folders). */
export function imageHashes(root: string, limit = 20_000): Set<string> {
  const out = new Set<string>();
  const walk = (dir: string) => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      if (out.size >= limit) return;
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else if (d.isFile() && IMAGE.test(d.name)) out.add(createHash("sha256").update(fs.readFileSync(p)).digest("hex"));
    }
  };
  walk(root);
  return out;
}

export interface Upstream {
  /** Commit where the branch left the approved branch. */
  base: string;
  /** Commits on the approved branch since the branch point. */
  behind: number;
  commits: string[];
  /** Files changed upstream since the branch point. */
  files: string[];
  hint?: string;
}

/** Upstream changes on the approved branch since the branch point of HEAD. */
export async function upstreamChanges(repoPath: string, revision: string, approvedRef: string): Promise<Upstream> {
  const mb = await git(repoPath, ["merge-base", "HEAD", revision], { okCodes: [0, 1] });
  const base = mb.stdout.trim() || revision;
  if (base === revision) return { base, behind: 0, commits: [], files: [] };
  const log = (await git(repoPath, ["log", "--format=%h %s", `${base}..${revision}`])).stdout.split("\n").filter(Boolean);
  const files = (await git(repoPath, ["diff", "--name-only", "-z", base, revision])).stdout.split("\0").filter(Boolean);
  return {
    base,
    behind: log.length,
    commits: log.slice(0, 20),
    files,
    hint: `${approvedRef} has ${log.length} new commit(s) since your branch started. Rebase your branch onto ${approvedRef} (or merge it) before you open the pull request, then run knowledge_review again.`,
  };
}

export interface DraftInput {
  learned?: string[];
  why?: string[];
  questions?: string[];
}

/** Removes secrets, run IDs and local paths from text the agent gives for the draft. */
const clean = (s: string) => {
  const home = homePath(os.homedir());
  const t = redact(s).replace(new RegExp(RUN_ID.source, "g"), "[run]");
  return (home ? t.replace(home, "[path]") : t).replace(new RegExp(LOCAL_PATH.source, "g"), "[path]").slice(0, 500);
};
const list = (xs: string[] | undefined, empty: string) => (xs?.length ? xs.map((x) => `- ${clean(x)}`).join("\n") : `- ${empty}`);

/** A pull request description draft for the branch (resources/skills/knowledge-extraction/references/pr-description.md). */
export function prDescription(r: Pick<Review, "rules" | "affected" | "files">, input: DraftInput = {}): string {
  const rules = r.rules.map((x) => `- ${x.id} ${clean(x.title)}: ${x.change}${x.from ? ` from ${x.from}` : ""}`);
  const affected = r.affected.map((a) => `- ${a.id}: ${a.links.map((l) => `${l.type} ${l.to}`).join(", ")}`);
  const glossary = r.files.find((f) => f.path === "glossary.md");
  return [
    "## What was learned",
    list(input.learned, "TODO: one line for each change."),
    "",
    "## Why it is a requirement",
    list(input.why, "TODO: the shareable source (task, specification, human confirmation)."),
    "",
    "## Changed rules",
    rules.length ? rules.join("\n") : "- None.",
    "",
    "## Affected rules",
    affected.length ? affected.join("\n") : "- None.",
    "",
    "## Glossary",
    glossary ? `- glossary.md ${glossary.change}.` : "- No change.",
    "",
    "## Open questions",
    list(input.questions, "None."),
    "",
  ].join("\n");
}

export interface BranchReview extends Review {
  uncommitted: string[];
  writeRefused?: string;
  upstream?: { behind: number; commits: string[]; overlapping: string[]; hint?: string };
  prDescription: string;
}

export const describeChange = (c: WorkingTreeChange) => `${c.status}${c.staged ? " (staged)" : ""}: ${c.from ? `${c.from} -> ` : ""}${c.path}`;

/**
 * The branch summary for knowledge_review and the UI: validation, changes since the branch point,
 * affected rules, uncommitted files, upstream changes and the pull request description draft.
 * Returns undefined when the repository has no approved revision.
 */
export async function branchReview(s: Snapshot, draft: DraftInput = {}): Promise<BranchReview | undefined> {
  const st = s.status;
  if (!s.tree || !s.validation || !s.index || !st.revision || !st.repoPath || !st.location) return undefined;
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
    ...r,
    uncommitted: (wt?.changes ?? []).map(describeChange),
    ...(wt?.refusal ? { writeRefused: wt.refusal.message } : {}),
    ...(upstream.behind ? { upstream: { behind: upstream.behind, commits: upstream.commits, overlapping, ...(upstream.hint ? { hint: upstream.hint } : {}) } } : {}),
    prDescription: prDescription(r, draft),
  };
}
