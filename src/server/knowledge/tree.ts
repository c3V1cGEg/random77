import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * A snapshot of a knowledge repository's files, from the working tree or from one Git revision.
 * Paths are repository-relative with `/` separators. Text is loaded for Markdown and YAML files only.
 */
export interface TreeEntry {
  path: string;
  kind: "file" | "symlink" | "other";
  size: number;
}

export interface KnowledgeTree {
  entries: TreeEntry[];
  text: Map<string, string>;
  /** Working trees only: a hash of every path, size and modification time. Equal stamps mean equal content. */
  stamp?: string;
}

/** Text files larger than this are not loaded; the validator reports them. */
export const MAX_TEXT_BYTES = 256 * 1024;

export function isTextPath(p: string): boolean {
  return /\.(md|ya?ml)$/i.test(p);
}

/** Builds a tree from plain data (tests and Git revisions). */
export function treeFromFiles(files: Record<string, string>, extra: TreeEntry[] = []): KnowledgeTree {
  const entries: TreeEntry[] = Object.entries(files).map(([p, c]) => ({ path: p, kind: "file" as const, size: Buffer.byteLength(c) }));
  entries.push(...extra);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, text: new Map(Object.entries(files).filter(([p]) => isTextPath(p))) };
}

/**
 * Reads a working tree without following symlinks. The `.git` folder at the root is skipped.
 * `skip` names further root-level entries to leave out (for example an ignored local folder).
 */
export function loadWorkingTree(root: string, skip: string[] = []): KnowledgeTree {
  const entries: TreeEntry[] = [];
  const text = new Map<string, string>();
  const stamp = createHash("sha256");
  const walk = (dir: string, rel: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!rel && (name === ".git" || skip.includes(name))) continue;
      const abs = path.join(dir, name);
      const p = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(abs);
      stamp.update(`${p}\0${st.size}\0${st.mtimeMs}\0${st.mode}\n`);
      if (st.isSymbolicLink()) entries.push({ path: p, kind: "symlink", size: 0 });
      else if (st.isDirectory()) walk(abs, p);
      else if (st.isFile()) {
        entries.push({ path: p, kind: "file", size: st.size });
        if (isTextPath(p) && st.size <= MAX_TEXT_BYTES) text.set(p, fs.readFileSync(abs, "utf8"));
      } else entries.push({ path: p, kind: "other", size: 0 });
    }
  };
  walk(root, "");
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, text, stamp: stamp.digest("hex") };
}
