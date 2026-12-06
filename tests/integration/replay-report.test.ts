import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { buildReportData, renderMarkdown, type JsonReport } from "../../src/server/reporting/report.js";
import type { Scenario } from "../../src/shared/scenario.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/** Path → sha256 of every file under a directory. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

/** The replay report: built from the recorded events of the replay run, never by re-running, and never touching the source run. */
describe("replay report", () => {
  let fx: FixtureServer;
  let app: App;
  let sourceRun: string;
  let scenarioId: string;
  let replayRun: string;
  let sourceBefore: Record<string, string>;

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ timeouts: { actionMs: 2000, operationMs: 4000 } }));
    const c = await connectClient(app);
    sourceRun = c.run;
    const s = { sessionId: "main" };
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}form.html` });
    await c.call("test_run_event", { run: c.run, type: "case_start", caseId: "TC-01", title: "The form keeps what was entered" });
    await c.call("browser_navigate", { ...s, url: `${fx.url}form.html` });
    await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "Ada" });
    expect((await c.call("browser_assert", { ...s, check: "value", target: { label: "Name" }, expected: "Ada" })).passed).toBe(true);
    await c.call("test_run_event", { run: c.run, type: "case_result", caseId: "TC-01", result: "PASS" });
    await c.call("test_run_finish", { run: c.run });
    const rec = await c.call("scenario_record", { run: c.run });
    expect(rec.gaps).toEqual([]);
    scenarioId = rec.scenario as string;
    await c.close();
    sourceBefore = tree(app.runs.store.runDir(sourceRun));

    // r2: a generated name, an amount parameter, a checkpoint, a check that now fails, and cleanup.
    const doc = structuredClone(app.scenarios.read(scenarioId, 1).scenario) as Scenario;
    const steps = doc.cases[0]!.steps;
    const fill = steps.find((x) => x.op === "fill")!;
    if (fill.op === "fill") fill.value = { generate: { kind: "text", prefix: "Gen" } };
    const check = steps.find((x) => x.op === "assert")!;
    steps.splice(
      steps.indexOf(check),
      0,
      { id: "amt", op: "fill", target: { label: "Amount" }, value: { param: "amount" } },
      { id: "cp", op: "checkpoint", instruction: "Tick Urgent in the browser", expectedState: "Urgent is checked" },
    );
    doc.params = [{ name: "amount", required: true }];
    doc.cleanup = { policy: "best_effort", steps: [{ id: "c1", op: "navigate", url: { literal: `${fx.url}form.html` } }] };
    const r2 = app.scenarios.addRevision(scenarioId, { doc, note: "generated name, amount, checkpoint", createdBy: "lead" });
    expect(r2.revision.gaps).toEqual([]);
    app.scenarios.approve(scenarioId, 2, "lead");

    const h = await app.replays.start({ scenarioId, params: { amount: "42" } });
    replayRun = h.runId;
    for (let i = 0; i < 400 && app.replays.checkpoints.waiting(replayRun) !== "cp"; i++) await new Promise((r) => setTimeout(r, 25));
    await app.sessions.page("main").page.getByLabel("Urgent").check();
    app.replays.confirmCheckpoint(replayRun, { note: "Ticked Urgent by hand", by: "lead" });
    expect((await h.done).cases[0]).toMatchObject({ result: "FAIL" });
  }, 60_000);
  afterAll(async () => {
    await app?.shutdown();
    await fx?.close();
  });

  it("covers source and new run, revision, environment, steps with locators, expected versus observed, generated data, checkpoints and cleanup", async () => {
    const eventsBefore = app.runs.store.events(replayRun).length;
    const c = await connectClient(app, { run: false });
    const r = await c.call("test_run_report", { run: replayRun, json: true });
    await c.close();
    expect(r.status).toBe("OK");
    const dir = app.runs.store.runDir(replayRun);
    const md = fs.readFileSync(path.join(dir, "report.md"), "utf8");
    const json = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8")) as JsonReport;

    // Nothing ran again: the only new event is the report's own.
    const after = app.runs.store.events(replayRun);
    expect(after.slice(eventsBefore).map((e) => e.type)).toEqual(["report.generated"]);

    const rep = json.replay!;
    expect(rep).toMatchObject({
      scenario: { id: scenarioId, revision: 2, available: true },
      sourceRun,
      params: { amount: "42" },
      environment: { origins: [fx.origin], roles: [{ id: "main", profileId: "default" }] },
      cleanup: { policy: "best_effort" },
    });
    expect(rep.cleanup.events.length).toBeGreaterThan(0);
    const fillName = rep.steps.find((x) => x.op === "fill" && x.locator?.includes("Name"))!;
    expect(fillName).toMatchObject({ caseId: "TC-01", role: "main", status: "OK" });
    expect(fillName.locator).toBe(JSON.stringify({ label: "Name" }));
    const assert = rep.steps.find((x) => x.op === "assert")!;
    expect(assert.status).toMatch(/^FAILED/);
    expect(assert.expected).toContain("Ada");
    expect(assert.observed).toContain("Gen");
    expect(assert.seqs.length).toBeGreaterThan(0);
    expect(rep.steps.find((x) => x.caseId === "cleanup")).toMatchObject({ stepId: "c1", status: "OK" });
    expect(rep.checkpoints).toEqual([expect.objectContaining({ caseId: "TC-01", stepId: "cp", status: "passed", instruction: "Tick Urgent in the browser", note: "Ticked Urgent by hand" })]);

    // Generated values: reproducible from seed and clock, shown redacted.
    const generated = app.runs.store.get(replayRun).replay!.data!.values[0]!.value;
    expect(rep.data).toMatchObject({ seed: app.runs.store.get(replayRun).replay!.data!.seed, values: [{ rule: "text", value: `${generated.slice(0, 2)}${"•".repeat(Math.min(10, generated.length - 2))}` }] });
    expect(JSON.stringify(rep.data)).not.toContain(generated);
    for (const h of ["## Replay", "### Steps as executed", "### Generated test data", "### Checkpoints", "### Replay cleanup"]) expect(md).toContain(h);
    expect(md).toContain(`| Source run | \`${sourceRun}\` |`);
    expect(md).toContain("| Revision | r2 ");
    expect(md).toContain("human note: Ticked Urgent by hand");
    expect(md).toContain("Policy: best effort.");
    const dataSection = md.slice(md.indexOf("### Generated test data"), md.indexOf("### Checkpoints"));
    expect(dataSection).toMatch(/ text: Ge•+/);
    expect(dataSection).not.toContain(generated);

    // Generating the replay's report and comparing it left the source run exactly as it was.
    expect((await fetch(`${app.url}api/runs/${replayRun}/compare`)).status).toBe(200);
    expect(tree(app.runs.store.runDir(sourceRun))).toEqual(sourceBefore);
  });

  it("writes the report over HTTP for the human, once the run has finished", async () => {
    const post = (id: string) => fetch(`${app.url}api/runs/${id}/report`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const get = async (id: string) => (await fetch(`${app.url}api/runs/${id}/report`)).json() as Promise<{ markdown: string; throughSeq: number; files: string[]; saved?: { throughSeq: number; stale: boolean } }>;
    const before = tree(app.runs.store.runDir(replayRun));
    const preview = await get(replayRun);
    expect(preview.markdown).toContain("## Replay");
    expect(preview.throughSeq).toBeGreaterThan(0);
    // Reading the report writes nothing.
    expect(tree(app.runs.store.runDir(replayRun))).toEqual(before);
    const res = await post(replayRun);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ path: "report.md", jsonPath: "report.json", counts: { FAIL: 1 } });
    const after = await get(replayRun);
    expect(after.files).toEqual(["report.md", "report.json"]);
    expect(after.saved).toMatchObject({ throughSeq: preview.throughSeq, stale: false });
    // A later note makes the saved files old.
    app.runs.event(replayRun, { type: "note", actor: "human", summary: "late note" });
    expect((await get(replayRun)).saved?.stale).toBe(true);
    const active = await connectClient(app);
    expect((await post(active.run)).status).toBe(409);
    // An active run has a preview.
    expect((await get(active.run)).markdown).toContain("#");
    await active.close();
    // A cross-site form (not JSON) cannot trigger it.
    expect((await fetch(`${app.url}api/runs/${replayRun}/report`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" })).status).toBe(415);
  });

  it("says so when the scenario revision cannot be read, and still lists checkpoints from the events", () => {
    const run = app.runs.store.get(replayRun);
    const data = buildReportData({ run, events: app.runs.store.events(replayRun), plan: "", scenarioUnavailable: "revision 2 of sc was changed on disk" });
    expect(data.replay).toMatchObject({ scenario: { available: false, unavailableReason: "revision 2 of sc was changed on disk" }, steps: [] });
    expect(data.replay!.checkpoints).toEqual([expect.objectContaining({ stepId: "cp", status: "passed", note: "Ticked Urgent by hand" })]);
    expect(data.limitations.join(" ")).toMatch(/scenario revision could not be read/);
    const md = renderMarkdown(data);
    expect(md).toContain("> The scenario revision is not available (revision 2 of sc was changed on disk)");
    // A run that is not a replay has no replay section.
    expect(buildReportData({ run: app.runs.store.get(sourceRun), events: app.runs.store.events(sourceRun), plan: "" }).replay).toBeUndefined();
  });
});
