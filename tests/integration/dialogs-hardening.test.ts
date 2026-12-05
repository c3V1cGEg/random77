import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

/**
 * Dialogs in the awkward cases: nobody triggered them, the human closed them in the browser,
 * the agent holds an old ID, the run is paused, stepped or stopped, or the agent reconnects while
 * one is pending. The triggering action is never replayed and nothing deadlocks.
 */
describe("dialog hardening", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let cookie: string;
  const s = { sessionId: "default" };
  const page = () => app.sessions.primaryPage("default");
  const out = () => page().getByTestId("out").textContent();
  const click = (name: string, client = c) => client.call("browser_click", { ...s, target: { role: "button", name } });
  const control = async (action: string) =>
    fetch(`${app.url}api/runs/${c.run}/control`, {
      method: "POST",
      body: JSON.stringify({ action }),
      headers: { Cookie: cookie, "Content-Type": "application/json", "x-ui-token": app.uiSecret },
    });
  // A second DevTools client, opened before any dialog (attaching while one is open blocks).
  let human: import("playwright").CDPSession;
  /** What a human clicking OK or Cancel in Chrome does: the dialog closes without our API. */
  const closeManually = (accept: boolean) => human.send("Page.handleJavaScriptDialog", { accept });
  const until = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
    const end = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error("condition not reached");
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    cookie = `bt_ui=${encodeURIComponent(app.uiSecret)}`;
    c = await connectClient(app);
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}dialogs.html` });
    human = await page().context().newCDPSession(page());
    await human.send("Page.enable");
  });
  beforeEach(async () => {
    if (app.runs.store.get(c.run).control !== "RUNNING") await control("resume");
    for (const d of app.dialogs.forSession("default")) await c.call("browser_handle_dialog", { dialogId: d.id, action: "dismiss" });
    await c.call("browser_navigate", { ...s, url: `${fx.url}dialogs.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("an unexpected dialog blocks page work with its ID and is handled without a trigger", async () => {
    expect((await click("Delayed notice")).status).toBe("OK");
    await until(() => app.dialogs.current("default") !== undefined);
    const blocked = await c.call("browser_snapshot", s);
    expect(blocked).toMatchObject({ status: "BLOCKED", reason: "DIALOG_PENDING" });
    const d = app.dialogs.current("default")!;
    expect(blocked.error).toContain(d.id);
    expect(app.dialogs.toPayload(d)).toMatchObject({ triggerOp: "none", triggerStatus: "completed" });
    expect(await c.call("browser_handle_dialog", { dialogId: d.id, action: "accept" })).toMatchObject({ status: "OK", handled: d.id });
    expect((await c.call("browser_snapshot", s)).status).toBe("OK");
  });

  it("a dialog closed by the human in the browser releases the trigger and the queue; the old ID is stale", async () => {
    const p = await click("Count and ask");
    expect(p.status).toBe("DIALOG_PENDING");
    await closeManually(true);
    await until(() => app.dialogs.current("default") === undefined);
    await app.scheduler.whenIdle();
    expect(await out()).toBe("clicks 1 true");
    expect((await c.call("browser_snapshot", s)).status).toBe("OK");
    expect(await c.call("browser_handle_dialog", { dialogId: p.dialog, action: "accept" })).toMatchObject({ status: "ERROR", code: "STALE_DIALOG" });
    expect(await out()).toBe("clicks 1 true"); // not replayed
    const ev = app.runs.store.events(c.run, { types: ["dialog.resolved"] }).find((e) => e.actor === "human");
    expect(ev).toMatchObject({ actor: "human", data: { dialogId: p.dialog } });
  });

  it("an unexpected dialog closed manually unblocks the session", async () => {
    await click("Delayed notice");
    await until(() => app.dialogs.current("default") !== undefined);
    await closeManually(true);
    await until(() => app.dialogs.current("default") === undefined);
    expect((await c.call("browser_snapshot", s)).status).toBe("OK");
  });

  it("pause during a pending dialog: answering it needs a step, then the run is paused", async () => {
    const p = await click("Count and ask");
    expect(p.status).toBe("DIALOG_PENDING");
    expect((await (await control("pause")).json()).run.control).toBe("PAUSE_REQUESTED");
    expect(await c.call("browser_handle_dialog", { dialogId: p.dialog, action: "accept" })).toMatchObject({ status: "BLOCKED", reason: "PAUSE_REQUESTED" });
    // The trigger is in flight but suspended, so the human can grant one step for the answer.
    expect((await (await control("step")).json()).run.control).toBe("RUNNING");
    const h = await c.call("browser_handle_dialog", { dialogId: p.dialog, action: "accept" });
    expect(h).toMatchObject({ status: "OK", trigger: { status: "OK" } });
    expect(await out()).toBe("clicks 1 true");
    await until(() => app.runs.store.get(c.run).control === "PAUSED");
    expect(await c.call("browser_snapshot", s)).toMatchObject({ status: "BLOCKED", reason: "PAUSED" });
    expect((await (await control("step")).json()).run.control).toBe("RUNNING");
    expect((await c.call("browser_snapshot", s)).status).toBe("OK");
    expect(app.runs.store.get(c.run).control).toBe("PAUSED");
  });

  it("resume during a pending dialog is allowed while the suspended trigger is the only work in flight", async () => {
    const p = await click("Count and ask");
    expect((await (await control("pause")).json()).run.control).toBe("PAUSE_REQUESTED");
    expect((await (await control("resume")).json()).run.control).toBe("RUNNING");
    expect((await c.call("browser_handle_dialog", { dialogId: p.dialog, action: "dismiss" })).trigger.status).toBe("OK");
    expect(await out()).toBe("clicks 1 false");
  });

  it("stop during a pending dialog: the agent can no longer answer it, the human can; nothing hangs or is replayed", async () => {
    const p = await click("Count and ask");
    expect(p.status).toBe("DIALOG_PENDING");
    expect((await (await control("stop")).json()).run.control).toBe("STOPPED");
    expect(await c.call("browser_snapshot", s)).toMatchObject({ status: "BLOCKED" });
    expect(await c.call("browser_handle_dialog", { dialogId: p.dialog, action: "accept" })).toMatchObject({ status: "BLOCKED", reason: "STOPPED" });
    expect(app.pendingDialog(c.run)).toMatchObject({ dialog: p.dialog });
    await closeManually(false);
    await until(() => app.dialogs.current("default") === undefined);
    await app.scheduler.whenIdle();
    expect(await out()).toBe("clicks 1 false");
  });
});

describe("dialog pending across an agent reconnect", () => {
  it("a new client sees the pending dialog and handles it; the trigger is not replayed", async () => {
    const fx = await startFixtureServer();
    const app = await startTestApp();
    try {
      const a = await connectClient(app);
      await a.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}dialogs.html` });
      const p = await a.call("browser_click", { sessionId: "default", target: { role: "button", name: "Count and ask" } });
      expect(p.status).toBe("DIALOG_PENDING");
      await a.close();
      const b = await connectClient(app, undefined, { run: a.run });
      const st = await b.call("test_run_status", { run: a.run });
      expect(JSON.stringify(st)).toContain(p.dialog);
      expect(await b.call("browser_click", { sessionId: "default", target: { role: "button", name: "Count and ask" } })).toMatchObject({ status: "BLOCKED", reason: "DIALOG_PENDING" });
      expect((await b.call("browser_handle_dialog", { dialogId: p.dialog, action: "accept" })).status).toBe("OK");
      expect(await app.sessions.primaryPage("default").getByTestId("out").textContent()).toBe("clicks 1 true");
      await b.close();
    } finally {
      await app.shutdown();
      await fx.close();
    }
  });
});
