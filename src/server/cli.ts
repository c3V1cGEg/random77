#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { KnowledgeIssue } from "../shared/knowledge.js";
import { buildIndex, serializeIndex } from "./knowledge/indexer.js";
import { loadWorkingTree } from "./knowledge/tree.js";
import { validateTree } from "./knowledge/validate.js";

/** `browser-testing` command line for the knowledge repository's CI (docs/knowledge-decisions.md KD11). */

const USAGE = `Usage:
  browser-testing knowledge validate [<repository folder>] [--json]
  browser-testing knowledge index [<repository folder>] [--out <file>]

validate  Checks the knowledge repository. Exit code 1 if it finds an error.
index     Writes the search index (JSON) to stdout or to --out. Exit code 1 if validation finds an error.
The default folder is the current folder. Warnings do not change the exit code.
`;

export interface CliIo {
  out(s: string): void;
  err(s: string): void;
  cwd: string;
}

const fmt = (kind: string, i: KnowledgeIssue) => `${i.file ?? "(repository)"}${i.line ? `:${i.line}` : ""}: ${kind} ${i.code}: ${i.message}${i.field ? ` (${i.field})` : ""}\n`;

export function runCli(argv: string[], io: CliIo): number {
  const args = [...argv];
  const flag = (name: string) => {
    const i = args.indexOf(name);
    if (i < 0) return false;
    args.splice(i, 1);
    return true;
  };
  const option = (name: string): string | undefined | null => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v && !v.startsWith("--") ? v : null;
  };
  if (flag("--help") || flag("-h")) {
    io.out(USAGE);
    return 0;
  }
  const json = flag("--json");
  const out = option("--out");
  const [group, command, dir, ...rest] = args;
  if (group !== "knowledge" || (command !== "validate" && command !== "index") || rest.length || out === null || args.some((a) => a.startsWith("--")) || (out !== undefined && command !== "index")) {
    io.err(USAGE);
    return 2;
  }
  const root = path.resolve(io.cwd, dir ?? ".");
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    io.err(`folder not found: ${root}\n`);
    return 2;
  }
  const result = validateTree(loadWorkingTree(root));
  if (command === "validate") {
    if (json) io.out(`${JSON.stringify({ ok: result.ok, rules: result.rules.length, errors: result.errors, warnings: result.warnings }, null, 2)}\n`);
    else {
      for (const e of result.errors) io.out(fmt("error", e));
      for (const w of result.warnings) io.out(fmt("warning", w));
      io.out(`${result.rules.length} rules, ${result.errors.length} errors, ${result.warnings.length} warnings\n`);
    }
  } else {
    const text = serializeIndex(buildIndex(result));
    if (out) fs.writeFileSync(path.resolve(io.cwd, out), text);
    else io.out(text);
    for (const e of result.errors) io.err(fmt("error", e));
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(path.resolve(process.argv[1]))) {
  process.exitCode = runCli(process.argv.slice(2), { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), cwd: process.cwd() });
}
