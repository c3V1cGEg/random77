import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("navigation and action tools", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const s = { sessionId: "default" };
  const page = () => app.sessions.primaryPage("default");
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { ...s, profileId: "default" });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("navigates (policy enforced) and fills, selects, clicks with semantic targets", async () => {
    const nav = await c.call("browser_navigate", { ...s, url: `${fx.url}form.html` });
    expect(nav).toMatchObject({ status: "OK", title: "Fixture Form" });
    expect(await c.call("browser_navigate", { ...s, url: "https://example.com/" })).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
    expect(await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "Alice" })).toEqual({ status: "OK", op: expect.any(String) });
    expect((await c.call("browser_fill", { ...s, target: { label: "Amount" }, value: "250" })).status).toBe("OK");
    expect((await c.call("browser_select_option", { ...s, target: { label: "Kind" }, values: ["Travel"] })).status).toBe("OK");
    expect((await c.call("browser_click", { ...s, target: { role: "checkbox", name: "Urgent" } })).status).toBe("OK");
    expect((await c.call("browser_click", { ...s, target: { role: "button", name: "Submit" } })).status).toBe("OK");
    expect(await page().getByTestId("result").textContent()).toBe("Saved: Alice / 250 / travel / urgent");
  });

  it("presses keys, hovers and scrolls", async () => {
    await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "Bob" });
    expect((await c.call("browser_press_key", { ...s, key: "Escape", target: { label: "Name" } })).status).toBe("OK");
    expect(await page().getByLabel("Name").inputValue()).toBe("");
    await c.call("browser_navigate", { ...s, url: `${fx.url}table.html` });
    expect((await c.call("browser_hover", { ...s, target: { role: "button", name: "Hover for help" } })).status).toBe("OK");
    expect(await page().getByText("Helpful tip").isVisible()).toBe(true);
    await c.call("browser_navigate", { ...s, url: `${fx.url}index.html` });
    expect((await c.call("browser_scroll", { ...s, direction: "bottom" })).status).toBe("OK");
    expect(await page().evaluate(() => window.scrollY)).toBeGreaterThan(1000);
    expect((await c.call("browser_scroll", { ...s, direction: "top" })).status).toBe("OK");
    expect((await c.call("browser_scroll", { ...s, target: { text: "Bottom of page" } })).status).toBe("OK");
  });

  it("reports URL changes, missing targets and validation errors compactly", async () => {
    await c.call("browser_navigate", { ...s, url: `${fx.url}index.html` });
    const r = await c.call("browser_click", { ...s, target: { role: "link", name: "Form" } });
    expect(r).toMatchObject({ status: "OK", title: "Fixture Form" });
    expect(r.url).toContain("form.html");
    const t0 = Date.now();
    const t = await c.call("browser_click", { ...s, target: { role: "button", name: "Does not exist" } });
    expect(t).toMatchObject({ status: "ERROR", code: "NOT_FOUND" });
    expect(t.error.length).toBeLessThan(450);
    expect(Date.now() - t0).toBeLessThan(4_000);
    // A near miss names the close elements, so the agent can correct the target at once.
    const near = await c.call("browser_fill", { ...s, target: { label: "Amout" }, value: "1" });
    expect(near).toMatchObject({ status: "ERROR", code: "NOT_FOUND" });
    expect(near.hint).toContain('spinbutton "Amount"');
    expect((await c.call("browser_click", { ...s, target: { role: "button", name: "Sumbit" } })).hint).toMatch(/^Near matches: button "Submit"/);
    const bad = await c.client.callTool({ name: "browser_click", arguments: { ...s, target: { role: "button", label: "x" } } });
    expect(bad.isError).toBe(true);
    expect(await c.call("browser_click", { sessionId: "ghost", target: { text: "x" } })).toMatchObject({ status: "ERROR", code: "UNKNOWN_SESSION" });
  });
});

describe("production policy", () => {
  it("blocks state-changing operations on production domains", async () => {
    const fx = await startFixtureServer();
    const app = await startTestApp(testConfig({ policy: { allowedDomains: ["127.0.0.1"], productionDomains: ["127.0.0.1"] } }));
    const c = await connectClient(app);
    try {
      await c.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}index.html` });
      expect(await c.call("browser_click", { sessionId: "default", target: { role: "button", name: "Click me" } })).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
    } finally {
      await c.close();
      await app.shutdown();
      await fx.close();
    }
  });
});
