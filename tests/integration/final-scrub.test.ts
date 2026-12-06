import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { clearSecretValues, leaksBlocked, registerSecretValue } from "../../src/server/security/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

/** Plan 004 §6.6, 5: the last check before the agent removes registered values from every tool result. */
describe("final scrub of tool results", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const logs: string[] = [];
  const SECRET = "tok-LEAK-4711";

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(undefined, { log: (m: string) => logs.push(m) });
    c = await connectClient(app);
  });
  afterAll(async () => {
    clearSecretValues();
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("removes a registered value shown on a page from browser_snapshot and logs LEAK_BLOCKED without it", async () => {
    await c.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}login?user=${SECRET}` });
    const before = await c.call("browser_snapshot", { sessionId: "default" });
    expect(JSON.stringify(before)).toContain(SECRET);

    registerSecretValue(SECRET);
    const n = leaksBlocked();
    const after = await c.call("browser_snapshot", { sessionId: "default" });
    expect(after.status).toBe("OK");
    expect(JSON.stringify(after)).not.toContain(SECRET);
    expect(JSON.stringify(after)).toContain("[REDACTED_SECRET]");
    expect(leaksBlocked()).toBe(n + 1);
    const warn = logs.filter((l) => l.startsWith("LEAK_BLOCKED"));
    expect(warn).toEqual([expect.stringContaining("browser_snapshot")]);
    expect(warn.join("")).not.toContain(SECRET);
  });
});
