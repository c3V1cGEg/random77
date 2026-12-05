import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/server/config/index.js";
import { assertAllowed, GitError } from "../../src/server/knowledge/git.js";
import { knowledgeStatus } from "../../src/server/knowledge/status.js";
import { createFakeKnowledgeRepo, type FakeKnowledgeRepo } from "../helpers/fakeKnowledgeRepo.js";

const repos: FakeKnowledgeRepo[] = [];
const fake = (o?: { initialCommit?: boolean }) => {
  const r = createFakeKnowledgeRepo(o);
  repos.push(r);
  return r;
};
afterEach(() => {
  while (repos.length) repos.pop()!.cleanup();
});
const cfg = (k: Record<string, unknown>) => ({ remote: "origin", ...k }) as Parameters<typeof knowledgeStatus>[0];

describe("knowledge configuration", () => {
  it("defaults to no repository and resolves a relative path against the config folder", () => {
    expect(parseConfig({}, "/base").knowledge).toEqual({ remote: "origin" });
    expect(parseConfig({ knowledge: { repoPath: "kb" } }, "/base").knowledge.repoPath).toBe(path.resolve("/base", "kb"));
  });
  it("refuses unknown keys and bad names", () => {
    expect(() => parseConfig({ knowledge: { repo: "x" } }, "/b")).toThrow();
    expect(() => parseConfig({ knowledge: { remote: "a b" } }, "/b")).toThrow();
    expect(() => parseConfig({ knowledge: { application: "Bad App" } }, "/b")).toThrow();
  });
});

describe("git boundaries", () => {
  it.each([["commit"], ["push"], ["checkout"], ["branch"], ["merge"], ["init"], ["clone"], ["reset"]])("refuses git %s", (sub) => {
    expect(() => assertAllowed([sub])).toThrow(GitError);
  });
  it("allows only reading config and symbolic refs", () => {
    expect(() => assertAllowed(["config", "--get", "remote.origin.url"])).not.toThrow();
    expect(() => assertAllowed(["config", "user.name", "x"])).toThrow(GitError);
    expect(() => assertAllowed(["symbolic-ref", "-q", "HEAD"])).not.toThrow();
    expect(() => assertAllowed(["symbolic-ref", "HEAD", "refs/heads/x"])).toThrow(GitError);
    expect(() => assertAllowed(["symbolic-ref", "-d", "HEAD"])).toThrow(GitError);
  });
});

describe("knowledge status", () => {
  it("is unavailable without a path or a folder", async () => {
    expect((await knowledgeStatus(cfg({}))).state).toBe("unavailable");
    expect((await knowledgeStatus(cfg({ repoPath: path.join(os.tmpdir(), "bt-missing-kb-x") }))).state).toBe("unavailable");
  });

  it("is not-a-clone for a plain folder, a subfolder of a clone, or a missing remote", async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "bt-plain-"));
    try {
      expect((await knowledgeStatus(cfg({ repoPath: plain }))).state).toBe("not-a-clone");
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
    const r = fake();
    fs.mkdirSync(path.join(r.clone, "applications"));
    expect((await knowledgeStatus(cfg({ repoPath: path.join(r.clone, "applications") }))).state).toBe("not-a-clone");
    const s = await knowledgeStatus(cfg({ repoPath: r.clone, remote: "upstream" }));
    expect(s.state).toBe("not-a-clone");
    expect(s.reason).toContain("upstream");
  });

  it("is no-default-branch when the remote has no commit", async () => {
    const r = fake({ initialCommit: false });
    const s = await knowledgeStatus(cfg({ repoPath: r.clone }), { fetch: true });
    expect(s.state).toBe("no-default-branch");
    expect(s.reason).toContain("origin/main");
  });

  it("is empty with zero rules, and ready once a rule is on the default branch", async () => {
    const r = fake();
    let s = await knowledgeStatus(cfg({ repoPath: r.clone }));
    expect(s).toMatchObject({ state: "empty", branch: "main", ruleFiles: 0, location: { defaultBranch: "main", approvedRef: "origin/main" } });
    r.write("applications/shop/README.md", "# Shop\n");
    r.commitAndPush("app readme");
    expect((await knowledgeStatus(cfg({ repoPath: r.clone }))).state).toBe("empty");
    r.write("applications/shop/rules/orders.md", "---\nid: BR-001\n---\n");
    r.commitAndPush("rule");
    s = await knowledgeStatus(cfg({ repoPath: r.clone }));
    expect(s).toMatchObject({ state: "ready", ruleFiles: 1 });
    expect(s.revision).toMatch(/^[0-9a-f]{40}$/);
  });

  it("ignores rules that exist only in the working tree or on the checked-out branch", async () => {
    const r = fake();
    r.run(r.clone, "checkout", "-q", "-b", "kb/new-rules");
    r.write("applications/shop/rules/a.md", "---\nid: BR-001\n---\n");
    expect((await knowledgeStatus(cfg({ repoPath: r.clone }))).state).toBe("empty");
    r.commitAndPush("on branch");
    const s = await knowledgeStatus(cfg({ repoPath: r.clone }), { fetch: true });
    expect(s).toMatchObject({ state: "empty", branch: "kb/new-rules" });
  });

  it("sees a rule merged upstream only after a fetch", async () => {
    const r = fake();
    const other = path.join(r.root, "other");
    r.run(r.root, "clone", "-q", r.remote, other);
    r.write("applications/shop/rules/a.md", "---\nid: BR-001\n---\n", other);
    r.commitAndPush("from teammate", other);
    expect((await knowledgeStatus(cfg({ repoPath: r.clone }))).state).toBe("empty");
    expect((await knowledgeStatus(cfg({ repoPath: r.clone }), { fetch: true })).state).toBe("ready");
  });

  it("reports a failed fetch with the last known revision", async () => {
    const r = fake();
    fs.rmSync(r.remote, { recursive: true, force: true });
    const s = await knowledgeStatus(cfg({ repoPath: r.clone }), { fetch: true });
    expect(s.state).toBe("fetch-failed");
    expect(s.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(s.reason).toContain("last fetched revision");
  });

  it("uses a configured default branch and reports a detached HEAD", async () => {
    const r = fake();
    r.run(r.clone, "checkout", "-q", "--detach");
    const s = await knowledgeStatus(cfg({ repoPath: r.clone, defaultBranch: "develop" }));
    expect(s.state).toBe("no-default-branch");
    expect(s.branch).toBeUndefined();
  });
});
