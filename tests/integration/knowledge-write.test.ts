import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { createFakeKnowledgeRepo, type FakeKnowledgeRepo } from "../helpers/fakeKnowledgeRepo.js";

const FIXTURE = path.resolve(import.meta.dirname, "../fixtures/knowledge/valid");
const DIR = "applications/shop/business-rules/orders";
const rule = (id: string, title: string, related: string[] = [], body = "Text.") =>
  `---\nid: ${id}\ntitle: ${title}\napplication: shop\nkind: business\nscope: orders\n` +
  (related.length ? `related:\n${related.map((r) => `  - id: ${r}\n    type: relates_to\n`).join("")}` : "") +
  `---\n\n${body}\n`;

describe("knowledge change tools", () => {
  let repo: FakeKnowledgeRepo;
  let app: App;
  let c: TestClient;
  let other: TestClient;
  const file = (rel: string) => path.join(repo.clone, rel);
  const read = (rel: string) => fs.readFileSync(file(rel), "utf8");
  beforeAll(async () => {
    repo = createFakeKnowledgeRepo();
    fs.cpSync(FIXTURE, repo.clone, { recursive: true });
    repo.write(`${DIR}/BR-010.md`, rule("BR-010", "Discount applies once", ["BR-011"]));
    repo.write(`${DIR}/BR-011.md`, rule("BR-011", "Discount total"));
    repo.write(`${DIR}/BR-012.md`, rule("BR-012", "Discount refund"));
    repo.commitAndPush("approved rules");
    app = await startTestApp(testConfig({ knowledge: { repoPath: repo.clone, application: "shop" } }));
    c = await connectClient(app, { run: false });
    other = await connectClient(app, { run: false });
  });
  afterAll(async () => {
    await c.close();
    await other.close();
    await app.shutdown();
    repo.cleanup();
  });

  it("refuse to write on the default branch", async () => {
    const r = await c.call("knowledge_write", { action: "write", path: `${DIR}/BR-020.md`, content: rule("BR-020", "New") });
    expect(r).toMatchObject({ status: "ERROR", code: "DEFAULT_BRANCH" });
    expect(fs.existsSync(file(`${DIR}/BR-020.md`))).toBe(false);
    repo.run(repo.clone, "checkout", "-q", "-b", "knowledge/discounts");
  });

  it("refuse bad paths, invalid changes and retired IDs", async () => {
    for (const p of ["../outside.md", ".git/config", "notes.txt", "applications/shop/x/../../README.md"])
      expect(await c.call("knowledge_write", { action: "write", path: p, content: "x\n" }), p).toMatchObject({ status: "ERROR" });
    const invalid = await c.call("knowledge_write", { action: "write", path: `${DIR}/BR-020.md`, content: "---\nid: BR-020\n---\n\nNo title.\n" });
    expect(invalid).toMatchObject({ status: "ERROR", code: "INVALID" });
    const dangling = await c.call("knowledge_write", { action: "write", path: `${DIR}/BR-020.md`, content: rule("BR-020", "Links", ["BR-999"]) });
    expect(dangling).toMatchObject({ status: "ERROR", code: "INVALID" });
    const retired = await c.call("knowledge_write", { action: "write", path: `${DIR}/BR-000.md`, content: rule("BR-000", "Old") });
    expect(retired).toMatchObject({ status: "ERROR" });
    expect(retired.error).toMatch(/retired/);
    expect(fs.existsSync(file(`${DIR}/BR-020.md`))).toBe(false);
    expect(fs.existsSync(file(`${DIR}/BR-000.md`))).toBe(false);
    // Bootstrap needs the user's authorization.
    expect(await c.call("knowledge_write", { action: "bootstrap" })).toMatchObject({ status: "ERROR", code: "NOT_AUTHORIZED" });
  });

  it("refuse a write over unread user edits and keep the user's edits", async () => {
    // The user edits one rule and adds a draft; neither is committed.
    fs.appendFileSync(file(`${DIR}/BR-012.md`), "User sentence.\n");
    fs.writeFileSync(file("applications/shop/README.md"), "# Shop (user draft)\n");
    const userReadme = read("applications/shop/README.md");

    const blind = await c.call("knowledge_write", { action: "write", path: `${DIR}/BR-012.md`, content: rule("BR-012", "Discount refund", [], "Agent text.") });
    expect(blind).toMatchObject({ status: "ERROR", code: "UNREAD_CHANGES" });
    expect(read(`${DIR}/BR-012.md`)).toContain("User sentence.");
    expect(await c.call("knowledge_write", { action: "delete", path: `${DIR}/BR-012.md` })).toMatchObject({ code: "UNREAD_CHANGES" });

    const seen = await c.call("knowledge_read", { path: `${DIR}/BR-012.md` });
    expect(seen.file).toMatchObject({ exists: true, uncommitted: true });
    expect(seen.file.content).toContain("User sentence.");
    // Another client did not read it.
    expect(await other.call("knowledge_write", { action: "write", path: `${DIR}/BR-012.md`, content: "x" })).toMatchObject({ code: "UNREAD_CHANGES" });
    // The user edits again after the read: the read is stale.
    fs.appendFileSync(file(`${DIR}/BR-012.md`), "Second user sentence.\n");
    expect(await c.call("knowledge_write", { action: "write", path: `${DIR}/BR-012.md`, content: "x" })).toMatchObject({ code: "UNREAD_CHANGES" });
    const again = (await c.call("knowledge_read", { path: `${DIR}/BR-012.md` })).file.content as string;
    const merged = `${again}Agent sentence.\n`;
    expect(await c.call("knowledge_write", { action: "write", path: `${DIR}/BR-012.md`, content: merged })).toMatchObject({ status: "OK", branch: "knowledge/discounts" });
    expect(read(`${DIR}/BR-012.md`)).toBe(merged);

    // Clean files need no read; the user's other edit stays as it is.
    const w = await c.call("knowledge_write", { action: "write", path: `${DIR}/BR-011.md`, content: rule("BR-011", "Discount total", [], "The total shows the discount.") });
    expect(w).toMatchObject({ status: "OK", action: "write" });
    expect(await c.call("knowledge_write", { action: "write", path: `${DIR}/BR-020.md`, content: rule("BR-020", "Discount label", ["BR-011"]) })).toMatchObject({ status: "OK" });
    expect(read("applications/shop/README.md")).toBe(userReadme);
    expect(repo.run(repo.clone, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("knowledge/discounts");
    expect(repo.run(repo.clone, "log", "--format=%s", "-1").trim()).toBe("approved rules");
  });

  it("move a file and list the changed and affected rules", async () => {
    expect(await c.call("knowledge_write", { action: "move", path: `${DIR}/BR-020.md`, to: "applications/shop/business-rules/labels/BR-020.md" })).toMatchObject({ status: "OK", to: "applications/shop/business-rules/labels/BR-020.md" });
    expect(fs.existsSync(file(`${DIR}/BR-020.md`))).toBe(false);
    const r = await c.call("knowledge_review");
    expect(r).toMatchObject({ status: "OK", branch: "knowledge/discounts", writable: true, validation: { ok: true } });
    expect(r.rules).toEqual([
      { id: "BR-011", path: `${DIR}/BR-011.md`, change: "modified", title: "Discount total" },
      { id: "BR-012", path: `${DIR}/BR-012.md`, change: "modified", title: "Discount refund" },
      { id: "BR-020", path: "applications/shop/business-rules/labels/BR-020.md", change: "added", title: "Discount label" },
    ]);
    // BR-010 links to the changed BR-011; BR-020 is itself changed.
    expect(r.affected).toEqual([{ id: "BR-010", links: [{ to: "BR-011", type: "relates_to" }] }]);
    expect(r.files).toEqual(
      expect.arrayContaining([
        { path: "applications/shop/README.md", change: "modified" },
        { path: "applications/shop/business-rules/labels/BR-020.md", change: "added" },
      ]),
    );
    expect(r.diff).toContain("+The total shows the discount.");
    expect(r.diff).toContain("+Agent sentence.");
    // The new file is untracked; the diff still shows its content.
    expect(r.diff).toContain("diff --git a/applications/shop/business-rules/labels/BR-020.md b/applications/shop/business-rules/labels/BR-020.md\nnew file\n--- /dev/null\n+++ b/applications/shop/business-rules/labels/BR-020.md\n@@ -0,0 +1,");
    expect(r.diff).toContain("+id: BR-020");
  });
});
