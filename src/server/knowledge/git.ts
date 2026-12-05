import { execFile } from "node:child_process";

/**
 * Read-only Git access for the knowledge repository (docs/knowledge-decisions.md KD8).
 * No shell; only the listed subcommands; `fetch` is the only one that contacts the remote.
 * Branch, checkout, commit, push and merge cannot be run through this module.
 */
const ALLOWED = new Set(["rev-parse", "symbolic-ref", "fetch", "ls-tree", "cat-file", "status", "diff", "log", "merge-base", "config"]);

export class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitResult {
  stdout: string;
  code: number;
}

export interface GitOptions {
  timeoutMs?: number;
  /** Exit codes other than 0 that are an answer, not a failure (e.g. 1 for "not found"). */
  okCodes?: number[];
  maxBuffer?: number;
}

export function assertAllowed(args: readonly string[]): void {
  const sub = args[0];
  if (!sub || !ALLOWED.has(sub)) throw new GitError(`git ${sub ?? "(none)"} is not allowed`, null, "");
  if (sub === "config" && !(args[1] === "--get" && args.length === 3)) throw new GitError("only 'git config --get <key>' is allowed", null, "");
  // Reading a symbolic ref takes one name; setting one takes two.
  if (sub === "symbolic-ref" && args.slice(1).filter((a) => !a.startsWith("-")).length !== 1) throw new GitError("symbolic-ref may only read a reference", null, "");
  if (sub === "symbolic-ref" && args.includes("-d")) throw new GitError("symbolic-ref may only read a reference", null, "");
}

export function git(cwd: string, args: readonly string[], opts: GitOptions = {}): Promise<GitResult> {
  assertAllowed(args);
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        timeout: opts.timeoutMs ?? 20_000,
        maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? ((err as unknown as { code: number }).code) : null) : 0;
        if (!err || (code !== null && opts.okCodes?.includes(code))) return resolve({ stdout: String(stdout), code: code ?? 0 });
        const killed = (err as { killed?: boolean }).killed;
        reject(new GitError(killed ? `git ${args[0]} timed out` : `git ${args[0]} failed: ${String(stderr).trim().split("\n")[0] || err.message}`, code, String(stderr)));
      },
    );
  });
}
