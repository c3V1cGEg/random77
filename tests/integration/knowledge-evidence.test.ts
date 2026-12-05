import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { scrub } from "../../src/server/knowledge/evidence.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";

describe("knowledge_evidence", () => {
  let app: App;
  let a: TestClient;
  let b: TestClient;
  beforeAll(async () => {
    app = await startTestApp();
    a = await connectClient(app);
    b = await connectClient(app);
  });
  afterAll(async () => {
    await a.close();
    await b.close();
    await app.shutdown();
  });

  it("lists only the selected runs across sessions, newest selection first, with pages", async () => {
    expect((await a.call("knowledge_evidence", {})).total).toBe(0);
    const extra = await a.call("test_run_start", { name: "third", suite: "other suite", mode: "autonomous" });
    app.runs.setExtraction(a.run, true);
    await new Promise((r) => setTimeout(r, 5));
    app.runs.setExtraction(extra.run, true);
    await new Promise((r) => setTimeout(r, 5));
    app.runs.setExtraction(b.run, true);
    const all = await b.call("knowledge_evidence", {});
    expect(all.total).toBe(3);
    expect(all.runs.map((r: { id: string }) => r.id)).toEqual([b.run, extra.run, a.run]);
    const p1 = await a.call("knowledge_evidence", { limit: 2 });
    expect(p1.runs).toHaveLength(2);
    expect(p1.next).toBe(2);
    const p2 = await a.call("knowledge_evidence", { cursor: p1.next, limit: 2 });
    expect(p2.runs.map((r: { id: string }) => r.id)).toEqual([a.run]);
    expect(p2.next).toBeUndefined();
    app.runs.setExtraction(extra.run, false);
    expect((await a.call("knowledge_evidence", {})).total).toBe(2);
    const refused = await a.call("knowledge_evidence", { run: extra.run });
    expect(refused.status).toBe("ERROR");
    expect(refused.error).toMatch(/not selected/);
  });

  it("returns a bounded, redacted bundle without screenshots or local paths", async () => {
    const run = b.run;
    expect((await b.call("test_run_attach", { run, takeover: true })).status).toBe("OK");
    const plan = await b.call("test_run_event", { run, type: "plan", plan: "# Plan\n\nLog in with password=hunter22 from /home/tester/secret/plan.md", cases: [{ id: "TC-01", title: "Total", rules: ["BR-001"] }] });
    expect(plan).toMatchObject({ status: "OK" });
    await b.call("test_run_event", { run, type: "case_start", caseId: "TC-01" });
    await b.call("test_run_event", { run, type: "defect", caseId: "TC-01", summary: "Total wrong, see C:\\Users\\tester\\shot.png", expected: "10", actual: "12 token=abcdef123456", rules: ["BR-001"] });
    await b.call("test_run_event", { run, type: "screenshot", summary: "shot", evidence: ["screenshots/0001.png"] });
    app.runs.addNote(run, "Seen in screenshots/0001.png and /var/data/runs/x/run.json; see https://shop.test/orders/1", "lead");
    for (let i = 0; i < 5; i++) app.runs.addNote(run, `note ${i}`, "lead");
    await b.call("test_run_event", { run, type: "note", summary: "agent note is not evidence" });

    const r = await a.call("knowledge_evidence", { run, limit: 4 });
    expect(r.status).toBe("OK");
    expect(r.run.id).toBe(run);
    expect(r.cases).toEqual([{ id: "TC-01", title: "Total", result: "NOT_RUN", rules: ["BR-001"] }]);
    expect(r.items.map((i: { type: string }) => i.type)).toEqual(["defect", "note", "note", "note"]);
    expect(r.total).toBe(7);
    expect(r.next).toBe(4);
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/hunter22|abcdef123456|screenshots\/|\/home\/tester|Users|\/var\/data|"evidence"|"dir"/);
    expect(text).toContain("https://shop.test/orders/1");
    expect(r.items[0].rules).toEqual(["BR-001"]);
    expect(r.items[0].actual).toContain("[REDACTED]");

    const last = await a.call("knowledge_evidence", { run, cursor: r.next, limit: 4 });
    expect(last.items.map((i: { summary: string }) => i.summary)).toEqual(["note 2", "note 3", "note 4"]);
    expect(last.next).toBeUndefined();
    // Only the first page carries the plan and cases.
    expect(last.plan).toBeUndefined();
    expect(last.cases).toBeUndefined();
  });

  it("scrubs paths but keeps URLs", () => {
    expect(scrub("at /tmp/a/b.txt and ~/x/y and D:\\w\\z.md, https://a.test/b/c")).toBe("at [path] and [path] and [path] https://a.test/b/c");
    expect(scrub("x".repeat(20), 5)).toBe("xxxxx [... truncated]");
  });
});
