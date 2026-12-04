import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("dialog interception and suspension", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const s = { sessionId: "default" };
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}dialogs.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("suspends the triggering click with a compact DIALOG_PENDING and does not auto-dismiss", async () => {
    const r = await c.call("browser_click", { ...s, target: { role: "button", name: "Prompt" } });
    expect(r).toMatchObject({ status: "DIALOG_PENDING", session: "default", page: "p1", type: "prompt", message: "Your name?", defaultValue: "guest", triggerStatus: "suspended" });
    expect(r.dialog).toMatch(/^d_/);
    expect(r.triggerOp).toBe(r.op);
    // Dialog still open: nothing happened on the page yet.
    expect(app.dialogs.current("default")?.id).toBe(r.dialog);
    expect(app.scheduler.suspendedOperationId).toBe(r.op);
  });

  it("blocks other page operations while the dialog is pending, but allows lifecycle/list", async () => {
    expect(await c.call("browser_fill", { ...s, target: { label: "Notes" }, value: "x" })).toMatchObject({ status: "BLOCKED", reason: "DIALOG_PENDING" });
    expect(await c.call("browser_snapshot", s)).toMatchObject({ status: "BLOCKED", reason: "DIALOG_PENDING" });
    expect((await c.call("browser_list")).status).toBe("BLOCKED");
    const d = app.dialogs.current("default")!;
    await d.dialog.accept("Ann");
    app.dialogs.resolve(d.id);
    await app.scheduler.whenIdle();
    expect(app.scheduler.suspendedOperationId).toBeNull();
    expect(await app.sessions.primaryPage("default").getByTestId("out").textContent()).toBe("hello Ann");
    expect((await c.call("browser_list")).status).toBe("OK");
  });
});
