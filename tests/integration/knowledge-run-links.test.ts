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
