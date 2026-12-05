import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Throwaway knowledge repositories in the OS temp folder: a bare repository acts as the remote and
 * a clone acts as the user's clone. Only tests run Git commands that change history.
 */
export interface FakeKnowledgeRepo {
  root: string;
  remote: string;
  clone: string;
  run(cwd: string, ...args: string[]): string;
  write(rel: string, content: string, cwd?: string): void;
  /** Commits all changes in `cwd` (the clone by default) and pushes the current branch. */
  commitAndPush(message: string, cwd?: string): void;
  cleanup(): void;
}

export function createFakeKnowledgeRepo(opts: { initialCommit?: boolean } = {}): FakeKnowledgeRepo {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bt-knowledge-"));
  const remote = path.join(root, "remote.git");
  const clone = path.join(root, "clone");
  const env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" };
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  run(root, "init", "-q", "--bare", "-b", "main", remote);
  run(root, "clone", "-q", remote, clone);
  run(clone, "checkout", "-q", "-B", "main");
  const write = (rel: string, content: string, cwd = clone) => {
    const f = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  };
  const commitAndPush = (message: string, cwd = clone) => {
    run(cwd, "add", "-A");
    run(cwd, "commit", "-q", "--allow-empty", "-m", message);
    run(cwd, "push", "-q", "-u", "origin", "HEAD");
  };
  if (opts.initialCommit !== false) {
    write("README.md", "# Knowledge\n");
    commitAndPush("baseline");
    run(clone, "remote", "set-head", "origin", "-a");
  }
  return { root, remote, clone, run, write, commitAndPush, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
