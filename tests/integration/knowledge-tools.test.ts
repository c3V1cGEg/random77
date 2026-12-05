import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { createFakeKnowledgeRepo, type FakeKnowledgeRepo } from "../helpers/fakeKnowledgeRepo.js";

const FIXTURE = path.resolve(import.meta.dirname, "../fixtures/knowledge/valid");
const rule = (id: string, title: string, related: string[] = [], body = "Text.") =>
  `---\nid: ${id}\ntitle: ${title}\napplication: shop\nkind: business\nscope: orders\ntags: [checkout]\n` +
  (related.length ? `related:\n${related.map((r) => `  - id: ${r}\n    type: relates_to\n`).join("")}` : "") +
  `---\n\n${body}\n`;

async function withApp(repo: FakeKnowledgeRepo | undefined, fn: (c: TestClient, app: App) => Promise<void>): Promise<void> {
  const app = await startTestApp(testConfig(repo ? { knowledge: { repoPath: repo.clone, application: "shop" } } : {}));
  const c = await connectClient(app, { run: false });
  try {
    await fn(c, app);
  } finally {
    await c.close();
    await app.shutdown();
  }
}

describe("knowledge tools", () => {
  let repo: FakeKnowledgeRepo;
  beforeAll(() => {
    repo = createFakeKnowledgeRepo();
    fs.cpSync(FIXTURE, repo.clone, { recursive: true });
    // A cycle: BR-010 -> BR-011 -> BR-012 -> BR-010.
    repo.write("applications/shop/business-rules/orders/BR-010.md", rule("BR-010", "Discount applies once", ["BR-011"], "A discount code applies once per order."));
    repo.write("applications/shop/business-rules/orders/BR-011.md", rule("BR-011", "Discount total", ["BR-012"]));
    repo.write("applications/shop/business-rules/orders/BR-012.md", rule("BR-012", "Discount refund", ["BR-010"]));
    repo.commitAndPush("approved rules");
    repo.run(repo.clone, "checkout", "-q", "-b", "kb/work");
  });
  afterAll(() => repo.cleanup());

  it("report the state, search and read with cycles", async () => {
    await withApp(repo, async (c, app) => {
      const st = await c.call("knowledge_status");
      expect(st).toMatchObject({ status: "OK", state: "ready", rules: 5, approved: "origin/main", branch: "kb/work", application: "shop" });
      expect(st.revision).toMatch(/^[0-9a-f]{12}$/);
      expect(st).toMatchObject({ writable: true, uncommitted: [] });
      fs.writeFileSync(path.join(repo.clone, "draft.md"), "x\n");
      expect(await c.call("knowledge_status")).toMatchObject({ uncommitted: ["untracked: draft.md"] });
      fs.rmSync(path.join(repo.clone, "draft.md"));
      expect(fs.readdirSync(path.join(app.config.dataDir, "knowledge"))).toEqual([expect.stringMatching(/^index-[0-9a-f]{40}\.json$/)]);

      const s = await c.call("knowledge_search", { query: "discount code" });
      // Any word matches; only BR-010 has both words ("A discount code applies once").
      expect(s).toMatchObject({ status: "OK", state: "ready", total: 3, allWords: 1 });
      expect((await c.call("knowledge_search", { query: "discount" })).allWords).toBeUndefined();
      expect(s.results[0].id).toBe("BR-010");
      expect(s.results.map((r: { id: string }) => r.id).sort()).toEqual(["BR-010", "BR-011", "BR-012"]);
      expect((await c.call("knowledge_search", { prefix: "UX-" })).results.map((r: { id: string }) => r.id)).toEqual(["UX-TABLE-003"]);
      expect((await c.call("knowledge_search", { kind: "ui-standard" })).total).toBe(1);
      expect((await c.call("knowledge_search", { tags: ["checkout"], limit: 2 })).results).toHaveLength(2);
      expect((await c.call("knowledge_search", { id: "BR-001" })).total).toBe(1);
      expect((await c.call("knowledge_search", { application: "other" })).total).toBe(0);
      expect((await c.call("knowledge_search", { query: "purchase" })).glossary).toEqual([expect.objectContaining({ term: "Order" })]);

      const r = await c.call("knowledge_read", { id: "BR-010", depth: 3 });
      expect(r).toMatchObject({ status: "OK", rule: { id: "BR-010", title: "Discount applies once", body: "A discount code applies once per order." } });
      expect(r.rule.body).not.toContain("---");
      const ids = r.linked.map((l: { id: string }) => l.id);
      expect(ids.sort()).toEqual(["BR-011", "BR-012"]);
      expect(new Set(ids).size).toBe(ids.length);
      expect((await c.call("knowledge_read", { id: "BR-010", depth: 0 })).linked).toEqual([]);
      expect((await c.call("knowledge_read", { id: "BR-001" })).linked).toEqual([expect.objectContaining({ id: "UX-TABLE-003", via: "BR-001 relates_to UX-TABLE-003", depth: 1 })]);
      expect((await c.call("knowledge_read", { id: "UX-TABLE-003" })).linked).toEqual([expect.objectContaining({ id: "BR-001", via: "BR-001 relates_to UX-TABLE-003" })]);
      expect(await c.call("knowledge_read", { id: "BR-000" })).toMatchObject({ status: "ERROR", error: expect.stringContaining("retired; read BR-001") });
      expect(await c.call("knowledge_read", { id: "BR-999" })).toMatchObject({ status: "ERROR", error: expect.stringContaining("no approved rule") });
      expect((await c.call("knowledge_read", { glossary: true, term: "cust" })).entries).toEqual([expect.objectContaining({ term: "Customer" })]);
    });
  });

  it("return an explicit zero-rule result for an empty knowledge base", async () => {
    const empty = createFakeKnowledgeRepo();
    try {
      await withApp(empty, async (c) => {
        expect(await c.call("knowledge_status")).toMatchObject({ status: "OK", state: "empty", rules: 0, note: expect.stringContaining("zero approved rules") });
        expect(await c.call("knowledge_search", { query: "order" })).toMatchObject({ status: "OK", state: "empty", rules: 0, total: 0, results: [] });
      });
    } finally {
      empty.cleanup();
    }
  });

  it("report the unavailable state when no repository is configured", async () => {
    await withApp(undefined, async (c) => {
      const st = await c.call("knowledge_status");
      expect(st).toMatchObject({ status: "OK", state: "unavailable", note: expect.stringContaining("not available") });
      expect(st.revision).toBeUndefined();
      expect(await c.call("knowledge_search", { query: "order" })).toMatchObject({ status: "OK", state: "unavailable", total: 0, results: [] });
      expect(await c.call("knowledge_read", { id: "BR-001" })).toMatchObject({ status: "ERROR", state: "unavailable" });
    });
  });

  it("are in the optional knowledge toolset", async () => {
    await withApp(undefined, async (_c, app) => {
      const c = await connectClient(app, { run: false, toolsets: false });
      const names = async () => (await c.client.listTools()).tools.map((t) => t.name);
      expect(await names()).not.toContain("knowledge_search");
      await c.call("tools_enable", { toolsets: ["knowledge"] });
      expect(await names()).toEqual(expect.arrayContaining(["knowledge_status", "knowledge_search", "knowledge_read"]));
      await c.close();
    });
  });
});
