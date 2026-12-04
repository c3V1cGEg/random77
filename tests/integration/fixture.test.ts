import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";
import { testBrowserOptions } from "../helpers/browser.js";

describe("fixture application", () => {
  let site: FixtureServer;
  let browser: Browser;
  beforeAll(async () => {
    site = await startFixtureServer();
    browser = await chromium.launch(testBrowserOptions());
  });
  afterAll(async () => {
    await browser?.close();
    await site?.close();
  });

  it("serves the form and validates input", async () => {
    const page = await browser.newPage();
    await page.goto(site.url + "form.html");
    await page.getByRole("button", { name: "Submit" }).click();
    await expect(page.getByRole("alert").textContent()).resolves.toBe("Name is required");
    await page.close();
  });
});
