import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("replay checkpoints", () => {
  let app: App;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let suiteId: string;

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ timeouts: { actionMs: 2000, operationMs: 4000 } }));
    const c = await connectClient(app);
    suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
  });
  afterAll(async () => {
    await app.shutdown();
    await fx.close();
  });

  const page = (p: string) => ({ literal: `${fx.url}approval/${p}` });
  const start = async (cases: unknown[], variables: unknown[] = []) => {
    const doc = { schemaVersion: 1, title: "Checkpoints", environment: { origins: [fx.origin] }, roles: [{ id: "main", profileId: "default" }], variables, cases };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    app.scenarios.approve(r.meta.id, r.revision.revision, "lead");
    return app.replays.start({ scenarioId: r.meta.id });
  };
  const atCheckpoint = async (runId: string, stepId: string) => {
    for (let i = 0; i < 200; i++) {
      if (app.replays.checkpoints.waiting(runId) === stepId) return app.runs.store.get(runId).replay!.checkpoint!;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`replay did not reach checkpoint ${stepId}`);
  };

  it("waits at a checkpoint with its instructions and the browser open, and continues after the human confirms", async () => {
    const h = await start([
      {
        id: "TC-01",
        title: "Manual submission",
        steps: [
          { id: "s1", op: "navigate", url: page("new.html") },
          {
            id: "cp",
            op: "checkpoint",
            instruction: "Submit a request titled Manual for 99",
            expectedState: "The page says the request was created",
            postconditions: [{ check: "text", target: { testId: "created" }, expected: { literal: "created" } }],
          },
          { id: "s3", op: "assert", check: "text", target: { testId: "created" }, expected: { literal: "REQ-" } },
        ],
      },
    ]);
    const cp = await atCheckpoint(h.runId, "cp");
    expect(cp).toMatchObject({ caseId: "TC-01", role: "main", instruction: "Submit a request titled Manual for 99", expectedState: "The page says the request was created" });
    expect(app.runs.store.events(h.runId, { types: ["checkpoint"] }).at(-1)).toMatchObject({ status: "waiting", stepId: "cp", expected: "The page says the request was created" });
    expect(() => app.replays.confirmCheckpoint(h.runId, { note: " " })).toThrow(expect.objectContaining({ code: "INVALID_ARGS" }));
    expect(() => app.replays.confirmCheckpoint(h.runId, { note: "done" }, "other")).toThrow(expect.objectContaining({ code: "NO_CHECKPOINT" }));

    // The human works in the open browser.
    const p = app.sessions.page("main").page;
    await p.getByLabel("Title").fill("Manual");
    await p.getByLabel("Amount").fill("99");
    await p.getByRole("button", { name: "Submit request" }).click();
    app.replays.confirmCheckpoint(h.runId, { note: "Submitted it by hand", by: "lead" });

    const rec = await h.done;
    expect(rec.cases[0]).toMatchObject({ result: "PASS" });
    expect(rec.replay!.checkpoint).toBeUndefined();
    const evs = app.runs.store.events(h.runId);
    expect(evs.find((e) => e.type === "intervention")).toMatchObject({ actor: "human", status: "confirmed", stepId: "cp", data: { note: "Submitted it by hand", by: "lead" } });
    const after = evs.filter((e) => e.seq > evs.find((x) => x.type === "intervention")!.seq);
    expect(after[0]).toMatchObject({ tool: "browser_snapshot", sessionId: "main" });
    expect(evs.filter((e) => e.type === "checkpoint").map((e) => e.status)).toEqual(["waiting", "passed"]);
  });

  it("blocks the case when a postcondition does not hold after the manual step", async () => {
    const h = await start([
      {
        id: "TC-01",
        title: "Unfinished manual step",
        steps: [
          { id: "s1", op: "navigate", url: page("new.html") },
          { id: "cp", op: "checkpoint", instruction: "Submit the form", expectedState: "Request created", postconditions: [{ check: "text", target: { testId: "created" }, expected: { literal: "created" } }] },
          { id: "s3", op: "click", target: { role: "button", name: "Submit request" } },
        ],
      },
      { id: "TC-02", title: "Next case", steps: [{ id: "n1", op: "navigate", url: page("inbox.html") }] },
    ]);
    await atCheckpoint(h.runId, "cp");
    app.replays.confirmCheckpoint(h.runId, { note: "I think it is done" });
    const rec = await h.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["BLOCKED", "PASS"]);
    expect(rec.cases[0]!.note).toMatch(/postcondition 1 \(text\) does not hold after the manual step/);
    expect(app.runs.store.events(h.runId).some((e) => e.stepId === "s3" && e.tool === "browser_click")).toBe(false);
    expect(app.runs.store.events(h.runId, { types: ["checkpoint"] }).map((e) => e.status)).toEqual(["waiting", "failed"]);
  });

  it("takes a new variable from the human at a checkpoint, validated by its type", async () => {
    const h = await start(
      [
        {
          id: "TC-01",
          title: "Request created elsewhere",
          steps: [
            { id: "cp", op: "checkpoint", instruction: "Create a request in the other system and enter its ID", expectedState: "The request exists", provides: ["requestId"] },
            { id: "s2", op: "navigate", url: { concat: [page("request.html?id="), { var: "requestId" }] } },
            { id: "s3", op: "assert", check: "exactText", target: { testId: "status" }, expected: { literal: "pending" } },
          ],
        },
      ],
      [{ name: "requestId", type: "id" }],
    );
    const cp = await atCheckpoint(h.runId, "cp");
    expect(cp.provides).toEqual(["requestId"]);
    expect(() => app.replays.confirmCheckpoint(h.runId, { note: "done" })).toThrow(/give a value for requestId/);
    expect(() => app.replays.confirmCheckpoint(h.runId, { note: "done", variables: { requestId: "not an id!" } })).toThrow(/requestId is not a valid id/);
    expect(() => app.replays.confirmCheckpoint(h.runId, { note: "done", variables: { other: "X" } })).toThrow(/does not take other/);
    const created = (await (await fetch(`${fx.origin}/api/requests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Elsewhere", amount: 5 }) })).json()) as { id: string };
    app.replays.confirmCheckpoint(h.runId, { note: "Created it in the back office", variables: { requestId: created.id } });
    const rec = await h.done;
    expect(rec.cases[0]).toMatchObject({ result: "PASS" });
    expect(app.runs.store.events(h.runId).find((e) => e.type === "intervention")!.data).toMatchObject({ variables: { requestId: created.id } });
  });

  it("refuses checkpoint variables the scenario does not declare", () => {
    const doc = {
      schemaVersion: 1,
      title: "Bad",
      environment: { origins: [fx.origin] },
      roles: [{ id: "main", profileId: "default" }],
      cases: [{ id: "TC-01", title: "x", steps: [{ id: "cp", op: "checkpoint", instruction: "x", expectedState: "y", provides: ["nope"], postconditions: [{ check: "text", target: { testId: "a" } }] }] }],
    };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps.map((g) => [g.code, g.path])).toEqual([
      ["MISSING_FIELD", "cases.0.steps.0.postconditions.0.expected"],
      ["UNDECLARED_VAR", "cases.0.steps.0.provides.0"],
    ]);
  });
});
