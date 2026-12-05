import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addedFileDiff, validateWorkingTree } from "../../src/server/knowledge/change.js";
import { assertWritable, workingTree } from "../../src/server/knowledge/guard.js";
import { knowledgeStatus } from "../../src/server/knowledge/status.js";
import { createFakeKnowledgeRepo, type FakeKnowledgeRepo } from "../helpers/fakeKnowledgeRepo.js";

const repos: FakeKnowledgeRepo[] = [];
const fake = () => {
  const r = createFakeKnowledgeRepo();
  repos.push(r);
  return r;
};
afterEach(() => {
  while (repos.length) repos.pop()!.cleanup();
});
const cfg = (repoPath: string) => ({ remote: "origin", repoPath }) as Parameters<typeof knowledgeStatus>[0];
const code = (fn: () => unknown) => {
  try {
    fn();
    return "no error";
  } catch (e) {
    return (e as { code?: string }).code;
  }
};
/** Branches, HEAD, reflogs and the index: everything a history- or branch-changing command touches. */
const gitState = (r: FakeKnowledgeRepo) => ({
  refs: r.run(r.clone, "for-each-ref", "--format=%(refname) %(objectname)"),
  head: fs.readFileSync(path.join(r.clone, ".git", "HEAD"), "utf8"),
  reflog: r.run(r.clone, "reflog", "--all"),
  index: fs.readFileSync(path.join(r.clone, ".git", "index")).toString("hex"),
  stash: r.run(r.clone, "stash", "list"),
});

describe("working-tree guard", () => {
  it("refuses to write on the default branch", async () => {
    const r = fake();
    const s = await knowledgeStatus(cfg(r.clone));
    expect(code(() => assertWritable(s))).toBe("DEFAULT_BRANCH");
    const w = (await workingTree(s))!;
    expect(w).toMatchObject({ branch: "main", defaultBranch: "main", writable: false, refusal: { code: "DEFAULT_BRANCH" }, total: 0 });
  });

  it("refuses to write on a detached HEAD", async () => {
    const r = fake();
    r.run(r.clone, "checkout", "-q", "--detach");
    const s = await knowledgeStatus(cfg(r.clone));
    expect(code(() => assertWritable(s))).toBe("DETACHED_HEAD");
    const w = (await workingTree(s))!;
    expect(w.branch).toBeUndefined();
    expect(w.refusal?.code).toBe("DETACHED_HEAD");
  });

  it("refuses without an approved default branch, and reports nothing for a missing clone", async () => {
    const r = createFakeKnowledgeRepo({ initialCommit: false });
    repos.push(r);
    expect(code(() => assertWritable({ state: "no-default-branch", repoPath: r.clone, location: { repoPath: r.clone, remote: "origin", defaultBranch: "main", approvedRef: "origin/main" } }))).toBe("NO_DEFAULT_BRANCH");
    expect(await workingTree(await knowledgeStatus({ remote: "origin" } as Parameters<typeof knowledgeStatus>[0]))).toBeUndefined();
  });

  it("allows a knowledge branch and shows what the working tree already contains", async () => {
    const r = fake();
    r.write("applications/shop/BR-001.md", "rule\n");
    r.write("old.md", "old\n");
    r.commitAndPush("approved");
    r.run(r.clone, "checkout", "-q", "-b", "knowledge/totals");
    r.write("applications/shop/BR-002.md", "earlier extraction\n");
    r.commitAndPush("earlier extraction");
    r.write("README.md", "# Knowledge (edited by the user)\n");
    r.write("applications/shop/BR-003.md", "staged\n");
    r.run(r.clone, "add", "applications/shop/BR-003.md");
    r.write("notes/draft.md", "untracked\n");
    fs.rmSync(path.join(r.clone, "applications/shop/BR-001.md"));
    r.run(r.clone, "mv", "old.md", "renamed.md");
    const s = await knowledgeStatus(cfg(r.clone), { fetch: true });
    expect(assertWritable(s)).toEqual({ repoPath: r.clone, branch: "knowledge/totals" });
    const w = (await workingTree(s))!;
    expect(w).toMatchObject({ branch: "knowledge/totals", writable: true, total: 5, commitsAhead: 1 });
    expect(w.refusal).toBeUndefined();
    expect(w.changes).toEqual([
      { path: "README.md", status: "modified", staged: false },
      { path: "applications/shop/BR-001.md", status: "deleted", staged: false },
      { path: "applications/shop/BR-003.md", status: "added", staged: true },
      { path: "notes/draft.md", status: "untracked", staged: false },
      { path: "renamed.md", status: "renamed", staged: true, from: "old.md" },
    ]);
    expect((await workingTree(s, 2))!.changes).toHaveLength(2);
  });

  it("runs no Git command that changes branches, history or the index", async () => {
    const r = fake();
    r.run(r.clone, "checkout", "-q", "-b", "knowledge/x");
    r.write("README.md", "# changed\n");
    r.write("new.md", "new\n");
    const before = gitState(r);
    const files = fs.readFileSync(path.join(r.clone, "README.md"), "utf8");
    for (const fetch of [false, true]) await workingTree(await knowledgeStatus(cfg(r.clone), { fetch }));
    expect(gitState(r)).toEqual(before);
    expect(fs.readFileSync(path.join(r.clone, "README.md"), "utf8")).toBe(files);
    // The knowledge modules start Git only through the guarded wrapper in git.ts.
    const dir = path.resolve("src/server/knowledge");
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts") && x !== "git.ts"))
      expect(fs.readFileSync(path.join(dir, f), "utf8"), f).not.toMatch(/child_process/);
  });
});

describe("addedFileDiff", () => {
  it("shows a whole new file, binary files and a missing final newline", () => {
    expect(addedFileDiff("a.md", "x\ny\n")).toBe("diff --git a/a.md b/a.md\nnew file\n--- /dev/null\n+++ b/a.md\n@@ -0,0 +1,2 @@\n+x\n+y\n");
    expect(addedFileDiff("a.md", "x")).toBe("diff --git a/a.md b/a.md\nnew file\n--- /dev/null\n+++ b/a.md\n@@ -0,0 +1,1 @@\n+x\n\\ No newline at end of file\n");
    expect(addedFileDiff("a.md", "")).toBe("diff --git a/a.md b/a.md\nnew file\n--- /dev/null\n+++ b/a.md\n");
    expect(addedFileDiff("applications/s/assets/a.png", undefined)).toBe("diff --git a/applications/s/assets/a.png b/applications/s/assets/a.png\nnew file\nBinary file applications/s/assets/a.png added\n");
  });
});

describe("validateWorkingTree", () => {
  it("reuses the validation while no file changes, and validates again after a change", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-kv-"));
    try {
      fs.writeFileSync(path.join(dir, "README.md"), "# KB\n");
      const a = validateWorkingTree(dir);
      expect(validateWorkingTree(dir).validation).toBe(a.validation);
      // Same size, new content and time: validated again.
      fs.writeFileSync(path.join(dir, "README.md"), "# KX\n");
      fs.utimesSync(path.join(dir, "README.md"), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
      const b = validateWorkingTree(dir);
      expect(b.validation).not.toBe(a.validation);
      expect(b.tree.text.get("README.md")).toBe("# KX\n");
      fs.writeFileSync(path.join(dir, "glossary.md"), "x");
      expect(validateWorkingTree(dir).validation).not.toBe(b.validation);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
