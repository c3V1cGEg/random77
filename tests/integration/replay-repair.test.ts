import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import type { RepairView } from "../../src/shared/repair.js";
import type { Scenario } from "../../src/shared/scenario.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/**
 * Adaptive replay: Claude Code reads why a replayed target was not found and proposes a new one; a
 * human approves it as a new revision. Failed assertions are never repaired, and nothing changes
 * before the human decides.
 */
describe("adaptive replay repairs", () => {
  let fx: FixtureServer;
  let app: App;
  let agent: TestClient;
  let sourceRun: string;
  let scenarioId: string;
  let replayRun: string;
  let clickId: string;
  let checkId: string;
  let fillId: string;
  const cookie = () => `bt_ui=${encodeURIComponent(app.uiSecret)}`;
  const post = (p: string, body: unknown, csrf = true) =>
    fetch(`${app.url}api/${p}`, { method: "POST", headers: { Cookie: cookie(), ...(csrf ? { "x-ui-token": app.uiSecret } : {}), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const get = (p: string) => fetch(`${app.url}api/${p}`, { headers: { Cookie: cookie() } });

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ timeouts: { actionMs: 1500, operationMs: 4000 } }));
    const c = await connectClient(app);
    sourceRun = c.run;
    const s = { sessionId: "main" };
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}form.html` });
    await c.call("test_run_event", { run: c.run, type: "case_start", caseId: "TC-01", title: "Submitting without an amount is refused" });
    await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "Ada" });
    await c.call("browser_click", { ...s, target: { role: "button", name: "Submit" } });
    expect((await c.call("browser_assert", { ...s, check: "text", target: { role: "alert" }, expected: "Amount must be" })).passed).toBe(true);
    await c.call("test_run_event", { run: c.run, type: "case_result", caseId: "TC-01", result: "PASS" });
    await c.call("test_run_finish", { run: c.run });
    scenarioId = (await c.call("scenario_record", { run: c.run })).scenario as string;
    await c.close();

    // r2 as if the application had changed under it: the button was "Send", a check now fails, and a field label is gone.
    const doc = structuredClone(app.scenarios.read(scenarioId, 1).scenario) as Scenario;
    const tc1 = doc.cases.find((x) => x.id === "TC-01")!;
    const click = tc1.steps.find((x) => x.op === "click")!;
    if (click.op === "click") click.target = { role: "button", name: "Send" };
    clickId = click.id;
    doc.cases.push(
      { id: "TC-02", title: "Name is kept", steps: [{ id: "chk", op: "assert", check: "value", target: { label: "Name" }, expected: { literal: "Bob" } }] },
      { id: "TC-03", title: "Full name", steps: [{ id: "fn", op: "fill", target: { label: "Full name" }, value: { literal: "Ada Lovelace" } }] },
    );
    checkId = "chk";
    fillId = "fn";
    expect(app.scenarios.addRevision(scenarioId, { doc, note: "as of the redesign", createdBy: "lead" }).revision.gaps).toEqual([]);
    app.scenarios.approve(scenarioId, 2, "lead");

    const h = await app.replays.start({ scenarioId });
    replayRun = h.runId;
    const run = await h.done;
    expect(run.cases.map((x) => [x.id, x.result])).toEqual([
      ["TC-01", "BLOCKED"],
      ["TC-02", "FAIL"],
      ["TC-03", "BLOCKED"],
    ]);
    agent = await connectClient(app, app.mcpToken, { run: false });
  }, 60_000);
  afterAll(async () => {
    await agent?.close();
    await app?.shutdown();
    await fx?.close();
  });

  it("gives Claude Code the step's intent, the failure, diagnostics, evidence and the page; failed assertions are not repairable", async () => {
    const r = await agent.call("replay_failures", { run: replayRun });
    expect(r).toMatchObject({ status: "OK", scenario: scenarioId, revision: 2 });
    const rep = r.repairable as { stepId: string; code: string; op: string; step: Record<string, unknown>; diagnostics: Record<string, unknown>; evidence: string[]; changesCheck: boolean }[];
    expect(rep.map((x) => [x.stepId, x.code])).toEqual([
      [clickId, "TARGET_MISSING"],
      [fillId, "TARGET_MISSING"],
    ]);
    const click = rep[0]!;
    expect(click.step).toMatchObject({ op: "click", target: { role: "button", name: "Send" } });
    expect(click.changesCheck).toBe(false);
    expect(JSON.stringify(click.diagnostics.sameRole)).toContain("Submit");
    expect(click.evidence.length).toBeGreaterThan(0);
    expect(r.notRepairable).toEqual([expect.objectContaining({ caseId: "TC-02", stepId: checkId, reason: expect.stringContaining("never repaired") })]);
    const page = (r.pages as Record<string, { snapshot: string; url: string }>).main!;
    expect(page.snapshot).toContain('button "Submit"');
    expect(page.snapshot).not.toMatch(/\[ref=/);
  });

  it("refuses what is not a target repair, and changes nothing", async () => {
    const before = app.runs.store.events(replayRun).length;
    const propose = (args: Record<string, unknown>) => agent.call("replay_propose_repair", { run: replayRun, rationale: "the button is labelled Submit now", ...args });
    const cases: [Record<string, unknown>, string][] = [
      [{ step: checkId, target: { label: "Name" } }, "NOT_REPAIRABLE"],
      [{ step: "nope", target: { role: "button", name: "Submit" } }, "STEP_NOT_FOUND"],
      [{ step: clickId, target: { ref: "e12" } }, "INVALID_TARGET"],
      [{ step: clickId, target: { role: "button", nth: 0 } }, "INVALID_TARGET"],
      [{ step: clickId, target: { role: "button", name: "Send" } }, "INVALID_TARGET"],
      [{ step: clickId, target: { role: "button", name: "Submit", within: { hasText: { literal: "x" } } } }, "INVALID_TARGET"],
      [{ step: clickId, target: { role: "button", name: "Submit", css: "#f button" } }, "INVALID_TARGET"],
      [{ step: clickId, target: { role: "button", name: "Submit" }, run: sourceRun }, "NOT_REPLAY"],
    ];
    for (const [args, code] of cases) {
      const r = await propose(args);
      expect(r, JSON.stringify(args)).toMatchObject({ status: "ERROR", code });
    }
    expect(app.runs.store.events(replayRun).length).toBe(before);
    expect(app.scenarios.read(scenarioId).revision.revision).toBe(2);
  });

  it("records a proposal with a probe of the live page; a human approves it as a new approved revision", async () => {
    const r = await agent.call("replay_propose_repair", { run: replayRun, step: clickId, target: { role: "button", name: "Submit" }, rationale: "the snapshot shows the form's only submit button is labelled Submit" });
    expect(r).toMatchObject({ status: "OK", state: "proposed", before: { name: "Send" }, after: { name: "Submit" }, probe: { ok: true, matches: 1 } });
    const id = r.repair as number;
    expect(await agent.call("replay_propose_repair", { run: replayRun, step: clickId, target: { role: "button", name: "Submit", exact: true }, rationale: "again" })).toMatchObject({ status: "ERROR", code: "PENDING" });
    // Proposing changed no scenario revision.
    expect(app.scenarios.read(scenarioId).revision.revision).toBe(2);

    const listed = (await (await get(`runs/${replayRun}/repairs`)).json()) as { repairs: RepairView[] };
    expect(listed.repairs).toEqual([expect.objectContaining({ id, state: "proposed", stepId: clickId, baseRevision: 2, proposedBy: "Claude Code", changesCheck: false })]);
    expect((await get(`runs/${sourceRun}/repairs`)).status).toBe(409);

    // A revision saved meanwhile that is still a draft blocks the approval; the human approves it first.
    const r3doc = structuredClone(app.scenarios.read(scenarioId, 2).scenario) as Scenario;
    r3doc.title = "Form, after the redesign";
    app.scenarios.addRevision(scenarioId, { doc: r3doc, note: "title", createdBy: "lead" });
    expect(await post(`runs/${replayRun}/repairs/${id}/approve`, {}, false).then((x) => x.status)).toBe(403);
    const stale = await post(`runs/${replayRun}/repairs/${id}/approve`, { author: "lead" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "STALE" });
    app.scenarios.approve(scenarioId, 3, "lead");

    const ok = await post(`runs/${replayRun}/repairs/${id}/approve`, { author: "lead", note: "checked in the app" });
    expect(ok.status).toBe(200);
    const out = (await ok.json()) as { repair: RepairView; revision: number };
    expect(out).toMatchObject({ revision: 4, repair: { state: "approved", decidedBy: "lead", revision: 4, note: "checked in the app" } });
    const r4 = app.scenarios.read(scenarioId, 4);
    expect(r4.revision).toMatchObject({ state: "approved", approvedBy: "lead" });
    expect(r4.revision.note).toContain(`Repair of step ${clickId} from replay ${replayRun}`);
    expect(r4.scenario.title).toBe("Form, after the redesign");
    const step = (sc: Scenario) => sc.cases[0]!.steps.find((x) => x.id === clickId) as { target: unknown };
    expect(step(r4.scenario).target).toEqual({ role: "button", name: "Submit" });
    // The replayed revision is unchanged (its hash is checked on read).
    expect(step(app.scenarios.read(scenarioId, 2).scenario).target).toEqual({ role: "button", name: "Send" });
    expect((await post(`runs/${replayRun}/repairs/${id}/approve`, {})).status).toBe(409);
  });

  it("a rejection needs a note and is recorded; the decisions are events of the replay run", async () => {
    const r = await agent.call("replay_propose_repair", { run: replayRun, step: fillId, target: { label: "Name" }, rationale: "the only name field is labelled Name" });
    const id = r.repair as number;
    expect((await post(`runs/${replayRun}/repairs/${id}/reject`, {})).status).toBe(400);
    const res = await post(`runs/${replayRun}/repairs/${id}/reject`, { note: "Full name is a separate field that is still to be built", author: "lead" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ repair: { state: "rejected", note: "Full name is a separate field that is still to be built" } });
    expect(app.scenarios.read(scenarioId).revision.revision).toBe(4);
    const evs = app.runs.store.events(replayRun, { types: ["repair.proposed", "repair.approved", "repair.rejected"] });
    expect(evs.map((e) => [e.type, e.actor, e.stepId])).toEqual([
      ["repair.proposed", "agent", clickId],
      ["repair.approved", "human", clickId],
      ["repair.proposed", "agent", fillId],
      ["repair.rejected", "human", fillId],
    ]);
  });

  it("the repaired revision replays: the case that was blocked passes, and the failed assertion still fails", async () => {
    const h = await app.replays.start({ scenarioId });
    const run = await h.done;
    expect(run.replay).toMatchObject({ scenarioRevision: 4 });
    expect(run.cases.map((x) => [x.id, x.result])).toEqual([
      ["TC-01", "PASS"],
      ["TC-02", "FAIL"],
      ["TC-03", "BLOCKED"],
    ]);
  }, 30_000);
});
