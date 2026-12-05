import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { createFakeKnowledgeRepo, type FakeKnowledgeRepo } from "../helpers/fakeKnowledgeRepo.js";

/**
 * First use with an empty knowledge repository, end to end on fake repositories (plan 003 §15).
 * The test acts as the user (branches, commits, pushes), as the reviewer (amends and merges) and as
 * the agent (tool calls). No agent and no real repository take part.
 */
const UX = "applications/shop/ui-standards/tables/UX-TABLE-001.md";
const BR = "applications/shop/business-rules/orders/BR-001.md";
const uxRule =
  "---\nid: UX-TABLE-001\ntitle: Tables sort by the first column\napplication: shop\nkind: ui-standard\nscope: tables\ntags: [sorting]\n---\n\nA data table is sorted by its first column in ascending order.\n";
const brRule =
  "---\nid: BR-001\ntitle: Orders sort newest first\napplication: shop\nkind: business\nscope: orders\ntags: [sorting]\nrelated:\n  - id: UX-TABLE-001\n    type: exception_to\n    reason: Users look for their latest order first.\n---\n\nThe order table is sorted by the order date, newest first.\n";
const GLOSSARY_ROW = "| Order | A confirmed purchase by a customer. | purchase | orders |\n";

describe("knowledge base first use, end to end", () => {
  let repo: FakeKnowledgeRepo;
  let app: App;
  let c: TestClient;
  const runs: string[] = [];
  beforeAll(async () => {
    repo = createFakeKnowledgeRepo();
    app = await startTestApp(testConfig({ knowledge: { repoPath: repo.clone, application: "shop" } }));
    c = await connectClient(app, { run: false });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    repo.cleanup();
  });

  it("1. bootstraps an empty repository on the user's branch, safely and repeatably", async () => {
    expect(await c.call("knowledge_status")).toMatchObject({ state: "empty", rules: 0, branch: "main", writable: false });
    expect(await c.call("knowledge_write", { action: "bootstrap", authorized: true })).toMatchObject({ status: "ERROR", code: "DEFAULT_BRANCH" });
    // The user creates the knowledge branch.
    repo.run(repo.clone, "checkout", "-q", "-b", "knowledge/first-rules");
    expect(await c.call("knowledge_write", { action: "bootstrap" })).toMatchObject({ code: "NOT_AUTHORIZED" });
    const b = await c.call("knowledge_write", { action: "bootstrap", authorized: true });
    expect(b).toMatchObject({ status: "OK", branch: "knowledge/first-rules", kept: ["README.md"] });
    expect(b.created).toEqual(expect.arrayContaining(["CONTRIBUTING.md", "glossary.md", "retired-ids.yaml"]));
    expect(fs.readFileSync(path.join(repo.clone, "README.md"), "utf8")).toBe("# Knowledge\n");
    // Again: nothing new, nothing overwritten, history unchanged.
    expect((await c.call("knowledge_write", { action: "bootstrap", authorized: true })).created).toEqual([]);
    expect(repo.run(repo.clone, "log", "--format=%s").trim()).toBe("baseline");
  });

  it("2. runs tests in two suites without knowledge, and the human selects them", async () => {
    for (const [suite, defect] of [
      ["Checkout", "The order table shows the oldest order first."],
      ["Admin tables", "The product table is not sorted."],
    ] as const) {
      const r = await c.call("test_run_start", { name: `${suite} run`, suite, mode: "autonomous", task: `Check the ${suite.toLowerCase()} tables.` });
      expect(r.status).toBe("OK");
      runs.push(r.run);
      await c.call("test_run_event", { run: r.run, type: "plan", plan: "# Plan\n\nCheck the table order.", cases: [{ id: "TC-01", title: "Table order" }] });
      await c.call("test_run_event", { run: r.run, type: "case_start", caseId: "TC-01" });
      await c.call("test_run_event", { run: r.run, type: "defect", caseId: "TC-01", summary: defect, expected: "sorted", actual: "unsorted" });
      app.runs.addNote(r.run, "Confirmed: tables sort by the first column; orders are the exception, newest first.", "lead");
      expect(app.runs.store.get(r.run).knowledge).toMatchObject({ state: "empty" });
    }
    const events = runs.map((r) => app.runs.store.events(r).length);
    for (const r of runs) expect((await fetch(`${app.url}api/runs/${r}/knowledge-extraction`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ include: true }) })).status).toBe(200);
    // Selecting starts nothing.
    expect(runs.map((r) => app.runs.store.events(r).length)).toEqual(events);
  });

  it("3. extraction: reads the evidence and the empty base, then writes the agreed rules", async () => {
    const list = await c.call("knowledge_evidence", {});
    expect(list.runs.map((r: { id: string }) => r.id).sort()).toEqual([...runs].sort());
    for (const r of runs) {
      const ev = await c.call("knowledge_evidence", { run: r });
      expect(ev.items.map((i: { type: string }) => i.type)).toEqual(["defect", "note"]);
    }
    expect((await c.call("knowledge_search", { query: "table sort" })).total).toBe(0);
    expect((await c.call("knowledge_read", { glossary: true })).entries).toEqual([]);

    // The bootstrap files are uncommitted: the agent reads the glossary before it changes it.
    const glossary = "glossary.md";
    expect(await c.call("knowledge_write", { action: "write", path: glossary, content: "x" })).toMatchObject({ code: "UNREAD_CHANGES" });
    const g = (await c.call("knowledge_read", { path: glossary })).file;
    expect(g.uncommitted).toBe(true);
    expect(await c.call("knowledge_write", { action: "write", path: glossary, content: g.content + GLOSSARY_ROW })).toMatchObject({ status: "OK" });
    // An exception that names a rule that does not exist yet is refused; the general rule comes first.
    expect(await c.call("knowledge_write", { action: "write", path: BR, content: brRule })).toMatchObject({ code: "INVALID" });
    expect(await c.call("knowledge_write", { action: "write", path: UX, content: uxRule })).toMatchObject({ status: "OK" });
    expect(await c.call("knowledge_write", { action: "write", path: BR, content: brRule })).toMatchObject({ status: "OK" });

    const r = await c.call("knowledge_review", { learned: ["Tables sort by the first column.", "Orders sort newest first, as an exception."], why: ["The test lead confirmed both rules."] });
    expect(r).toMatchObject({ status: "OK", branch: "knowledge/first-rules", validation: { ok: true } });
    expect(r.rules.map((x: { id: string; change: string }) => `${x.id} ${x.change}`)).toEqual(["BR-001 added", "UX-TABLE-001 added"]);
    expect(r.prDescription).toContain("- BR-001 Orders sort newest first: added");
    expect(r.prDescription).toContain("- glossary.md added.");
    for (const id of runs) expect(r.prDescription + r.diff).not.toContain(id);
  });

  it("4. the user commits and pushes; the reviewer amends the branch and merges it", async () => {
    repo.commitAndPush("Add the first table rules");
    const committed = repo.run(repo.clone, "ls-tree", "-r", "--name-only", "HEAD").trim().split("\n");
    expect(committed.every((f) => /^(README\.md|CONTRIBUTING\.md|glossary\.md|retired-ids\.yaml|schemas\/|tooling\/|applications\/shop\/(business-rules|ui-standards)\/)/.test(f))).toBe(true);
    // git grep exits 1 when nothing matches: no run IDs, local folders or screenshots are committed.
    let grep: { status?: number; stdout?: string } = {};
    try {
      grep = { status: 0, stdout: repo.run(repo.clone, "grep", "-I", "-l", "-E", `${runs.join("|")}|${app.config.artifactRoot}|${app.config.dataDir}|screenshots/`, "HEAD") };
    } catch (e) {
      grep = e as typeof grep;
    }
    expect(grep).toMatchObject({ status: 1, stdout: "" });

    const reviewer = path.join(repo.root, "reviewer");
    repo.run(repo.root, "clone", "-q", repo.remote, reviewer);
    repo.run(reviewer, "checkout", "-q", "knowledge/first-rules");
    repo.write(UX, uxRule.replace("in ascending order", "in ascending order by default"), reviewer);
    repo.commitAndPush("Review: clarify the default order", reviewer);
    repo.run(reviewer, "checkout", "-q", "main");
    repo.run(reviewer, "merge", "-q", "--no-ff", "-m", "Merge knowledge/first-rules", "knowledge/first-rules");
    repo.run(reviewer, "push", "-q", "origin", "main");
    // Local evidence stays.
    for (const r of runs) expect(fs.existsSync(app.runs.store.runDir(r))).toBe(true);
  });

  it("5. another team member retrieves the approved rules in the next task", async () => {
    const mate = path.join(repo.root, "mate");
    repo.run(repo.root, "clone", "-q", repo.remote, mate);
    const merged = repo.run(mate, "rev-parse", "origin/main").trim();
    const app2 = await startTestApp(testConfig({ knowledge: { repoPath: mate, application: "shop" } }));
    const d = await connectClient(app2);
    try {
      expect(await d.call("knowledge_status")).toMatchObject({ state: "ready", rules: 2, revision: merged.slice(0, 12), branch: "main" });
      const s = await d.call("knowledge_search", { query: "order table sorted" });
      expect(s.results.map((x: { id: string }) => x.id)).toContain("BR-001");
      const br = await d.call("knowledge_read", { id: "BR-001" });
      expect(br.rule.related).toEqual([{ id: "UX-TABLE-001", type: "exception_to", reason: "Users look for their latest order first." }]);
      expect(br.linked[0]).toMatchObject({ id: "UX-TABLE-001", body: expect.stringContaining("ascending order by default") });
      expect((await d.call("knowledge_read", { glossary: true, term: "purchase" })).entries).toEqual([{ term: "Order", definition: "A confirmed purchase by a customer.", aliases: ["purchase"], scope: "orders" }]);

      await d.call("test_run_event", { run: d.run, type: "plan", plan: "# Plan", cases: [{ id: "TC-01", title: "Order table order", rules: ["BR-001"] }] });
      expect(app2.runs.store.get(d.run).knowledge).toEqual({ revision: merged, state: "ready" });
      // The mate's server never saw the first computer's runs.
      expect(app2.runs.store.listRuns().map((r) => r.id)).not.toContain(runs[0]);
    } finally {
      await d.close();
      await app2.shutdown();
    }
  });
});
