import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("browser_handle_dialog", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const s = { sessionId: "default" };
  const out = () => app.sessions.primaryPage("default").getByTestId("out").textContent();
  const click = (name: string) => c.call("browser_click", { ...s, target: { role: "button", name } });
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}dialogs.html` });
  });
  beforeEach(async () => {
    await c.call("browser_navigate", { ...s, url: `${fx.url}dialogs.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("asserts dialog metadata, accepts an alert and returns the trigger's final result", async () => {
    const p = await click("Alert");
    expect(p.status).toBe("DIALOG_PENDING");
    expect(await c.call("browser_assert", { ...s, check: "dialog", expected: "Saved successfully", dialogType: "alert" })).toMatchObject({ status: "OK", passed: true });
    expect(await c.call("browser_assert", { ...s, check: "dialog", expected: "Error" })).toMatchObject({ status: "FAILED", actual: "alert: Saved successfully" });
    const h = await c.call("browser_handle_dialog", { dialogId: p.dialog, action: "accept" });
    expect(h).toMatchObject({ status: "OK", handled: p.dialog, action: "accept", trigger: { op: p.op, status: "OK" } });
    expect(await out()).toBe("after alert");
    expect((await c.call("browser_snapshot", s)).status).toBe("OK");
  });

  it("dismisses confirms and fills prompts", async () => {
    const cf = await click("Confirm");
    expect(cf).toMatchObject({ status: "DIALOG_PENDING", type: "confirm" });
    expect((await c.call("browser_handle_dialog", { dialogId: cf.dialog, action: "dismiss" })).status).toBe("OK");
    expect(await out()).toBe("cancelled");
    const pr = await click("Prompt");
    expect((await c.call("browser_handle_dialog", { dialogId: pr.dialog, action: "accept", promptText: "Eve" })).trigger.status).toBe("OK");
    expect(await out()).toBe("hello Eve");
  });

  it("reports a follow-up dialog of the same action without replaying it", async () => {
    const first = await click("Two dialogs");
    expect(first).toMatchObject({ status: "DIALOG_PENDING", type: "alert", message: "first" });
    const second = await c.call("browser_handle_dialog", { dialogId: first.dialog, action: "accept" });
    expect(second).toMatchObject({ status: "DIALOG_PENDING", handled: first.dialog, type: "confirm", message: "second", triggerOp: first.op, triggerStatus: "suspended" });
    expect(second.dialog).not.toBe(first.dialog);
    expect((await c.call("browser_handle_dialog", { dialogId: first.dialog, action: "accept" })).code).toBe("STALE_DIALOG");
    const done = await c.call("browser_handle_dialog", { dialogId: second.dialog, action: "accept" });
    expect(done).toMatchObject({ status: "OK", trigger: { op: first.op, status: "OK" } });
    expect(await out()).toBe("two dialogs true");
  });

  it("beforeunload: dismiss keeps the page and its state, accept leaves it", async () => {
    await click("Make dirty");
    await c.call("browser_fill", { ...s, target: { role: "textbox", name: "Notes" }, value: "draft" });
    const leave = () => c.call("browser_click", { ...s, target: { role: "link", name: "Leave page" } });
    const first = await leave();
    expect(first).toMatchObject({ status: "DIALOG_PENDING", type: "beforeunload" });
    expect(await c.call("browser_assert", { ...s, check: "dialog", expected: "", dialogType: "beforeunload" })).toMatchObject({ passed: true });
    expect((await c.call("browser_handle_dialog", { dialogId: first.dialog, action: "dismiss" })).status).toBe("OK");
    const page = app.sessions.primaryPage("default");
    expect(page.url()).toContain("dialogs.html");
    expect(await page.getByLabel("Notes").inputValue()).toBe("draft");
    const second = await leave();
    expect(second).toMatchObject({ status: "DIALOG_PENDING", type: "beforeunload" });
    expect((await c.call("browser_handle_dialog", { dialogId: second.dialog, action: "accept" })).status).toBe("OK");
    await page.waitForURL(/index\.html/);
    expect(await c.call("browser_assert", { ...s, check: "url", expected: "index.html" })).toMatchObject({ passed: true });
  });

  it("rejects unknown dialog IDs and prompt text on non-prompts", async () => {
    expect(await c.call("browser_handle_dialog", { dialogId: "d_unknown1", action: "accept" })).toMatchObject({ status: "ERROR", code: "STALE_DIALOG" });
    const a = await click("Alert");
    expect(await c.call("browser_handle_dialog", { dialogId: a.dialog, action: "accept", promptText: "x" })).toMatchObject({ code: "INVALID_ARGS" });
    expect((await c.call("browser_handle_dialog", { dialogId: a.dialog, action: "accept" })).status).toBe("OK");
  });
});
