import fs from "node:fs";
import path from "node:path";
import { KnowledgeError } from "./errors.js";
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
