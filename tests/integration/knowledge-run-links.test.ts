import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { RunRecordSchema } from "../../src/shared/run.js";
import { RunEventSchema } from "../../src/shared/events.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { createFakeKnowledgeRepo, type FakeKnowledgeRepo } from "../helpers/fakeKnowledgeRepo.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("rule links in runs", () => {
  let repo: FakeKnowledgeRepo;
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  beforeAll(async () => {
    repo = createFakeKnowledgeRepo();
    repo.write("applications/shop/business-rules/BR-001.md", "---\nid: BR-001\ntitle: Totals\napplication: shop\nkind: business\nscope: orders\n---\n\nThe total is shown.\n");
    repo.commitAndPush("rule");
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ knowledge: { repoPath: repo.clone } }));
    c = await connectClient(app);
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
    repo.cleanup();
  });

  it("stores rule IDs on cases, assertions and defects, and the knowledge revision on the run", async () => {
    const head = repo.run(repo.clone, "rev-parse", "origin/main").trim();
    const plan = await c.call("test_run_event", {
      run: c.run,
      type: "plan",
      plan: "# Plan",
      cases: [
        { id: "TC-01", title: "Total", rules: ["BR-001"] },
        { id: "TC-02", title: "Other" },
      ],
    });
    expect(plan.status).toBe("OK");
    let rec = app.runs.store.get(c.run);
    expect(rec.knowledge).toEqual({ revision: head, state: "ready" });
    expect(rec.cases.map((x) => x.rules)).toEqual([["BR-001"], undefined]);

    // A new plan revision replaces the rule links of a kept case.
    await c.call("test_run_event", { run: c.run, type: "plan", plan: "# Plan 2", cases: [{ id: "TC-01", title: "Total" }] });
    expect(app.runs.store.get(c.run).cases[0]!.rules).toBeUndefined();
    await c.call("test_run_event", { run: c.run, type: "plan", plan: "# Plan 3", cases: [{ id: "TC-01", title: "Total", rules: ["BR-001", "UX-TABLE-003"] }] });
    rec = app.runs.store.get(c.run);
    expect(rec.cases[0]!.rules).toEqual(["BR-001", "UX-TABLE-003"]);
    expect(() => RunRecordSchema.parse(rec)).not.toThrow();

    await c.call("test_run_event", { run: c.run, type: "case_start", caseId: "TC-01" });
    await c.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}intent.html` });
    expect((await c.call("browser_assert", { sessionId: "default", check: "url", expected: "intent", rules: ["BR-001"] })).status).toBe("OK");
    expect((await c.call("browser_assert", { sessionId: "default", check: "url", expected: "intent" })).status).toBe("OK");
    expect((await c.call("test_run_event", { run: c.run, type: "defect", summary: "Total missing", expected: "a", actual: "b", rules: ["BR-001"] })).status).toBe("OK");
    expect((await c.call("test_run_event", { run: c.run, type: "defect", rules: ["not an id"], summary: "x" })).status).toBe("ERROR");

    const events = app.runs.store.events(c.run);
    const asserts = events.filter((e) => e.type === "assertion");
    expect(asserts.map((e) => e.rules)).toEqual([["BR-001"], undefined]);
    expect(events.filter((e) => e.type === "defect").map((e) => e.rules)).toEqual([["BR-001"]]);
    for (const e of events) expect(() => RunEventSchema.parse(e)).not.toThrow();
  });

  it("write Recommended Follow-up Tests into the report and start nothing", async () => {
    const before = { runs: app.runs.store.listRuns().length, events: app.runs.store.events(c.run).length, cases: app.runs.store.get(c.run).cases.length };
    const r = await c.call("test_run_report", { run: c.run, followUps: [{ rules: ["BR-001"], test: "Check the total with two discounts", reason: "BR-001 failed with one discount" }] });
    expect(r.status).toBe("OK");
    const md = () => fs.readFileSync(r.path, "utf8");
    expect(md()).toContain("## Recommended Follow-up Tests");
    expect(md()).toContain("| BR-001 | Check the total with two discounts | BR-001 failed with one discount |");
    expect(app.runs.store.get(c.run).followUps).toHaveLength(1);
    // Nothing started: no new run, case or event other than the report itself.
    expect(app.runs.store.listRuns().length).toBe(before.runs);
    expect(app.runs.store.get(c.run).cases.length).toBe(before.cases);
    expect(app.runs.store.events(c.run).slice(before.events).map((e) => e.type)).toEqual(["report.generated"]);
    // A report without the argument keeps the stored list; an empty list clears it.
    await c.call("test_run_report", { run: c.run });
    expect(md()).toContain("Check the total with two discounts");
    await c.call("test_run_report", { run: c.run, followUps: [] });
    expect(md()).toContain("No follow-up tests are recommended.");
  });

  it("store and remove the knowledge extraction flag over HTTP, and trigger nothing", async () => {
    const url = `${app.url}api/runs/${c.run}/knowledge-extraction`;
    const post = (body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const before = { runs: app.runs.store.listRuns().length, events: app.runs.store.events(c.run).length, rec: app.runs.store.get(c.run) };
    const on = await post({ include: true });
    expect(on.status).toBe(200);
    expect((await on.json()).extraction).toMatchObject({ by: "human" });
    const rec = app.runs.store.get(c.run);
    expect(rec.extraction?.selectedAt).toBeTruthy();
    expect(RunRecordSchema.parse(JSON.parse(fs.readFileSync(`${app.runs.store.root}/${rec.dir}/run.json`, "utf8"))).extraction).toEqual(rec.extraction);
    expect((await (await post({ include: true })).json()).extraction).toEqual(rec.extraction);
    const off = await post({ include: false });
    expect((await off.json()).extraction).toBeNull();
    expect(app.runs.store.get(c.run).extraction).toBeUndefined();
    expect((await post({ include: "yes" })).status).toBe(400);
    // Nothing started: no run, event, lifecycle or control change.
    const after = app.runs.store.get(c.run);
    expect(app.runs.store.listRuns().length).toBe(before.runs);
    expect(app.runs.store.events(c.run).length).toBe(before.events);
    expect([after.lifecycle, after.control, after.cases]).toEqual([before.rec.lifecycle, before.rec.control, before.rec.cases]);
  });

  it("keep old runs valid: the fields are optional", () => {
    const old = { ...app.runs.store.get(c.run), cases: [{ id: "TC-01", title: "x", result: "PASS" }] } as Record<string, unknown>;
    delete old.knowledge;
    expect(RunRecordSchema.safeParse(old).success).toBe(true);
    expect(RunEventSchema.safeParse({ seq: 1, ts: "t", runId: "r", type: "defect", actor: "agent", summary: "s" }).success).toBe(true);
  });
});

describe("rule links without a knowledge base", () => {
  it("record no knowledge revision", async () => {
    const app = await startTestApp();
    const c = await connectClient(app);
    try {
      await c.call("test_run_event", { run: c.run, type: "plan", plan: "# Plan", cases: [{ id: "TC-01", title: "x", rules: ["BR-001"] }] });
      const rec = app.runs.store.get(c.run);
      expect(rec.knowledge).toBeUndefined();
      expect(rec.cases[0]!.rules).toEqual(["BR-001"]);
    } finally {
      await c.close();
      await app.shutdown();
    }
  });
});
