import { git, gitBytes } from "./git.js";
import { buildIndex, type KnowledgeIndex } from "./indexer.js";
import { knowledgeStatus, type KnowledgeLocation, type KnowledgeStatus } from "./status.js";
import { isTextPath, MAX_TEXT_BYTES, type KnowledgeTree, type TreeEntry } from "./tree.js";
import { validateTree, type ValidationResult } from "./validate.js";
import type { AppConfig } from "../config/index.js";

/**
 * Reads the files of one commit without a checkout (docs/knowledge-decisions.md KD5). The working
 * tree, the checked-out branch and other branches are never read.
 */
export async function readRevisionTree(repoPath: string, revision: string): Promise<KnowledgeTree> {
  if (!/^[0-9a-f]{40,64}$/.test(revision)) throw new Error("expected a full commit ID");
  const out = (await git(repoPath, ["ls-tree", "-r", "-z", "-l", "--full-tree", revision])).stdout;
  const entries: TreeEntry[] = [];
  const blobs: { path: string; oid: string }[] = [];
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    // "<mode> <type> <oid> <size>\t<path>"
    const tab = rec.indexOf("\t");
    const [mode, type, oid, size] = rec.slice(0, tab).trim().split(/\s+/) as [string, string, string, string];
    const p = rec.slice(tab + 1);
    if (type === "blob" && mode === "120000") entries.push({ path: p, kind: "symlink", size: 0 });
    else if (type === "blob") {
      const n = Number(size);
      entries.push({ path: p, kind: "file", size: n });
      if (isTextPath(p) && n <= MAX_TEXT_BYTES) blobs.push({ path: p, oid });
    } else entries.push({ path: p, kind: "other", size: 0 });
  }
  const text = new Map<string, string>();
  if (blobs.length) {
    const buf = await gitBytes(repoPath, ["cat-file", "--batch"], blobs.map((b) => `${b.oid}\n`).join(""));
    let pos = 0;
    for (const b of blobs) {
      const nl = buf.indexOf(10, pos);
      const header = buf.subarray(pos, nl).toString();
      const size = Number(header.split(" ")[2]);
      if (!header.startsWith(b.oid) || !Number.isFinite(size)) throw new Error(`unexpected cat-file output for ${b.path}`);
      text.set(b.path, buf.subarray(nl + 1, nl + 1 + size).toString("utf8"));
      pos = nl + 1 + size + 1;
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, text };
}

export interface ApprovedKnowledge {
  status: KnowledgeStatus;
  location?: KnowledgeLocation;
  validation?: ValidationResult;
  index?: KnowledgeIndex;
}

/**
 * The approved knowledge: status, validation and index of `<remote>/<defaultBranch>`. A failed fetch
 * keeps the state `fetch-failed` with the last fetched revision; an invalid revision is `invalid`.
 */
export async function loadApproved(cfg: AppConfig["knowledge"], opts: { fetch?: boolean } = {}): Promise<ApprovedKnowledge> {
  const status = await knowledgeStatus(cfg, opts);
  if (!status.revision || !status.location) return { status };
  const tree = await readRevisionTree(status.location.repoPath, status.revision);
  const validation = validateTree(tree);
  const index = buildIndex(validation, status.revision);
  const ruleFiles = index.ruleCount;
  let state = status.state;
  if (state !== "fetch-failed") state = !validation.ok ? "invalid" : ruleFiles ? "ready" : "empty";
  const reason = state === "invalid" ? `${validation.errors.length} validation errors at ${status.revision.slice(0, 7)}` : status.reason;
  return { status: { ...status, state, ruleFiles, ...(reason ? { reason } : {}) }, location: status.location, validation, index };
}
