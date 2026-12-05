import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { ReplayError } from "../../src/server/replay/engine.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

/** sha256 of every file under `dir`, by relative path. */
function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = path.join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out[path.relative(dir, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

describe("ReplayEngine", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let scenarioId: string;
  let sourceRun: string;
  let sourceHashes: Record<string, string>;
  type Doc = { cases: { steps: Record<string, any>[] }[] } & Record<string, unknown>;
  let doc: Doc;

  /** Saves `doc` as a new approved revision and returns its number. */
  const approved = (d: Doc, note: string): number => {
    const r = app.scenarios.addRevision(scenarioId, { doc: d, createdBy: "lead", note });
    app.scenarios.approve(scenarioId, r.revision.revision, "lead");
    return r.revision.revision;
  };

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    sourceRun = c.run;
    const s = { sessionId: "default" };
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}form.html` });
    expect((await c.call("browser_navigate", { ...s, url: `${fx.url}form.html` })).status).toBe("OK");
    expect((await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "Bob" })).status).toBe("OK");
    expect((await c.call("browser_fill", { ...s, target: { label: "Amount" }, value: "12" })).status).toBe("OK");
    expect((await c.call("browser_select_option", { ...s, target: { label: "Kind" }, values: ["travel"] })).status).toBe("OK");
    expect((await c.call("browser_click", { ...s, target: { role: "button", name: "Submit" } })).status).toBe("OK");
    expect((await c.call("browser_assert", { ...s, check: "text", target: { testId: "result" }, expected: "Saved: Bob / 12 / travel" })).passed).toBe(true);
    expect((await c.call("test_run_finish", { run: sourceRun })).status).toBe("OK");
    const rec = await c.call("scenario_record", { run: sourceRun });
    expect(rec).toMatchObject({ status: "OK", revision: 1, gaps: [] });
    scenarioId = rec.scenario;
    doc = (await c.call("scenario_get", { scenario: scenarioId })).document;
    sourceHashes = hashTree(app.runs.store.runDir(sourceRun));
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("refuses a scenario without an approved revision", async () => {
    await expect(app.replays.start({ scenarioId })).rejects.toMatchObject({ code: "NOT_APPROVED" });
    await expect(app.replays.start({ scenarioId, revision: 1 })).rejects.toBeInstanceOf(ReplayError);
    await expect(app.replays.start({ scenarioId: "sc_missing1" })).rejects.toMatchObject({ code: "SCENARIO_NOT_FOUND" });
  });

  it("replays an approved revision to a new linked run that passes", async () => {
    app.scenarios.approve(scenarioId, 1, "lead");
    const { runId, done } = await app.replays.start({ scenarioId });
    expect(runId).not.toBe(sourceRun);
    const rec = await done;
    expect(rec.lifecycle).toBe("completed");
    expect(rec.mode).toBe("replay");
    expect(rec.replay).toMatchObject({ scenarioId, scenarioRevision: 1, replayOf: sourceRun, sha256: app.scenarios.refFor(scenarioId, 1).sha256 });
    expect(rec.replay?.position).toBeUndefined();
    expect(rec.cases.map((x) => x.result)).toEqual(rec.cases.map(() => "PASS"));
    expect(existsSync(path.join(app.runs.store.runDir(runId), "scenario.json"))).toBe(true);

    const tools = app.runs.store.events(runId).filter((e) => e.type === "action" || e.type === "assertion");
    expect(tools.length).toBeGreaterThanOrEqual(6);
    for (const e of tools) expect(e.actor).toBe("replay");
    const stepIds = doc.cases.flatMap((x) => x.steps.map((st) => st.id));
    expect(tools.filter((e) => e.stepId).map((e) => e.stepId)).toEqual(expect.arrayContaining(stepIds));
    expect(app.runs.attachedClient(runId)).toBeUndefined();
  });

  it("fails the case when an assertion does not hold", async () => {
    const d = structuredClone(doc);
    const a = d.cases[0]!.steps.find((st) => st.op === "assert")!;
    a.expected = { literal: "Saved: Alice" };
    const revision = approved(d, "expect a different name");
    const rec = await (await app.replays.start({ scenarioId, revision })).done;
    expect(rec.cases[0]).toMatchObject({ result: "FAIL" });
    expect(rec.cases[0]!.note).toContain(a.id);
  });

  it("blocks without acting when a target cannot be found", async () => {
    const d = structuredClone(doc);
    const click = d.cases[0]!.steps.find((st) => st.op === "click")!;
    click.target = { role: "button", name: "Send for approval" };
    click.timeoutMs = 500;
    const revision = approved(d, "renamed button");
    const { runId, done } = await app.replays.start({ scenarioId, revision });
    const rec = await done;
    expect(rec.cases[0]).toMatchObject({ result: "BLOCKED" });
    const evs = app.runs.store.events(runId);
    const miss = evs.find((e) => e.stepId === click.id);
    expect(miss).toMatchObject({ actor: "replay", status: "ERROR:TARGET_MISSING" });
    expect(miss?.evidence?.[0]).toMatch(/^screenshots\//);
    expect(existsSync(path.join(app.runs.store.runDir(runId), miss!.evidence![0]!))).toBe(true);
    // No click was executed, and nothing after it.
    expect(evs.filter((e) => e.tool === "browser_click")).toEqual([]);
    expect(evs.filter((e) => e.tool === "browser_assert")).toEqual([]);
  });

  it("refuses to start while another run is executing, and agents cannot start runs during a replay", async () => {
    const other = await connectClient(app);
    try {
      await expect(app.replays.start({ scenarioId })).rejects.toMatchObject({ code: "REPLAY_BUSY" });
    } finally {
      await other.call("test_run_finish", { run: other.run });
      await other.close();
    }
    const { runId, done } = await app.replays.start({ scenarioId });
    const blocked = await c.call("test_run_start", { name: "x", suite: "tests", mode: "autonomous" });
    const attach = await c.call("test_run_attach", { run: runId, takeover: true });
    await done;
    expect(blocked).toMatchObject({ status: "BLOCKED", code: "REPLAY_RUNNING" });
    expect(attach.status).not.toBe("OK");
  });

  it("leaves the source run folder byte-identical", () => {
    expect(hashTree(app.runs.store.runDir(sourceRun))).toEqual(sourceHashes);
  });
});
