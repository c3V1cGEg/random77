import fs from "node:fs";
import path from "node:path";
import { KnowledgeError } from "./errors.js";
import { git } from "./git.js";
import type { KnowledgeStatus } from "./status.js";

/**
 * Checks that the server may write into the clone's working tree (docs/knowledge-decisions.md KD7):
 * a known clone with an approved default branch, and a checked-out branch that is not the default branch.
 */
export function assertWritable(s: KnowledgeStatus): { repoPath: string; branch: string } {
  if (s.state === "unavailable" || s.state === "not-a-clone") throw new KnowledgeError("NOT_AVAILABLE", `the knowledge repository is ${s.state}: ${s.reason ?? ""}`.trim());
  if (!s.revision)
    throw new KnowledgeError(
      "NO_DEFAULT_BRANCH",
      `${s.location?.approvedRef ?? "the default branch"} does not exist. A repository maintainer must create the baseline commit on the default branch first.`,
    );
  if (!s.branch) throw new KnowledgeError("DETACHED_HEAD", "the clone has a detached HEAD. Check out your knowledge branch first.");
  if (s.branch === s.location!.defaultBranch)
    throw new KnowledgeError("DEFAULT_BRANCH", `the clone is on the default branch '${s.branch}'. Create and check out a branch for the changes first.`);
  return { repoPath: s.repoPath!, branch: s.branch };
}

/**
 * Resolves a repository-relative path inside the clone. Refuses absolute paths, `..`, the `.git`
 * folder, and any existing symlink on the way (so a write cannot leave the clone).
 */
export function resolveInClone(repoPath: string, rel: string): string {
  const parts = rel.split("/");
  if (!rel || path.posix.isAbsolute(rel) || /^[a-z]:/i.test(rel) || rel.includes("\\") || parts.some((p) => p === "" || p === "." || p === ".."))
    throw new KnowledgeError("BAD_PATH", `invalid repository path '${rel}'`);
  if (parts[0]!.toLowerCase() === ".git") throw new KnowledgeError("BAD_PATH", "the .git folder cannot be written");
  let cur = repoPath;
  for (const p of parts) {
    cur = path.join(cur, p);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink()) throw new KnowledgeError("SYMLINK", `'${path.relative(repoPath, cur).split(path.sep).join("/")}' is a symbolic link`);
  }
  return path.join(repoPath, ...parts);
}

export type ChangeStatus = "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflict";

export interface WorkingTreeChange {
  path: string;
  status: ChangeStatus;
  /** Staged in the index (by the user). */
  staged: boolean;
  /** Renames: the old path. */
  from?: string;
}

export interface WorkingTreeState {
  /** Checked-out branch; undefined on a detached HEAD. */
  branch?: string;
  defaultBranch?: string;
  writable: boolean;
  /** Why the server refuses to write (code and message from assertWritable). */
  refusal?: { code: string; message: string };
  /** Uncommitted changes in the clone (the user's own or from earlier extractions), at most `max`. */
  changes: WorkingTreeChange[];
  total: number;
  /** Commits on the branch that the approved revision does not contain. */
  commitsAhead?: number;
}

const STATUS: Record<string, ChangeStatus> = { M: "modified", T: "modified", A: "added", D: "deleted", R: "renamed", C: "added", U: "conflict" };

/**
 * The checked-out branch, whether a write is allowed, and what the working tree already contains.
 * Read-only: `status` and `log` only (KD8).
 */
export async function workingTree(s: KnowledgeStatus, max = 50): Promise<WorkingTreeState | undefined> {
  if (!s.location || !s.repoPath) return undefined;
  let refusal: WorkingTreeState["refusal"];
  try {
    assertWritable(s);
  } catch (e) {
    refusal = e instanceof KnowledgeError ? { code: e.code, message: e.message } : { code: "ERROR", message: String(e) };
  }
  const out = (await git(s.repoPath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).stdout.split("\0");
  const changes: WorkingTreeChange[] = [];
  for (let i = 0; i < out.length; i++) {
    const line = out[i]!;
    if (line.length < 4) continue;
    const x = line[0]!;
    const y = line[1]!;
    const p = line.slice(3);
    if (x === "?") {
      changes.push({ path: p, status: "untracked", staged: false });
      continue;
    }
    const conflict = x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
    const code = conflict ? "U" : x !== " " ? x : y;
    const c: WorkingTreeChange = { path: p, status: STATUS[code] ?? "modified", staged: x !== " " && !conflict };
    if (x === "R" || x === "C") c.from = out[++i];
    changes.push(c);
  }
  changes.sort((a, b) => (a.path < b.path ? -1 : 1));
  let commitsAhead: number | undefined;
  if (s.revision && s.branch) {
    const log = await git(s.repoPath, ["log", "--format=%H", `${s.revision}..HEAD`]);
    commitsAhead = log.stdout.split("\n").filter(Boolean).length;
  }
  return {
    ...(s.branch ? { branch: s.branch } : {}),
    defaultBranch: s.location.defaultBranch,
    writable: !refusal,
    ...(refusal ? { refusal } : {}),
    changes: changes.slice(0, max),
    total: changes.length,
    ...(commitsAhead !== undefined ? { commitsAhead } : {}),
  };
}
