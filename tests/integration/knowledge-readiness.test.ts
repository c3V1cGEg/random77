import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { createFakeKnowledgeRepo, type FakeKnowledgeRepo } from "../helpers/fakeKnowledgeRepo.js";

const FIXTURE = path.resolve(import.meta.dirname, "../fixtures/knowledge/valid");
const DIR = "applications/shop/business-rules/orders";
const rule = (id: string, title: string, body = "Text.") => `---\nid: ${id}\ntitle: ${title}\napplication: shop\nkind: business\nscope: orders\n---\n\n${body}\n`;

describe("branch readiness", () => {
  let repo: FakeKnowledgeRepo;
  let app: App;
  let c: TestClient;
  beforeAll(async () => {
    repo = createFakeKnowledgeRepo();
    fs.cpSync(FIXTURE, repo.clone, { recursive: true });
    repo.write(`${DIR}/BR-010.md`, rule("BR-010", "Discount"));
    repo.write(`${DIR}/BR-011.md`, rule("BR-011", "Refund"));
    repo.commitAndPush("approved rules");
    repo.run(repo.clone, "checkout", "-q", "-b", "knowledge/discounts");
    app = await startTestApp(testConfig({ knowledge: { repoPath: repo.clone, application: "shop" } }));
    c = await connectClient(app);
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    repo.cleanup();
  });
  const write = (p: string, content: string) => c.call("knowledge_write", { action: "write", path: p, content });

  it("refuse run data, secrets and local paths before a write", async () => {
    const runDir = app.runs.store.runDir(c.run);
    const cases: [string, string][] = [
      [`${DIR}/BR-020.md`, rule("BR-020", "Secret", "Use password=hunter22 to log in.")],
      [`${DIR}/BR-020.md`, rule("BR-020", "Run", `Seen in run ${c.run}.`)],
      [`${DIR}/BR-020.md`, rule("BR-020", "Path", `See ${runDir}/report.md for details.`)],
      [`${DIR}/BR-020.md`, rule("BR-020", "Local", `Copied from ${os.homedir()}/notes.md.`)],
      [`${DIR}/BR-020.md`, rule("BR-020", "Drive", "Copied from C:\\Users\\tester\\notes.md.")],
    ];
    for (const [p, content] of cases) expect(await write(p, content), content).toMatchObject({ status: "ERROR", code: "UNSHAREABLE" });
    // An image outside the assets folder (the path check refuses it first).
    expect(await write("applications/shop/business-rules/total.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>")).toMatchObject({ status: "ERROR" });
    // A copy of a run screenshot.
    const shot = "<svg xmlns='http://www.w3.org/2000/svg'><rect width='1' height='1'/></svg>";
    fs.mkdirSync(path.join(runDir, "screenshots"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "screenshots", "0001.svg"), shot);
    expect(await write("applications/shop/assets/total.svg", shot)).toMatchObject({ code: "UNSHAREABLE", error: expect.stringMatching(/run screenshot/) });
    expect(fs.existsSync(path.join(repo.clone, `${DIR}/BR-020.md`))).toBe(false);
    expect(fs.existsSync(path.join(repo.clone, "applications/shop/assets/total.svg"))).toBe(false);
    // Clean content is written.
    expect(await write(`${DIR}/BR-020.md`, rule("BR-020", "Discount label", "The label shows the code. See https://shop.test/help."))).toMatchObject({ status: "OK" });
  });

  it("summarize the branch with a PR draft, and warn about upstream changes", async () => {
    // An earlier extraction, committed by the user; then an uncommitted change.
    repo.commitAndPush("Add BR-020");
    expect(await write(`${DIR}/BR-010.md`, rule("BR-010", "Discount", "A discount applies once."))).toMatchObject({ status: "OK" });

    let r = await c.call("knowledge_review", { learned: ["A discount applies once."], why: ["The task states it."] });
    expect(r.status).toBe("OK");
    expect(r.upstream).toBeUndefined();
    expect(r.rules.map((x: { id: string; change: string }) => `${x.id} ${x.change}`)).toEqual(["BR-010 modified", "BR-020 added"]);
    expect(r.uncommitted).toEqual([`modified: ${DIR}/BR-010.md`]);
    expect(r.prDescription).toContain("- A discount applies once.");
    expect(r.prDescription).toContain("- BR-020 Discount label: added");

    // A teammate merges a change to BR-010 and BR-011 on the approved branch.
    const mate = path.join(repo.root, "mate");
    repo.run(repo.root, "clone", "-q", repo.remote, mate);
    repo.write(`${DIR}/BR-010.md`, rule("BR-010", "Discount", "Teammate text."), mate);
    repo.write(`${DIR}/BR-011.md`, rule("BR-011", "Refund", "Teammate refund."), mate);
    repo.commitAndPush("Teammate change", mate);
    repo.run(repo.clone, "fetch", "-q", "origin");

    r = await c.call("knowledge_review", {});
    expect(r.upstream).toMatchObject({ behind: 1, commits: [expect.stringMatching(/Teammate change$/)], overlapping: [`${DIR}/BR-010.md`] });
    expect(r.upstream.hint).toMatch(/Rebase your branch onto origin\/main/);
    // The comparison is with the branch point: the teammate's change is not shown as a change of this branch.
    expect(r.rules.map((x: { id: string }) => x.id)).toEqual(["BR-010", "BR-020"]);
    expect(r.diff).not.toContain("Teammate refund");
    expect(r.prDescription).toContain("TODO: one line for each change.");
    // Nothing was committed, rebased or pushed by the server.
    expect(repo.run(repo.clone, "log", "--format=%s", "-1").trim()).toBe("Add BR-020");
    expect(repo.run(repo.clone, "status", "--porcelain").trim()).toBe(`M ${DIR}/BR-010.md`);
  });

  it("serve the knowledge view and rule search over HTTP", async () => {
    app.runs.setExtraction(c.run, true);
    const v = await (await fetch(`${app.url}api/knowledge`)).json();
    expect(v).toMatchObject({ state: "ready", repoPath: repo.clone, approvedRef: "origin/main", application: "shop", branch: { name: "knowledge/discounts", writable: true } });
    expect(v.branch.rules.map((r: { id: string }) => r.id)).toEqual(["BR-010", "BR-020"]);
    expect(v.branch.upstream.behind).toBe(1);
    expect(v.branch.prDescription).toContain("## Changed rules");
    expect(v.selected.runs.map((r: { id: string }) => r.id)).toEqual([c.run]);
    expect(v.selected.runs[0].counts).toEqual(expect.any(Object));
    expect(await (await fetch(`${app.url}api/knowledge/selected?cursor=0`)).json()).toMatchObject({ total: 1, runs: [{ id: c.run }] });
    expect(await (await fetch(`${app.url}api/knowledge/selected?cursor=5`)).json()).toEqual({ total: 1, runs: [] });
    const s = await (await fetch(`${app.url}api/knowledge/search?q=refund`)).json();
    expect(s.rules.map((r: { id: string }) => r.id)).toEqual(["BR-011"]);
  });
});

describe("knowledge view without a repository", () => {
  it("report unavailable", async () => {
    const app = await startTestApp();
    try {
      expect(await (await fetch(`${app.url}api/knowledge`)).json()).toEqual({ state: "unavailable", reason: expect.any(String), note: expect.any(String), selected: { total: 0, runs: [] } });
      expect(await (await fetch(`${app.url}api/knowledge/search?q=x`)).json()).toMatchObject({ total: 0, rules: [] });
    } finally {
      await app.shutdown();
    }
  });
});
