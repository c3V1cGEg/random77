import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadApproved, readRevisionTree } from "../../src/server/knowledge/approved.js";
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
const cfg = (repoPath: string) => ({ repoPath, remote: "origin" });
const rule = (id: string, body = "Text.") => `---\nid: ${id}\ntitle: T ${id}\napplication: shop\nkind: business\nscope: orders\n---\n\n${body}\n`;
const RULE = "applications/shop/business-rules/BR-001.md";

/** A clone with one approved rule on origin/main and the user on a branch. */
function approvedRepo(): FakeKnowledgeRepo {
  const r = fake();
  r.write(RULE, rule("BR-001", "Approved text."));
  r.write("glossary.md", "| Term | Definition | Aliases | Scope |\n|---|---|---|---|\n");
  r.commitAndPush("approved rule");
  r.run(r.clone, "checkout", "-q", "-b", "kb/work");
  return r;
}

describe("approved knowledge", () => {
  it("reads the approved revision, not a dirty working tree", async () => {
    const r = approvedRepo();
    r.write(RULE, rule("BR-001", "Uncommitted edit."));
    r.write("applications/shop/business-rules/BR-002.md", rule("BR-002"));
    const k = await loadApproved(cfg(r.clone));
    expect(k.status).toMatchObject({ state: "ready", ruleFiles: 1, branch: "kb/work" });
    expect(Object.keys(k.index!.rules)).toEqual(["BR-001"]);
    expect(k.index!.rules["BR-001"]!.summary).toBe("Approved text.");
  });

  it("does not read commits on the checked-out branch or on unmerged remote branches", async () => {
    const r = approvedRepo();
    r.write("applications/shop/business-rules/BR-002.md", rule("BR-002"));
    r.commitAndPush("on the branch");
    const k = await loadApproved(cfg(r.clone), { fetch: true });
    expect(Object.keys(k.index!.rules)).toEqual(["BR-001"]);
    expect(r.run(r.clone, "branch", "-r")).toContain("origin/kb/work");
  });

  it("reads a rule after it is merged and fetched", async () => {
    const r = approvedRepo();
    const other = path.join(r.root, "reviewer");
    r.run(r.root, "clone", "-q", r.remote, other);
    r.write("applications/shop/business-rules/BR-002.md", rule("BR-002"), other);
    r.commitAndPush("merged", other);
    expect(Object.keys((await loadApproved(cfg(r.clone))).index!.rules)).toEqual(["BR-001"]);
    expect(Object.keys((await loadApproved(cfg(r.clone), { fetch: true })).index!.rules)).toEqual(["BR-001", "BR-002"]);
  });

  it("reports a failed fetch with the last fetched revision", async () => {
    const r = approvedRepo();
    const rev = r.run(r.clone, "rev-parse", "origin/main").trim();
    fs.rmSync(r.remote, { recursive: true, force: true });
    const k = await loadApproved(cfg(r.clone), { fetch: true });
    expect(k.status.state).toBe("fetch-failed");
    expect(k.status.revision).toBe(rev);
    expect(k.index!.ruleCount).toBe(1);
  });

  it("is invalid when the approved revision fails validation", async () => {
    const r = fake();
    r.write("applications/shop/a.md", rule("BR-001"));
    r.write("applications/shop/b.md", rule("BR-001"));
    r.commitAndPush("duplicate");
    const k = await loadApproved(cfg(r.clone));
    expect(k.status.state).toBe("invalid");
    expect(k.validation!.errors.map((e) => e.code)).toEqual(["DUPLICATE_ID"]);
    expect(k.index!.ruleCount).toBe(1);
  });

  it("is empty for a baseline without rules and passes through unavailable", async () => {
    const r = fake();
    expect((await loadApproved(cfg(r.clone))).status.state).toBe("empty");
    expect(await loadApproved({ remote: "origin" })).toEqual({ status: { state: "unavailable", reason: "knowledge.repoPath is not configured" } });
  });
});

describe("revision tree", () => {
  it("lists symlinks and reads text with special file names", async () => {
    const r = fake();
    r.write("applications/shop/ä b.md", rule("BR-001"));
    fs.symlinkSync("../../README.md", path.join(r.clone, "applications/shop/link.md"));
    r.commitAndPush("odd files");
    const rev = r.run(r.clone, "rev-parse", "HEAD").trim();
    const t = await readRevisionTree(r.clone, rev);
    expect(t.entries.map((e) => [e.path, e.kind])).toEqual([
      ["README.md", "file"],
      ["applications/shop/link.md", "symlink"],
      ["applications/shop/ä b.md", "file"],
    ]);
    expect(t.text.get("applications/shop/ä b.md")).toContain("BR-001");
    expect(t.text.has("applications/shop/link.md")).toBe(false);
  });

  it("refuses a revision that is not a full commit ID", async () => {
    const r = fake();
    await expect(readRevisionTree(r.clone, "HEAD")).rejects.toThrow("full commit ID");
  });
});
