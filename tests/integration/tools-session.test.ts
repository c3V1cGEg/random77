import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("session tools", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("opens, lists and closes a named session with compact output", async () => {
    const r = await c.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}index.html?token=secret#x` });
    expect(r).toMatchObject({ status: "OK", session: "default", profile: "default", state: "open" });
    expect(r.url).toMatch(/\/index\.html\?…$/);
    expect(JSON.stringify(r)).not.toContain("secret");
    const again = await c.call("browser_open", { sessionId: "default", profileId: "default" });
    expect(again).toMatchObject({ status: "OK", reused: true });
    const l = await c.call("browser_list");
    expect(l.sessions).toHaveLength(1);
    expect((await c.call("browser_close", { sessionId: "default" })).status).toBe("OK");
    expect((await c.call("browser_list")).sessions[0].state).toBe("closed");
  });

  it("returns actionable errors for unknown profiles, sessions and disallowed URLs", async () => {
    expect(await c.call("browser_open", { sessionId: "x", profileId: "nope" })).toMatchObject({ status: "ERROR", code: "UNKNOWN_PROFILE" });
    expect(await c.call("browser_close", { sessionId: "ghost" })).toMatchObject({ status: "ERROR", code: "UNKNOWN_SESSION" });
    expect(await c.call("browser_open", { sessionId: "x", profileId: "default", url: "https://evil.example/" })).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
  });
});
