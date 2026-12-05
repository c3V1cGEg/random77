import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/**
 * The human's run control (HTTP, the same gate as an agent's run) applied to a replay while its
 * operations are queued or in flight.
 */
describe("run control during replay", () => {
  let fx: FixtureServer;
  let app: App;
  let cookie: string;
  let scenarioId: string;
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const api = (p: string, init: RequestInit = {}) =>
    fetch(`${app.url}api/${p}`, { ...init, headers: { Cookie: cookie, ...(init.body ? { "Content-Type": "application/json", "x-ui-token": app.uiSecret } : {}) } });
  const control = async (runId: string, action: string) => {
    const r = await api(`runs/${runId}/control`, { method: "POST", body: JSON.stringify({ action }) });
    return { status: r.status, ...((await r.json()) as { run: { control: string }; error?: string }) };
  };
  const stepTools = (runId: string) => app.runs.store.events(runId).filter((e) => e.tool && e.stepId && e.tool !== "browser_screenshot");
  const until = async (cond: () => boolean, ms = 10_000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error("condition not reached");
      await delay(20);
    }
  };

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ timeouts: { navigationMs: 15_000 } }));
    cookie = `bt_ui=${encodeURIComponent(app.uiSecret)}`;
    const c = await connectClient(app);
    const suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
    const doc = {
      schemaVersion: 1,
      title: "Slow then form",
      environment: { origins: [fx.origin] },
      roles: [{ id: "main", profileId: "default" }],
      cases: [
        {
          id: "TC-01",
          title: "Slow page, then the form",
          steps: [
            { id: "s1", op: "navigate", url: { literal: `${fx.url}slow-page?ms=1200` } },
            { id: "s2", op: "navigate", url: { literal: `${fx.url}form.html` } },
            { id: "s3", op: "fill", target: { label: "Name" }, value: { literal: "Ada" } },
            { id: "s4", op: "fill", target: { label: "Amount" }, value: { literal: "5" } },
            { id: "s5", op: "assert", check: "value", target: { label: "Name" }, expected: { literal: "Ada" } },
          ],
        },
        { id: "TC-02", title: "Second case", steps: [{ id: "t1", op: "assert", check: "value", target: { label: "Amount" }, expected: { literal: "5" } }] },
      ],
    };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    app.scenarios.approve(r.meta.id, 1, "lead");
    scenarioId = r.meta.id;
  });
  afterAll(async () => {
    await app?.shutdown();
    await fx.close();
  });

  it("HTTP and the UI stay responsive while a replay step is in flight", async () => {
    const h = await app.replays.start({ scenarioId });
    await until(() => app.runs.store.get(h.runId).replay?.position?.stepId === "s1");
    const latencies: number[] = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 800) {
      const s = Date.now();
      const [runs, detail, ui] = await Promise.all([api("runs"), api(`runs/${h.runId}`), fetch(app.url, { headers: { Cookie: cookie } })]);
      expect([runs.status, detail.status, ui.status]).toEqual([200, 200, 200]);
      latencies.push(Date.now() - s);
      await delay(50);
    }
    expect(Math.max(...latencies)).toBeLessThan(500);
    const rec = await h.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["PASS", "PASS"]);
  });

  it("pause during an in-flight step: the step completes, no further step runs until resume", async () => {
    const h = await app.replays.start({ scenarioId });
    await until(() => app.runs.store.get(h.runId).replay?.position?.stepId === "s1");
    await delay(200);
    expect((await control(h.runId, "pause")).run.control).toBe("PAUSE_REQUESTED");
    await until(() => app.runs.store.get(h.runId).control === "PAUSED");
    await delay(400);
    // s1 completed; s2 was refused by the gate without reaching the page and waits.
    expect(stepTools(h.runId).filter((e) => e.status === "OK").map((e) => e.stepId)).toEqual(["s1"]);
    expect(app.sessions.primaryPage("main").url()).toContain("slow-page");
    expect((await control(h.runId, "resume")).run.control).toBe("RUNNING");
    const rec = await h.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["PASS", "PASS"]);
    expect(stepTools(h.runId).filter((e) => e.status === "OK").map((e) => e.stepId)).toEqual(["s1", "s2", "s3", "s4", "s5", "t1"]);
  });

  it("step lets exactly one replay operation through at a time", async () => {
    const h = await app.replays.start({ scenarioId });
    await until(() => app.runs.store.get(h.runId).replay?.position?.stepId === "s1");
    await control(h.runId, "pause");
    await until(() => app.runs.store.get(h.runId).control === "PAUSED");
    const done = () => stepTools(h.runId).filter((e) => e.status === "OK").map((e) => e.stepId);
    expect(done()).toEqual(["s1"]);
    for (const next of ["s2", "s3", "s4"]) {
      expect((await control(h.runId, "step")).run.control).toBe("RUNNING");
      await until(() => done().includes(next) && app.runs.store.get(h.runId).control === "PAUSED");
      await delay(200);
      expect(done().at(-1)).toBe(next);
    }
    await expect(app.sessions.primaryPage("main").getByLabel("Amount").inputValue()).resolves.toBe("5");
    expect((await control(h.runId, "resume")).run.control).toBe("RUNNING");
    expect((await h.done).cases.map((c) => c.result)).toEqual(["PASS", "PASS"]);
  });

  it("stop while a step is in flight: it settles, nothing else runs, remaining cases are not run", async () => {
    const h = await app.replays.start({ scenarioId });
    await until(() => app.runs.store.get(h.runId).replay?.position?.stepId === "s1");
    await delay(200);
    expect((await control(h.runId, "stop")).run.control).toBe("STOPPED");
    const rec = await h.done;
    expect(rec.lifecycle).toBe("stopped");
    expect(rec.outcome).toMatch(/^stopped by the human/);
    expect(rec.cases.map((c) => c.result)).toEqual(["NOT_RUN", "NOT_RUN"]);
    // The next step was refused by the gate and never reached the page.
    expect(stepTools(h.runId).map((e) => [e.stepId, e.status])).toEqual([
      ["s1", "OK"],
      ["s2", "BLOCKED:STOPPED"],
    ]);
    expect(app.sessions.primaryPage("main").url()).toContain("slow-page");
    expect(rec.replay!.position).toBeUndefined();
  });

  it("stop while the replay waits at a checkpoint ends the wait; the browser queue stays free meanwhile", async () => {
    const c = await connectClient(app);
    const suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
    const doc = {
      schemaVersion: 1,
      title: "Checkpoint",
      environment: { origins: [fx.origin] },
      roles: [{ id: "main", profileId: "default" }],
      cases: [{ id: "TC-01", title: "Manual", steps: [{ id: "s1", op: "navigate", url: { literal: `${fx.url}form.html` } }, { id: "cp", op: "checkpoint", instruction: "Do it", expectedState: "Done" }] }],
    };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    app.scenarios.approve(r.meta.id, 1, "lead");
    const h = await app.replays.start({ scenarioId: r.meta.id });
    await until(() => app.replays.checkpoints.waiting(h.runId) === "cp");
    // Waiting for the human does not hold the browser queue.
    const t0 = Date.now();
    await app.sessions.primaryPage("main").getByLabel("Name").fill("by hand");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect((await control(h.runId, "stop")).run.control).toBe("STOPPED");
    const rec = await h.done;
    expect(rec.outcome).toMatch(/^stopped by the human/);
    expect(rec.replay!.checkpoint).toBeUndefined();
    expect(app.runs.store.events(h.runId, { types: ["checkpoint"] }).map((e) => e.status)).toEqual(["waiting", "stopped"]);
  });
});
