import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootstrapKnowledge } from "../../src/server/knowledge/bootstrap.js";
import { KnowledgeError } from "../../src/server/knowledge/errors.js";
import { resolveInClone } from "../../src/server/knowledge/guard.js";
import { loadWorkingTree } from "../../src/server/knowledge/tree.js";
import { validateTree } from "../../src/server/knowledge/validate.js";
import { createFakeKnowledgeRepo, type FakeKnowledgeRepo } from "../helpers/fakeKnowledgeRepo.js";

const TEMPLATES = path.resolve(__dirname, "../../resources/knowledge-bootstrap");
const ALL = loadWorkingTree(TEMPLATES).entries.map((e) => e.path);
const repos: FakeKnowledgeRepo[] = [];
const fake = (o?: { initialCommit?: boolean }) => {
  const r = createFakeKnowledgeRepo(o);
  repos.push(r);
  return r;
};
afterEach(() => {
  while (repos.length) repos.pop()!.cleanup();
});
const cfg = (repoPath: string) => ({ repoPath, remote: "origin" });
const refused = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(KnowledgeError);
  expect((e as KnowledgeError).code).toBe(code);
};
const commits = (r: FakeKnowledgeRepo) => r.run(r.clone, "rev-list", "--all", "--count").trim();

describe("knowledge bootstrap", () => {
  it("creates the missing files on a branch, keeps existing files and never commits", async () => {
    const r = fake();
    r.run(r.clone, "checkout", "-q", "-b", "kb/bootstrap");
    const before = commits(r);
    const readme = fs.readFileSync(path.join(r.clone, "README.md"), "utf8");
    const res = await bootstrapKnowledge(cfg(r.clone), TEMPLATES, { authorized: true });
    expect(res.branch).toBe("kb/bootstrap");
    expect(res.kept).toEqual(["README.md"]);
    expect(res.created).toEqual(ALL.filter((p) => p !== "README.md"));
    expect(fs.readFileSync(path.join(r.clone, "README.md"), "utf8")).toBe(readme);
    expect(commits(r)).toBe(before);
    expect(r.run(r.clone, "symbolic-ref", "--short", "HEAD").trim()).toBe("kb/bootstrap");
    expect(r.run(r.clone, "status", "--porcelain").split("\n").filter(Boolean).length).toBeGreaterThan(0);
    expect(validateTree(loadWorkingTree(r.clone)).ok).toBe(true);
  });

  it("is idempotent and keeps the user's edits", async () => {
    const r = fake();
    r.run(r.clone, "checkout", "-q", "-b", "kb/bootstrap");
    await bootstrapKnowledge(cfg(r.clone), TEMPLATES, { authorized: true });
    fs.appendFileSync(path.join(r.clone, "glossary.md"), "| Order | A purchase. |  | orders |\n");
    const glossary = fs.readFileSync(path.join(r.clone, "glossary.md"), "utf8");
    const again = await bootstrapKnowledge(cfg(r.clone), TEMPLATES, { authorized: true });
    expect(again.created).toEqual([]);
    expect(again.kept).toEqual(ALL);
    expect(fs.readFileSync(path.join(r.clone, "glossary.md"), "utf8")).toBe(glossary);
  });

  it("refuses without authorization and writes nothing", async () => {
    const r = fake();
    r.run(r.clone, "checkout", "-q", "-b", "kb/bootstrap");
    await refused(bootstrapKnowledge(cfg(r.clone), TEMPLATES, { authorized: false }), "NOT_AUTHORIZED");
    expect(r.run(r.clone, "status", "--porcelain")).toBe("");
  });

  it("refuses on the default branch and on a detached HEAD", async () => {
    const r = fake();
    await refused(bootstrapKnowledge(cfg(r.clone), TEMPLATES, { authorized: true }), "DEFAULT_BRANCH");
    r.run(r.clone, "checkout", "-q", "--detach");
    await refused(bootstrapKnowledge(cfg(r.clone), TEMPLATES, { authorized: true }), "DETACHED_HEAD");
    expect(r.run(r.clone, "status", "--porcelain")).toBe("");
  });

  it("stops when the remote has no default branch", async () => {
    const r = fake({ initialCommit: false });
    r.run(r.clone, "checkout", "-q", "-b", "kb/bootstrap");
    await refused(bootstrapKnowledge(cfg(r.clone), TEMPLATES, { authorized: true }), "NO_DEFAULT_BRANCH");
  });

  it("refuses when no clone is configured", async () => {
    await refused(bootstrapKnowledge({ remote: "origin" }, TEMPLATES, { authorized: true }), "NOT_AVAILABLE");
  });

  it("refuses to write through a symbolic link", async () => {
    const r = fake();
    r.run(r.clone, "checkout", "-q", "-b", "kb/bootstrap");
    const outside = path.join(r.root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(r.clone, "tooling"));
    await refused(bootstrapKnowledge(cfg(r.clone), TEMPLATES, { authorized: true }), "SYMLINK");
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.existsSync(path.join(r.clone, "glossary.md"))).toBe(false);
  });
});

describe("clone paths", () => {
  it.each(["", "/etc/passwd", "../x", "a/../../x", "a//b", "C:/x", "a\\b", ".git/config", ".GIT/hooks/x"])("refuses '%s'", (p) => {
    expect(() => resolveInClone("/repo", p)).toThrow(KnowledgeError);
  });
  it("resolves a normal path", () => {
    expect(resolveInClone("/repo", "applications/shop/a.md")).toBe(path.join("/repo", "applications", "shop", "a.md"));
  });
});
