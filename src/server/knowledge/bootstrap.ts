import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/index.js";
import { KnowledgeError } from "./errors.js";
import { assertWritable, resolveInClone } from "./guard.js";
import { knowledgeStatus } from "./status.js";
import { loadWorkingTree } from "./tree.js";

export interface BootstrapResult {
  branch: string;
  /** Files written; the user reviews and commits them. */
  created: string[];
  /** Files that already existed and were not changed. */
  kept: string[];
}

/**
 * Creates the missing skeleton files in the user's clone (plan §4). Never overwrites, never commits,
 * and runs only with explicit authorization, on a checked-out branch that is not the default branch.
 */
export async function bootstrapKnowledge(cfg: AppConfig["knowledge"], templatesDir: string, opts: { authorized: boolean }): Promise<BootstrapResult> {
  const status = await knowledgeStatus(cfg, { fetch: true });
  const { repoPath, branch } = assertWritable(status);
  if (opts.authorized !== true) throw new KnowledgeError("NOT_AUTHORIZED", "bootstrap needs the user's explicit authorization");
  const templates = loadWorkingTree(templatesDir).entries.filter((e) => e.kind === "file");
  const created: string[] = [];
  const kept: string[] = [];
  // Check every target before writing anything.
  const targets = templates.map((t) => ({ rel: t.path, abs: resolveInClone(repoPath, t.path) }));
  for (const t of targets) {
    if (fs.existsSync(t.abs) || isDanglingLink(t.abs)) {
      kept.push(t.rel);
      continue;
    }
    fs.mkdirSync(path.dirname(t.abs), { recursive: true });
    fs.copyFileSync(path.join(templatesDir, ...t.rel.split("/")), t.abs, fs.constants.COPYFILE_EXCL);
    created.push(t.rel);
  }
  return { branch, created, kept };
}

function isDanglingLink(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
