import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

type StepDoc = Record<string, unknown> & { id: string; op: string };
type CaseDoc = { id: string; title: string; steps: StepDoc[] };

async function until<T>(fn: () => T | undefined, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("replay error classification", () => {
  let app: App;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let suiteId: string;
  let page: (p: string) => { literal: string };

  /** Creates and approves a scenario with the given cases; roles `main` (profile a) and `other` (profile b). */
  const scenario = (title: string, cases: CaseDoc[]): string => {
    const doc = {
      schemaVersion: 1,
      title,
      environment: { origins: [fx.url.replace(/\/$/, "")] },
      roles: [
        { id: "main", profileId: "a" },
        { id: "other", profileId: "b" },
      ],
      cases,
    };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    app.scenarios.approve(r.meta.id, 1, "lead");
    return r.meta.id;
  };
  const replay = async (id: string) => {
    const h = await app.replays.start({ scenarioId: id });
    return { runId: h.runId, done: h.done, events: () => app.runs.store.events(h.runId) };
  };
  const submitCase = (id: string, expected: string): CaseDoc => ({
    id,
    title: `Submit, expect ${expected}`,
    steps: [
      { id: `${id}-1`, op: "navigate", url: page("form.html") },
      { id: `${id}-2`, op: "fill", target: { label: "Name" }, value: { literal: "Bob" } },
      { id: `${id}-3`, op: "fill", target: { label: "Amount" }, value: { literal: "12" } },
      { id: `${id}-4`, op: "select", target: { label: "Kind" }, values: [{ literal: "travel" }] },
      { id: `${id}-5`, op: "click", target: { role: "button", name: "Submit" } },
      { id: `${id}-6`, op: "assert", check: "text", target: { testId: "result" }, expected: { literal: expected } },
    ],
  });

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ profiles: [{ id: "a" }, { id: "b" }], timeouts: { actionMs: 1500, operationMs: 3000, humanWaitMs: 30_000 } }));
    page = (p) => ({ literal: `${fx.url}${p}` });
    const c = await connectClient(app);
    suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
  });
  afterAll(async () => {
    await app.shutdown();
    await fx.close();
  });

  it("a failing assertion fails its case with diagnostics, is not retried, and later cases still run", async () => {
    const id = scenario("failing assertion", [submitCase("TC-01", "Saved: Alice"), submitCase("TC-02", "Saved: Bob / 12 / travel")]);
    const r = await replay(id);
    const rec = await r.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["FAIL", "PASS"]);
    expect(rec.cases[0]!.note).toMatch(/TC-01-6.*expected .*Saved: Alice.*observed .*Saved: Bob/);
    const evs = r.events();
    expect(evs.filter((e) => e.stepId === "TC-01-6" && e.tool === "browser_assert")).toHaveLength(1);
    const diag = evs.find((e) => e.type === "observation" && e.stepId === "TC-01-6");
    expect(diag).toMatchObject({ actor: "replay", status: "fail", evidence: [expect.stringMatching(/^screenshots\/TC-01-6-fail-main/)] });
    expect((diag!.data!.diagnostics as { url: string }).url).toContain("form.html");
  });

  it("a missing target blocks its case without acting; the next case runs", async () => {
    const tc = submitCase("TC-01", "Saved: Bob / 12 / travel");
    tc.steps[4] = { id: "TC-01-5", op: "click", target: { role: "button", name: "Send" }, timeoutMs: 400 };
    const id = scenario("missing target", [tc, submitCase("TC-02", "Saved: Bob / 12 / travel")]);
    const r = await replay(id);
    const rec = await r.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["BLOCKED", "PASS"]);
    const evs = r.events().filter((e) => e.caseId === "TC-01");
    expect(evs.find((e) => e.stepId === "TC-01-5")).toMatchObject({ status: "ERROR:TARGET_MISSING", evidence: [expect.stringMatching(/^screenshots\//)] });
    expect(evs.filter((e) => e.tool === "browser_click" || e.tool === "browser_assert")).toEqual([]);
  });

  it("a wait that times out after input blocks the case; the input is not repeated", async () => {
    const id = scenario("timeout after input", [
      {
        id: "TC-01",
        title: "Type, then wait for a result that never comes",
        steps: [
          { id: "s1", op: "navigate", url: page("form.html") },
          { id: "s2", op: "fill", target: { label: "Name" }, value: { literal: "Bob" } },
          { id: "s3", op: "wait", check: "text", target: { testId: "result" }, expected: { literal: "Saved" }, timeoutMs: 500 },
          { id: "s4", op: "click", target: { role: "button", name: "Submit" } },
        ],
      },
    ]);
    const r = await replay(id);
    const rec = await r.done;
    expect(rec.cases[0]).toMatchObject({ result: "BLOCKED" });
    expect(rec.cases[0]!.note).toMatch(/s3 \(wait\): condition not met/);
    const evs = r.events();
    expect(evs.filter((e) => e.tool === "browser_fill")).toHaveLength(1);
    expect(evs.filter((e) => e.tool === "browser_wait_for")).toHaveLength(1);
    expect(evs.filter((e) => e.tool === "browser_click")).toEqual([]);
    expect(evs.find((e) => e.type === "observation" && e.stepId === "s3")?.evidence).toHaveLength(1);
  });

  it("an uncertain mutation pauses the replay until the human reconciles; it is never retried", async () => {
    const id = scenario("uncertain click", [
      {
        id: "TC-01",
        title: "Freeze the page",
        steps: [
          { id: "s1", op: "navigate", url: page("form.html") },
          { id: "s2", op: "fill", target: { label: "Name" }, value: { literal: "Bob" } },
          { id: "s3", op: "click", target: { role: "button", name: "Freeze" } },
          { id: "s4", op: "click", target: { role: "button", name: "Submit" } },
        ],
      },
      {
        id: "TC-02",
        title: "Other session still works",
        steps: [
          { id: "t1", op: "navigate", url: page("form.html"), role: "other" },
          { id: "t2", op: "assert", check: "title", expected: { literal: "Fixture Form" }, role: "other" },
        ],
      },
    ]);
    const r = await replay(id);
    const paused = await until(() => r.events().find((e) => e.type === "uncertain" && e.actor === "replay" && e.status === "paused"));
    expect(paused.status).toBe("paused");
    let rec = app.runs.store.get(r.runId);
    expect(rec).toMatchObject({ lifecycle: "active", reconcileRequired: true });
    expect(rec.cases[0]).toMatchObject({ result: "BLOCKED" });
    expect(rec.cases[1]).toMatchObject({ result: "NOT_RUN" });
    await until(() => app.runs.gate(r.runId).state === "PAUSED");

    // Resuming without reconciling pauses again.
    app.runs.control(r.runId, "resume");
    await until(() => r.events().find((e) => e.type === "control" && e.actor === "replay" && /resume refused/.test(e.summary)));
    await until(() => app.runs.gate(r.runId).state === "PAUSED");

    // The human reconciles over HTTP (CSRF-protected), then resumes.
    const url = `${app.url}api/runs/${r.runId}/reconcile`;
    const headers = { Cookie: `bt_ui=${encodeURIComponent(app.uiSecret)}`, "Content-Type": "application/json" };
    expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ summary: "x" }) })).status).toBe(403);
    const ok = await fetch(url, { method: "POST", headers: { ...headers, "x-ui-token": app.uiSecret }, body: JSON.stringify({ summary: "The page froze; session main was closed by recovery." }) });
    expect(ok.status).toBe(200);
    expect(r.events().find((e) => e.type === "reconciled")).toMatchObject({ actor: "human" });
    app.runs.control(r.runId, "resume");
    rec = await r.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["BLOCKED", "PASS"]);
    expect(rec.lifecycle).toBe("completed");
    const evs = r.events();
    expect(evs.filter((e) => e.tool === "browser_click")).toHaveLength(1);
    expect(evs.find((e) => e.tool === "browser_click")).toMatchObject({ status: "UNCERTAIN", stepId: "s3", actor: "replay" });
    expect(evs.find((e) => e.type === "observation" && e.stepId === "s3")).toMatchObject({ status: "uncertain", data: { diagnostics: { inspected: false } } });
  }, 60_000);

  it("a dialog the scenario answers passes; an unexpected dialog blocks and ends the replay without answering it", async () => {
    const id = scenario("dialogs", [
      {
        id: "TC-01",
        title: "Confirm a deletion",
        steps: [
          { id: "s1", op: "navigate", url: page("dialogs.html") },
          { id: "s2", op: "click", target: { role: "button", name: "Confirm" } },
          { id: "s3", op: "dialog", action: "accept", expectType: "confirm", expectMessage: { literal: "Delete record?" } },
          { id: "s4", op: "assert", check: "text", target: { testId: "out" }, expected: { literal: "confirmed" } },
        ],
      },
      {
        id: "TC-02",
        title: "A dialog nobody expects",
        steps: [
          { id: "u1", op: "click", target: { role: "button", name: "Count and ask" } },
          { id: "u2", op: "assert", check: "text", target: { testId: "out" }, expected: { literal: "clicks" } },
        ],
      },
      { id: "TC-03", title: "Never reached", steps: [{ id: "n1", op: "navigate", url: page("form.html") }] },
    ]);
    const r = await replay(id);
    const rec = await r.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["PASS", "BLOCKED", "NOT_RUN"]);
    expect(rec.cases[1]!.note).toMatch(/u1 \(click\): a confirm dialog opened \("Counted\?"\)/);
    const evs = r.events();
    expect(evs.filter((e) => e.tool === "browser_handle_dialog")).toHaveLength(1);
    expect(evs.filter((e) => e.stepId === "u1" && e.tool === "browser_click")).toHaveLength(1);
    expect(evs.find((e) => e.type === "run.finished")?.summary).toMatch(/dialog is still open/);
  });
});
