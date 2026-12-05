import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/index.js";
import { git, GitError } from "./git.js";

/** docs/knowledge-decisions.md KD2. `invalid` is set by validation (see the validator). */
export type KnowledgeState = "unavailable" | "not-a-clone" | "no-default-branch" | "fetch-failed" | "invalid" | "empty" | "ready";

export interface KnowledgeLocation {
  repoPath: string;
  remote: string;
  defaultBranch: string;
  /** `<remote>/<defaultBranch>`: the approved knowledge. */
  approvedRef: string;
}

export interface KnowledgeStatus {
  state: KnowledgeState;
  repoPath?: string;
  reason?: string;
  location?: KnowledgeLocation;
  /** Commit ID of the approved revision. */
  revision?: string;
  /** Checked-out branch; undefined on a detached HEAD. */
  branch?: string;
  ruleFiles?: number;
}

type KnowledgeConfig = AppConfig["knowledge"];

/** Resolves the clone and its approved branch without changing anything. */
export async function locate(cfg: KnowledgeConfig): Promise<{ status: KnowledgeStatus } | { location: KnowledgeLocation }> {
  if (!cfg.repoPath) return { status: { state: "unavailable", reason: "knowledge.repoPath is not configured" } };
  const repoPath = cfg.repoPath;
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) return { status: { state: "unavailable", repoPath, reason: `folder not found: ${repoPath}` } };
  let top: string;
  try {
    top = (await git(repoPath, ["rev-parse", "--show-toplevel"])).stdout.trim();
  } catch {
    return { status: { state: "not-a-clone", repoPath, reason: "the folder is not a Git working tree" } };
  }
  // The folder must be the clone's root, not a subfolder of another repository.
  if (fs.realpathSync(top) !== fs.realpathSync(repoPath))
    return { status: { state: "not-a-clone", repoPath, reason: `the folder is inside another repository (${top}); repoPath must be the root of the knowledge clone` } };
  const url = await git(repoPath, ["config", "--get", `remote.${cfg.remote}.url`], { okCodes: [1] });
  if (!url.stdout.trim()) return { status: { state: "not-a-clone", repoPath, reason: `the clone has no remote '${cfg.remote}'` } };
  let branch = cfg.defaultBranch;
  if (!branch) {
    const head = await git(repoPath, ["symbolic-ref", "-q", "--short", `refs/remotes/${cfg.remote}/HEAD`], { okCodes: [1, 128] });
    branch = head.code === 0 && head.stdout.trim() ? head.stdout.trim().slice(cfg.remote.length + 1) : "main";
  }
  return { location: { repoPath, remote: cfg.remote, defaultBranch: branch, approvedRef: `${cfg.remote}/${branch}` } };
}

export async function approvedRevision(loc: KnowledgeLocation): Promise<string | undefined> {
  const r = await git(loc.repoPath, ["rev-parse", "-q", "--verify", `refs/remotes/${loc.approvedRef}^{commit}`], { okCodes: [1] });
  return r.code === 0 ? r.stdout.trim() : undefined;
}

export async function currentBranch(repoPath: string): Promise<string | undefined> {
  const r = await git(repoPath, ["symbolic-ref", "-q", "--short", "HEAD"], { okCodes: [1] });
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Rule files at the approved revision: Markdown under applications/, excluding README.md. */
export async function listRuleFiles(loc: KnowledgeLocation, revision: string): Promise<string[]> {
  const r = await git(loc.repoPath, ["ls-tree", "-r", "-z", "--name-only", revision, "--", "applications"]);
  return r.stdout
    .split("\0")
    .filter((p) => p.endsWith(".md") && path.posix.basename(p) !== "README.md");
}

/**
 * The knowledge state. `fetch: true` first updates the approved branch from the remote; a failed
 * fetch is reported as `fetch-failed` with the last known revision, never silently ignored.
 */
export async function knowledgeStatus(cfg: KnowledgeConfig, opts: { fetch?: boolean } = {}): Promise<KnowledgeStatus> {
  const found = await locate(cfg);
  if ("status" in found) return found.status;
  const loc = found.location;
  let fetchError: string | undefined;
  if (opts.fetch) {
    try {
      await git(loc.repoPath, ["fetch", "--quiet", "--no-tags", "--prune", loc.remote], { timeoutMs: 60_000 });
    } catch (e) {
      fetchError = e instanceof GitError ? e.message : String(e);
    }
  }
  const branch = await currentBranch(loc.repoPath);
  const revision = await approvedRevision(loc);
  const base = { repoPath: loc.repoPath, location: loc, ...(branch ? { branch } : {}) };
  if (!revision)
    return { ...base, state: fetchError ? "fetch-failed" : "no-default-branch", reason: fetchError ?? `${loc.approvedRef} does not exist; a maintainer must create the baseline commit` };
  const ruleFiles = (await listRuleFiles(loc, revision)).length;
  if (fetchError) return { ...base, state: "fetch-failed", reason: `${fetchError}; showing the last fetched revision`, revision, ruleFiles };
  return { ...base, state: ruleFiles ? "ready" : "empty", revision, ruleFiles };
}

/** One line for the startup output. */
export function describeKnowledgeStatus(s: KnowledgeStatus): string {
  const parts = [s.repoPath, s.location && s.revision ? `${s.location.approvedRef} ${s.revision.slice(0, 7)}` : undefined, s.ruleFiles !== undefined ? `${s.ruleFiles} rule files` : undefined, s.reason];
  const detail = parts.filter(Boolean).join("; ");
  return detail ? `${s.state} (${detail})` : s.state;
}
