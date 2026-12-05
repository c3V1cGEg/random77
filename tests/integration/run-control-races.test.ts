import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/**
 * Races between the agent (MCP), the human (HTTP controls and UI) and a second MCP client, with a
 * real browser: controls applied while operations are queued or in flight, no overlapping
 * mutations, and an HTTP side that stays responsive while the browser is busy.
 */
describe("run control and request races", () => {
  let fx: FixtureServer;
  let app: App;
  let c: TestClient;
  let cookie: string;
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const api = (p: string, init: RequestInit = {}) =>
    fetch(`${app.url}api/${p}`, {
      ...init,
      headers: { Cookie: cookie, ...(init.body ? { "Content-Type": "application/json", "x-ui-token": app.uiSecret } : {}) },
    });
  const control = async (action: string) => (await (await api(`runs/${c.run}/control`, { method: "POST", body: JSON.stringify({ action }) })).json()) as { run: { control: string }; error?: string };
  const value = (sessionId: string) => app.sessions.primaryPage(sessionId).getByLabel("Name").inputValue();
  const fill = (sessionId: string, v: string) => c.call("browser_fill", { sessionId, target: { label: "Name" }, value: v });
  const slowNav = (sessionId: string, ms: number) => c.call("browser_navigate", { sessionId, url: `${fx.url}slow-page?ms=${ms}` });
  const toForm = async (...ids: string[]) => {
    for (const id of ids) expect((await c.call("browser_navigate", { sessionId: id, url: `${fx.url}form.html` })).status).toBe("OK");
  };

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ profiles: [{ id: "a" }, { id: "b" }], timeouts: { navigationMs: 15_000 } }));
    cookie = `bt_ui=${encodeURIComponent(app.uiSecret)}`;
    c = await connectClient(app);
    for (const id of ["a", "b"]) expect((await c.call("browser_open", { sessionId: id, profileId: id, url: `${fx.url}form.html` })).status).toBe("OK");
  });
  afterAll(async () => {
    await c?.close();
    await app?.shutdown();
    await fx.close();
  });

  it("HTTP, the UI and a second MCP client stay responsive while a browser operation runs", async () => {
    const other = await connectClient(app, undefined, { run: false });
    try {
      const busy = slowNav("a", 2000);
      const queued = fill("b", "queued behind the slow navigation");
      const latencies: number[] = [];
      const t0 = Date.now();
      while (Date.now() - t0 < 1500) {
        const s = Date.now();
        const [runs, detail, ui, status] = await Promise.all([
          api("runs"),
          api(`runs/${c.run}`),
          fetch(app.url, { headers: { Cookie: cookie } }),
          other.call("test_run_status", { run: c.run }),
        ]);
        expect([runs.status, detail.status, ui.status]).toEqual([200, 200, 200]);
        expect(status.run ?? status.id ?? status.status).toBeDefined();
        latencies.push(Date.now() - s);
        await delay(50);
      }
      // The browser queue is busy for 2 s; the server's other requests are not held up by it.
      expect(Math.max(...latencies)).toBeLessThan(500);
      expect((await busy).status).toBe("OK");
      expect((await queued).status).toBe("OK");
      expect(await value("b")).toBe("queued behind the slow navigation");
    } finally {
      await other.close();
      await toForm("a");
    }
  });

  it("mutations never overlap, across sessions and with concurrent callers", async () => {
    const since = app.runs.store.get(c.run).lastSeq;
    const calls = [];
    for (let i = 0; i < 6; i++) calls.push(fill(i % 2 ? "b" : "a", `v${i}`), c.call("browser_click", { sessionId: i % 2 ? "a" : "b", target: { role: "textbox", name: "Name" } }));
    calls.push(slowNav("a", 300));
    expect((await Promise.all(calls)).map((r) => r.status)).toEqual(Array(calls.length).fill("OK"));
    const evs = app.runs.store.events(c.run, { afterSeq: since }).filter((e) => e.type === "action" && e.durationMs !== undefined);
    expect(evs.length).toBe(calls.length);
    const spans = evs.map((e) => ({ end: Date.parse(e.ts), start: Date.parse(e.ts) - e.durationMs! })).sort((x, y) => x.start - y.start);
    // Each starts after the previous one ended (1 ms rounding allowed).
    for (let i = 1; i < spans.length; i++) expect(spans[i]!.start).toBeGreaterThanOrEqual(spans[i - 1]!.end - 1);
    await toForm("a");
  });

  it("pause while an operation is in flight: it completes, queued mutations are blocked without effect", async () => {
    await fill("b", "before pause");
    const inFlight = slowNav("a", 1200);
    await delay(200);
    const queued = fill("b", "must not happen");
    await delay(50);
    expect((await control("pause")).run.control).toBe("PAUSE_REQUESTED");
    expect((await inFlight).status).toBe("OK");
    expect(await queued).toMatchObject({ status: "BLOCKED", reason: expect.stringMatching(/^PAUSE/) });
    expect(app.runs.store.get(c.run).control).toBe("PAUSED");
    expect(await value("b")).toBe("before pause");
    // A paused run blocks observations too, until it is resumed or stepped; nothing reaches the page.
    expect(await c.call("browser_snapshot", { sessionId: "a" })).toMatchObject({ status: "BLOCKED", reason: "PAUSED" });
    expect(await fill("a", "x")).toMatchObject({ status: "BLOCKED", reason: "PAUSED" });
    expect((await control("resume")).run.control).toBe("RUNNING");
    await toForm("a");
  });

  it("step with several queued operations lets exactly one through", async () => {
    await fill("a", "a0");
    await fill("b", "b0");
    expect((await control("pause")).run.control).toBe("PAUSED");
    expect((await control("step")).run.control).toBe("RUNNING");
    const results = await Promise.all([fill("a", "a1"), fill("b", "b1"), fill("a", "a2")]);
    expect(results.filter((r) => r.status === "OK")).toHaveLength(1);
    expect(results.filter((r) => r.status === "BLOCKED")).toHaveLength(2);
    expect(results[0]!.status).toBe("OK"); // FIFO: the first queued one is the one that ran
    expect([await value("a"), await value("b")]).toEqual(["a1", "b0"]);
    expect(app.runs.store.get(c.run).control).toBe("PAUSED");
    // Step while an operation is in flight is refused.
    expect((await control("step")).run.control).toBe("RUNNING");
    const slow = slowNav("b", 800);
    await delay(150);
    const second = await api(`runs/${c.run}/control`, { method: "POST", body: JSON.stringify({ action: "step" }) });
    expect(second.status).toBe(409);
    expect((await slow).status).toBe("OK");
    expect(app.runs.store.get(c.run).control).toBe("PAUSED");
    expect((await control("resume")).run.control).toBe("RUNNING");
    await toForm("b");
  });

  it("stop while operations are queued: in-flight work settles, queued work is blocked, close still works", async () => {
    await fill("a", "before stop");
    const inFlight = slowNav("b", 1000);
    await delay(150);
    const queued = [fill("a", "after stop 1"), c.call("browser_snapshot", { sessionId: "a" }), fill("a", "after stop 2")];
    await delay(50);
    const stopped = await control("stop");
    expect(stopped.run.control).toBe("STOPPED");
    expect((await inFlight).status).toBe("OK");
    for (const r of await Promise.all(queued)) expect(r).toMatchObject({ status: "BLOCKED", reason: "STOPPED" });
    expect(await value("a")).toBe("before stop");
    // A stop is terminal for browser work, but sessions can still be closed.
    expect((await c.call("browser_close", { sessionId: "b" })).status).toBe("OK");
    expect((await control("resume")).error ?? "").not.toBe("");
  });
});
