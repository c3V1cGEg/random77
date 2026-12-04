import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("single-agent run attachment", () => {
  let app: App;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ timeouts: { attachmentLeaseMs: 1500 } }));
  });
  afterAll(async () => {
    await app.shutdown();
    await fx.close();
  });
  const open = (c: TestClient, run: string, sessionId: string) => c.call("browser_open", { run, sessionId, profileId: "default", url: `${fx.url}form.html` });

  it("replaces an agent only by explicit takeover and rejects the stale agent", async () => {
    const a = await connectClient(app, undefined, { run: false });
    const b = await connectClient(app, undefined, { run: false });
    const { run } = await a.call("test_run_start", { name: "Replace", mode: "autonomous" });
    expect((await b.call("test_run_attach", { run })).code).toBe("ATTACHED_ELSEWHERE");
    const took = await b.call("test_run_attach", { run, takeover: true });
    expect(took).toMatchObject({ status: "OK", replaced: true, attached: true });
    // The replaced agent is now stale: browser and run-mutating calls are rejected without side effects.
    expect(await a.call("browser_list", { run })).toMatchObject({ status: "BLOCKED", reason: "NOT_ATTACHED" });
    expect(await a.call("browser_navigate", { run, sessionId: "default", url: `${fx.url}index.html` })).toMatchObject({ status: "BLOCKED", reason: "NOT_ATTACHED" });
    expect(await a.call("test_run_event", { run, type: "note", summary: "stale" })).toMatchObject({ status: "BLOCKED", code: "NOT_ATTACHED" });
    expect(await a.call("test_run_finish", { run })).toMatchObject({ code: "NOT_ATTACHED" });
    expect((await b.call("test_run_event", { run, type: "note", summary: "fresh" })).status).toBe("OK");
    await b.call("test_run_finish", { run });
    await a.close();
    await b.close();
  });

  it("executes at most one run: attaching another run interrupts the previous one", async () => {
    const a = await connectClient(app, undefined, { run: false });
    const r1 = (await a.call("test_run_start", { name: "First", mode: "autonomous" })).run;
    const r2 = await a.call("test_run_start", { name: "Second", mode: "autonomous" });
    expect(r2.interrupted).toBe(r1);
    expect(await a.call("test_run_status", { run: r1 })).toMatchObject({ lifecycle: "interrupted", attached: false });
    expect(await a.call("browser_snapshot", { run: r1, sessionId: "default" })).toMatchObject({ status: "BLOCKED", reason: "RUN_NOT_ACTIVE" });
    const back = await a.call("test_run_attach", { run: r1 });
    expect(back).toMatchObject({ status: "OK", lifecycle: "active", interrupted: r2.run });
    expect((await a.call("test_run_list", {})).runs.find((r: { run: string }) => r.run === r2.run)).toMatchObject({ lifecycle: "interrupted", resumable: true });
    await a.call("test_run_finish", { run: r1 });
    await a.close();
  });

  it("lease expiry stops admission and leaves the run interrupted and resumable", async () => {
    const a = await connectClient(app, undefined, { run: false });
    const { run } = await a.call("test_run_start", { name: "Lease", mode: "autonomous" });
    await sleep(2200);
    expect(await a.call("browser_snapshot", { run, sessionId: "default" })).toMatchObject({ status: "BLOCKED", reason: "RUN_NOT_ACTIVE" });
    const st = await a.call("test_run_status", { run });
    expect(st).toMatchObject({ lifecycle: "interrupted", attached: false });
    const evs = (await a.call("test_run_read", { run, what: "events", types: ["run.interrupted"] })).events;
    expect(evs[0].summary).toContain("lease expired");
    expect((await a.call("test_run_attach", { run })).lifecycle).toBe("active");
    await a.call("test_run_finish", { run });
    await a.close();
  });

  it("disconnect during a mutation: admission stops, the action settles and is recorded, browsers stay open", async () => {
    const a = await connectClient(app, undefined, { run: false });
    const { run } = await a.call("test_run_start", { name: "Disconnect", mode: "autonomous" });
    expect((await open(a, run, "keep")).status).toBe("OK");
    const nav = a.call("browser_navigate", { run, sessionId: "keep", url: `${fx.url}slow-page?ms=1500` }).catch(() => undefined);
    await sleep(300);
    await a.close();
    await nav;
    // The run is interrupted as soon as the client is gone; the in-flight navigation still settles and is recorded once.
    const deadline = Date.now() + 5000;
    while (!app.runs.store.events(run).some((e) => e.tool === "browser_navigate") && Date.now() < deadline) await sleep(100);
    expect(app.runs.store.get(run).lifecycle).toBe("interrupted");
    const navEvents = app.runs.store.events(run).filter((e) => e.tool === "browser_navigate");
    expect(navEvents).toHaveLength(1);
    expect(navEvents[0]!.status).toBe("OK");
    expect(app.sessions.has("keep")).toBe(true);

    const b = await connectClient(app, undefined, { run: false });
    const att = await b.call("test_run_attach", { run });
    expect(att).toMatchObject({ status: "OK", lifecycle: "active" });
    const snap = await b.call("browser_snapshot", { run, sessionId: "keep" });
    expect(snap.status).toBe("OK");
    expect(JSON.stringify(snap)).toContain("Slow page");
    // Nothing was replayed: still exactly one navigate event.
    expect(app.runs.store.events(run).filter((e) => e.tool === "browser_navigate")).toHaveLength(1);
    await b.call("browser_close", { sessionId: "keep" });
    await b.close();
  });
});
