import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const TYPED = "pw-TYPED-BY-HUMAN-5521";
const AGENT = "pw-FILLED-BY-AGENT-8834";

/** Plan 004 §6.8: browser_snapshot never shows the value of a password field. */
describe("password fields in snapshots", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}intent.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("shows other values but never a password value, typed by the human or filled by the agent", async () => {
    expect((await c.call("browser_fill", { sessionId: "default", target: { label: "User" }, value: "alice-visible" })).status).toBe("OK");
    const page = app.sessions.page("default").page;
    await page.locator("#pw").fill(TYPED);
    for (const args of [{}, { refs: false }, { target: { label: "Password" } }]) {
      const snap = JSON.stringify(await c.call("browser_snapshot", { sessionId: "default", ...args }));
      if (!("target" in args)) expect(snap).toContain("alice-visible");
      expect(snap).not.toContain(TYPED);
    }
    expect((await c.call("browser_fill", { sessionId: "default", target: { label: "Password" }, value: AGENT })).status).toBe("OK");
    await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<label>Old <input type="password" value="pw-PRESET-ATTR-7719"></label>'));
    const snap = JSON.stringify(await c.call("browser_snapshot", { sessionId: "default" }));
    expect(snap).not.toContain(AGENT);
    expect(snap).not.toContain("pw-PRESET-ATTR-7719");
    expect(snap).toMatch(/Password[^n]*\[ref=s\d+e\d+\]: ••••/);
    expect(snap).toContain(": ••••");
  });
});
