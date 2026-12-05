import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("replay variables", () => {
  let app: App;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let suiteId: string;

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ profiles: [{ id: "a" }, { id: "b" }], timeouts: { actionMs: 1500, operationMs: 3000 } }));
    const c = await connectClient(app);
    suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
  });
  afterAll(async () => {
    await app.shutdown();
    await fx.close();
  });

  const submit = (p: string, role: string, name: unknown) => [
    { id: `${p}1`, op: "navigate", role, url: { literal: `${fx.url}form.html` } },
    { id: `${p}2`, op: "fill", role, target: { label: "Name" }, value: name },
    { id: `${p}3`, op: "fill", role, target: { label: "Amount" }, value: { literal: "12" } },
    { id: `${p}4`, op: "select", role, target: { label: "Kind" }, values: [{ literal: "travel" }] },
    { id: `${p}5`, op: "click", role, target: { role: "button", name: "Submit" } },
  ];

  it("shares a valid capture across sessions; an invalid capture blocks only the steps that depend on it", async () => {
    const doc = {
      schemaVersion: 1,
      title: "Variables across sessions",
      environment: { origins: [fx.url.replace(/\/$/, "")] },
      roles: [
        { id: "requester", profileId: "a" },
        { id: "approver", profileId: "b" },
      ],
      variables: [
        { name: "customer", type: "id", shared: true },
        { name: "amount", type: "integer" },
      ],
      cases: [
        {
          id: "TC-01",
          title: "Requester saves, approver reuses the captured name",
          steps: [
            ...submit("a", "requester", { literal: "Ada-7" }),
            { id: "a6", op: "capture", role: "requester", name: "customer", source: "text", target: { testId: "result" }, pattern: "Saved: (\\S+)", type: "id" },
            ...submit("b", "approver", { var: "customer" }),
            { id: "b6", op: "assert", role: "approver", check: "text", target: { testId: "result" }, expected: { concat: [{ literal: "Saved: " }, { var: "customer" }, { literal: " / 12 / travel" }] } },
          ],
        },
        {
          id: "TC-02",
          title: "Capture of a non-number as an integer",
          steps: [{ id: "c1", op: "capture", role: "requester", name: "amount", source: "text", target: { testId: "result" }, pattern: "Saved: (\\S+)", type: "integer" }],
        },
        { id: "TC-03", title: "Depends on the invalid capture", steps: submit("d", "requester", { var: "amount" }) },
        {
          id: "TC-04",
          title: "Independent of it",
          steps: [...submit("e", "requester", { var: "customer" }), { id: "e6", op: "assert", role: "requester", check: "text", target: { testId: "result" }, expected: { literal: "Saved: Ada-7 / 12 / travel" } }],
        },
      ],
    };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    app.scenarios.approve(r.meta.id, 1, "lead");

    const h = await app.replays.start({ scenarioId: r.meta.id });
    const rec = await h.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["PASS", "BLOCKED", "BLOCKED", "PASS"]);
    expect(rec.cases[1]!.note).toMatch(/capture of amount failed: value is not a valid integer/);
    expect(rec.cases[2]!.note).toMatch(/d2 \(fill\): variable amount is invalid: its capture in step c1 failed/);

    const evs = app.runs.store.events(h.runId);
    expect(evs.find((e) => e.stepId === "a6")).toMatchObject({ tool: "browser_capture", sessionId: "requester", status: "OK", data: { capture: { name: "customer", value: "Ada-7" } } });
    const fill = evs.find((e) => e.stepId === "b2" && e.tool === "browser_fill")!;
    expect(fill.sessionId).toBe("approver");
    expect((fill.data!.intent as { args: Record<string, unknown> }).args).toMatchObject({ value: "Ada-7", input: { kind: "var", name: "customer" } });
    // The dependent case did not act at all.
    expect(evs.filter((e) => e.caseId === "TC-03" && e.tool === "browser_fill")).toEqual([]);
  });

  it("refuses a scenario that uses an unshared variable in another role", () => {
    const doc = {
      schemaVersion: 1,
      title: "Unshared",
      environment: { origins: [fx.url.replace(/\/$/, "")] },
      roles: [
        { id: "requester", profileId: "a" },
        { id: "approver", profileId: "b" },
      ],
      variables: [{ name: "customer", type: "id" }],
      cases: [
        {
          id: "TC-01",
          title: "x",
          steps: [
            { id: "a1", op: "capture", role: "requester", name: "customer", source: "url", type: "id", pattern: "(form)" },
            { id: "a2", op: "navigate", role: "approver", url: { concat: [{ literal: `${fx.url}` }, { var: "customer" }] } },
          ],
        },
      ],
    };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps.map((g) => g.code)).toContain("VAR_SCOPE");
  });
});
