import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("multi-session replay", () => {
  let app: App;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let suiteId: string;

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ profiles: [{ id: "req" }, { id: "appr" }], timeouts: { actionMs: 3000, operationMs: 5000 } }));
    const c = await connectClient(app);
    suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
  });
  afterAll(async () => {
    await app.shutdown();
    await fx.close();
  });

  it("the requester creates a request, the approver finds it by the captured ID, the requester sees it approved", async () => {
    const page = (p: string) => ({ literal: `${fx.url}approval/${p}` });
    const row = { role: "row", hasText: { var: "requestId" } };
    const doc = {
      schemaVersion: 1,
      title: "Approval workflow",
      environment: { origins: [fx.origin] },
      roles: [
        { id: "requester", profileId: "req" },
        { id: "approver", profileId: "appr" },
      ],
      variables: [{ name: "requestId", type: "id", shared: true }],
      cases: [
        {
          id: "TC-01",
          title: "Requester submits a request",
          steps: [
            { id: "r1", op: "navigate", role: "requester", url: page("new.html") },
            { id: "r2", op: "fill", role: "requester", target: { label: "Title" }, value: { generate: { kind: "text", prefix: "Trip" } } },
            { id: "r3", op: "fill", role: "requester", target: { label: "Amount" }, value: { literal: "250" } },
            { id: "r4", op: "click", role: "requester", target: { role: "button", name: "Submit request" } },
            { id: "r5", op: "wait", role: "requester", check: "text", target: { testId: "created" }, expected: { literal: "created" } },
            { id: "r6", op: "capture", role: "requester", name: "requestId", source: "text", target: { testId: "created" }, pattern: "Request (REQ-\\d+) created", type: "id" },
          ],
        },
        {
          id: "TC-02",
          title: "Approver approves it",
          steps: [
            { id: "a0", op: "switch_session", role: "approver" },
            { id: "a1", op: "navigate", role: "approver", url: page("inbox.html") },
            { id: "a2", op: "click", role: "approver", target: { role: "button", name: "Approve", within: row } },
            { id: "a3", op: "assert", role: "approver", check: "visible", target: { text: "approved", exact: true, within: row } },
          ],
        },
        {
          id: "TC-03",
          title: "Requester sees the approval",
          steps: [
            { id: "c1", op: "navigate", role: "requester", url: { concat: [page("request.html?id="), { var: "requestId" }] } },
            { id: "c2", op: "assert", role: "requester", check: "exactText", target: { testId: "status" }, expected: { literal: "approved" } },
          ],
        },
      ],
    };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    app.scenarios.approve(r.meta.id, 1, "lead");

    const h = await app.replays.start({ scenarioId: r.meta.id });
    const rec = await h.done;
    expect(rec.cases.map((c) => [c.id, c.result])).toEqual([
      ["TC-01", "PASS"],
      ["TC-02", "PASS"],
      ["TC-03", "PASS"],
    ]);
    expect(rec.sessions.map((s) => [s.sessionId, s.role, s.profileId])).toEqual([
      ["requester", "requester", "req"],
      ["approver", "approver", "appr"],
    ]);

    // Each step's tool event is attributed to its role's session.
    const evs = app.runs.store.events(h.runId).filter((e) => e.tool && e.stepId);
    const byStep = new Map(evs.map((e) => [e.stepId, e]));
    for (const id of ["r1", "r2", "r3", "r4", "r6", "c1", "c2"]) expect(byStep.get(id), id).toMatchObject({ sessionId: "requester", role: "requester" });
    for (const id of ["a1", "a2", "a3"]) expect(byStep.get(id), id).toMatchObject({ sessionId: "approver", role: "approver" });
    const captured = byStep.get("r6")!.data as { value?: string } | undefined;
    expect(JSON.stringify(captured)).toMatch(/REQ-100\d/);
    expect(byStep.get("a2")!.caseId).toBe("TC-02");
  });
});
