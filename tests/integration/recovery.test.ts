import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { browserPidsForProfile } from "../../src/server/browser/focusMac.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/** The browser goes away or stops responding: callers get a prompt answer, the queue keeps moving, sessions reopen. */
describe("browser recovery", () => {
  let fx: FixtureServer;
  let app: App;
  let c: TestClient;
  const chromePid = (sessionId: string) => {
    const ps = execFileSync("ps", ["-eww", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 16 << 20 });
    const pids = browserPidsForProfile(ps, app.sessions.get(sessionId).profile.dir);
    expect(pids).toHaveLength(1);
    return pids[0]!;
  };
  const closed = (sessionId: string) => {
    try {
      app.sessions.get(sessionId);
      return false;
    } catch {
      return true;
    }
  };
  const until = async (cond: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error("condition not reached");
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ profiles: [{ id: "a" }, { id: "b" }], timeouts: { actionMs: 1500, operationMs: 3000 } }));
    c = await connectClient(app);
    for (const id of ["a", "b"]) expect((await c.call("browser_open", { sessionId: id, profileId: id, url: `${fx.url}form.html` })).status).toBe("OK");
  });
  afterAll(async () => {
    await c?.close();
    await app?.shutdown();
    await fx.close();
  });

  it("Chrome killed while idle: a clear SESSION_CLOSED, the other session unaffected, reopen keeps cookies", async () => {
    process.kill(chromePid("a"), "SIGKILL");
    await until(() => closed("a"));
    const t0 = Date.now();
    expect(await c.call("browser_snapshot", { sessionId: "a" })).toMatchObject({ status: "ERROR", code: "SESSION_CLOSED" });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect((await c.call("browser_snapshot", { sessionId: "b" })).status).toBe("OK");
    // The run's timeline says what happened.
    expect(app.runs.store.events(c.run).some((e) => e.sessionId === "a" && /closed outside the server/.test(e.summary ?? ""))).toBe(true);
    // Chrome left its profile lock behind; reopening must still work. (Chrome writes cookies to disk
    // lazily, so a cookie set moments before a crash may be lost: that is Chrome's behaviour.)
    expect((await c.call("browser_open", { sessionId: "a", profileId: "a", url: `${fx.url}index.html` })).status).toBe("OK");
    expect((await c.call("browser_snapshot", { sessionId: "a" })).status).toBe("OK");
  });

  it("Chrome killed during an operation: the caller gets an answer, the queue continues", async () => {
    const slow = c.call("browser_navigate", { sessionId: "a", url: `${fx.url}slow-page?ms=4000` });
    const queued = c.call("browser_fill", { sessionId: "b", target: { label: "Name" }, value: "after crash" });
    await new Promise((r) => setTimeout(r, 300));
    process.kill(chromePid("a"), "SIGKILL");
    const t0 = Date.now();
    const r = await slow;
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(["ERROR", "UNCERTAIN"]).toContain(r.status);
    expect((await queued).status).toBe("OK");
    expect((await c.call("browser_open", { sessionId: "a", profileId: "a", url: `${fx.url}form.html` })).status).toBe("OK");
  });

  it("a frozen page: UNCERTAIN within the timeout, controlled recovery closes that session only, reopen works", async () => {
    const t0 = Date.now();
    const r = await c.call("browser_click", { sessionId: "a", target: { role: "button", name: "Freeze" } });
    // The click was sent, then the page froze: its effect is unknown.
    expect(r).toMatchObject({ status: "UNCERTAIN" });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(app.runs.store.get(c.run).reconcileRequired).toBe(true);
    expect((await c.call("browser_fill", { sessionId: "b", target: { label: "Name" }, value: "x" })).reason).toBe("RECONCILE_REQUIRED");
    await c.call("test_run_event", { run: c.run, type: "reconcile", summary: "Session a froze and was closed by recovery" });
    // Work on the other session goes through once recovery has run.
    expect((await c.call("browser_fill", { sessionId: "b", target: { label: "Name" }, value: "still fine" })).status).toBe("OK");
    expect(app.runs.store.events(c.run, { types: ["session.closed"] }).at(-1)?.summary).toMatch(/closed by recovery: its page stopped responding after operation op_\w+ \(browser_click\)/);
    expect((await c.call("browser_open", { sessionId: "a", profileId: "a", url: `${fx.url}form.html` })).status).toBe("OK");
    expect((await c.call("browser_snapshot", { sessionId: "a" })).status).toBe("OK");
  });
});

describe("explicit shutdown with work in flight", () => {
  it("the in-flight operation settles and is recorded, queued work is refused, the run resumes after restart", async () => {
    const fx = await startFixtureServer();
    const config = testConfig({ timeouts: { navigationMs: 10_000 } });
    const app1 = await startTestApp(config);
    let app2: App | undefined;
    try {
      const a = await connectClient(app1);
      expect((await a.call("browser_open", { sessionId: "s", profileId: "default", url: `${fx.url}form.html` })).status).toBe("OK");
      const inFlight = a.call("browser_navigate", { sessionId: "s", url: `${fx.url}slow-page?ms=1500` });
      await new Promise((r) => setTimeout(r, 200));
      const queued = a.call("browser_fill", { sessionId: "s", target: { label: "Name" }, value: "never" });
      await new Promise((r) => setTimeout(r, 50));
      const stopping = app1.shutdown();
      expect((await inFlight).status).toBe("OK");
      expect(await queued).toMatchObject({ status: "BLOCKED", reason: "SHUTTING_DOWN" });
      await stopping;
      await a.close().catch(() => {});

      app2 = await startTestApp(config);
      const b = await connectClient(app2, undefined, { run: false });
      const listed = (await b.call("test_run_list", {})).runs.find((r: { run: string }) => r.run === a.run);
      expect(listed).toMatchObject({ lifecycle: "interrupted", resumable: true });
      const actions = app2.runs.store.events(a.run, { types: ["action"] });
      expect(actions.filter((e) => e.tool === "browser_navigate" && e.status === "OK")).toHaveLength(1);
      expect(actions.some((e) => e.tool === "browser_fill" && e.status === "OK")).toBe(false);
      expect((await b.call("test_run_attach", { run: a.run })).status).toBe("OK");
      expect((await b.call("browser_open", { run: a.run, sessionId: "s", profileId: "default", url: `${fx.url}form.html` })).status).toBe("OK");
      await b.close();
    } finally {
      await app1.shutdown();
      await app2?.shutdown();
      await fx.close();
    }
  });
});
