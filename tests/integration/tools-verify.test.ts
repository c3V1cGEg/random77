import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("browser_assert and browser_wait_for", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const s = { sessionId: "default" };
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}form.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("distinguishes assertion results from action success", async () => {
    await c.call("browser_click", { ...s, target: { role: "button", name: "Submit" } });
    expect(await c.call("browser_assert", { ...s, check: "text", target: { role: "alert" }, expected: "Name is required" })).toMatchObject({ status: "OK", passed: true });
    const f = await c.call("browser_assert", { ...s, check: "text", target: { role: "alert" }, expected: "Saved", timeoutMs: 300 });
    expect(f).toMatchObject({ status: "FAILED", passed: false, actual: "Name is required" });
    expect(f.expected).toContain("Saved");
    expect(await c.call("browser_assert", { ...s, check: "title", expected: "Fixture Form" })).toMatchObject({ status: "OK" });
    expect(await c.call("browser_assert", { ...s, check: "url", expected: "form.html" })).toMatchObject({ status: "OK" });
    expect(await c.call("browser_assert", { ...s, check: "unchecked", target: { label: "Urgent" } })).toMatchObject({ status: "OK" });
    expect(await c.call("browser_assert", { ...s, check: "count", target: { role: "option" }, expected: 3 })).toMatchObject({ status: "OK" });
    expect(await c.call("browser_assert", { ...s, check: "visible", target: { text: "nope nope" }, timeoutMs: 200 })).toMatchObject({ status: "FAILED", actual: "element not found" });
    expect(await c.call("browser_assert", { ...s, check: "text", target: { role: "alert" } })).toMatchObject({ status: "ERROR", code: "INVALID_ARGS" });
  });

  it("waits with bounded timeouts", async () => {
    await c.call("browser_navigate", { ...s, url: `${fx.url}slow.html` });
    await c.call("browser_click", { ...s, target: { role: "button", name: "Load" } });
    const w = await c.call("browser_wait_for", { ...s, check: "exactText", target: { text: "Ready" }, expected: "Ready", timeoutMs: 5000 });
    expect(w.status).toBe("OK");
    const t = await c.call("browser_wait_for", { ...s, check: "hidden", target: { role: "heading", name: "Slow" }, timeoutMs: 300 });
    expect(t).toMatchObject({ status: "TIMEOUT", actual: "visible" });
  });
});
