import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("evidence tools", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const s = { sessionId: "default" };
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig());
    fs.mkdirSync(app.config.policy.uploadDir, { recursive: true });
    fs.writeFileSync(path.join(app.config.policy.uploadDir, "doc.txt"), "hello");
    c = await connectClient(app);
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}errors.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("stores screenshots as files and returns relative paths", async () => {
    const r = await c.call("browser_screenshot", { ...s, name: "errors-page" });
    expect(r).toMatchObject({ status: "OK", path: "screenshots/errors-page-default-p1.png" });
    const file = path.join(app.runBinding.artifactDir(undefined), r.path);
    expect(fs.readFileSync(file).subarray(1, 4).toString()).toBe("PNG");
    expect(JSON.stringify(r).length).toBeLessThan(200);
    expect((await c.call("browser_screenshot", { ...s, name: "../evil" })).status).not.toBe("OK");
  });

  it("returns sanitized, bounded console and network errors on demand", async () => {
    await c.call("browser_wait_for", { ...s, check: "title", expected: "Fixture Errors" });
    await new Promise((r) => setTimeout(r, 300));
    const logs = await c.call("browser_console_logs", s);
    const texts: string[] = logs.entries.map((e: { text: string }) => e.text);
    expect(texts.some((t) => t.includes("Fixture console error token=[REDACTED]"))).toBe(true);
    expect(JSON.stringify(logs)).not.toContain("abc123");
    expect(texts.some((t) => t.includes("plain log"))).toBe(false);
    expect((await c.call("browser_console_logs", { ...s, level: "all" })).entries.some((e: { text: string }) => e.text === "plain log")).toBe(true);
    expect((await c.call("browser_console_logs", { ...s, limit: 1 })).omitted).toBe(logs.entries.length - 1);
    const since = Math.max(...logs.entries.map((e: { seq: number }) => e.seq));
    expect((await c.call("browser_console_logs", { ...s, since })).entries).toHaveLength(0);
    const net = await c.call("browser_network_errors", s);
    expect(net.entries.map((e: { status: number }) => e.status).sort()).toEqual([404, 500]);
  });

  it("uploads only from the approved directory", async () => {
    await c.call("browser_navigate", { ...s, url: `${fx.url}upload.html` });
    expect(await c.call("browser_upload_file", { ...s, target: { label: "Attachment" }, files: ["doc.txt"] })).toMatchObject({ status: "OK", files: 1 });
    expect(await app.sessions.primaryPage("default").locator("#fname").textContent()).toBe("doc.txt");
    expect(await c.call("browser_upload_file", { ...s, target: { label: "Attachment" }, files: ["../../etc/passwd"] })).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
    expect(await c.call("browser_upload_file", { ...s, target: { label: "Attachment" }, files: ["/etc/passwd"] })).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
  });
});
