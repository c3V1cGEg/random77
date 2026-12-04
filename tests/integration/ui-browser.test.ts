import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "../../src/server/app.js";
import { testBrowserOptions } from "../helpers/browser.js";
import { connectClient, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

describe("bundled UI in a real browser", () => {
  let app: App;
  let c: TestClient;
  let browser: Browser;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-ui-"));

  beforeAll(async () => {
    await build({ configFile: path.join(ROOT, "vite.config.ts"), logLevel: "silent", build: { outDir: uiDir, emptyOutDir: true } });
    fx = await startFixtureServer();
    app = new App({ config: testConfig(), uiDir, resourcesDir: path.join(ROOT, "resources"), log: () => {} });
    await app.start();
    c = await connectClient(app);
    await c.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}form.html` });
    const o = testBrowserOptions();
    browser = await chromium.launch({ headless: true, ...(o.executablePath ? { executablePath: o.executablePath } : {}), ...(o.channel ? { channel: o.channel } : {}) });
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    await c?.close();
    await app?.shutdown();
    await fx?.close();
    fs.rmSync(uiDir, { recursive: true, force: true });
  });

  it("navigates suites → runs → run detail and stays responsive during a long browser operation", async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    await page.goto(app.url);
    await page.getByRole("link", { name: "tests" }).click();
    await page.getByRole("link", { name: "test default run" }).click();
    expect(new URL(page.url()).pathname).toBe(`/runs/${c.run}`);
    await page.getByText("live", { exact: true }).waitFor();

    // A slow navigation occupies the browser operation queue for several seconds.
    const slow = c.call("browser_navigate", { sessionId: "default", url: `${fx.url}slow-page?ms=4000` });
    await page.getByText("executing browser operation…").waitFor({ timeout: 3000 });
    const t0 = Date.now();
    const detail = await page.evaluate(async (id) => (await fetch(`/api/runs/${id}`)).json(), c.run);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(detail.executing).toBe(true);
    // Human controls work while the operation is in flight.
    await page.getByRole("button", { name: "Pause" }).click();
    await page.getByText("PAUSE_REQUESTED").first().waitFor({ timeout: 2000 });
    await page.getByLabel("Note").fill("Watching the slow page");
    await page.getByRole("button", { name: "Add Note" }).click();
    await page.getByText("Watching the slow page").waitFor({ timeout: 2000 });
    expect(Date.now() - t0).toBeLessThan(3500);

    expect((await slow).status).toBe("OK");
    await page.getByText("Paused: no new browser actions will start.").waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Resume" }).click();
    await page.getByText("RUNNING").first().waitFor();

    // Reload restores the full timeline from the persisted stream.
    const before = await page.locator("li.ev").count();
    await page.reload();
    await page.getByText("live", { exact: true }).waitFor();
    await expect.poll(() => page.locator("li.ev").count()).toBeGreaterThanOrEqual(before);
    expect(errors).toEqual([]);
  });
});
