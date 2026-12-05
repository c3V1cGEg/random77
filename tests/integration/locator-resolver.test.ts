import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";
import { testBrowserOptions } from "../helpers/browser.js";
import { LocatorResolver } from "../../src/server/replay/locator.js";

describe("LocatorResolver", () => {
  let browser: Browser;
  let page: Page;
  let fx: FixtureServer;
  const resolver = new LocatorResolver();
  const approve22 = { role: "button", name: "Approve", within: { role: "row", hasText: "ORD-22" } };

  beforeAll(async () => {
    fx = await startFixtureServer();
    browser = await chromium.launch(testBrowserOptions());
    page = await browser.newPage();
  });
  afterAll(async () => {
    await browser.close();
    await fx.close();
  });
  beforeEach(async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${fx.url}orders.html`);
  });

  const statusOf = (order: string) => page.locator("tr", { hasText: order }).locator(".st").first().textContent();

  it("finds the row by its content after the rows were reordered", async () => {
    await page.evaluate(() => {
      const tbody = document.querySelector("tbody")!;
      for (const tr of [...tbody.querySelectorAll("tr")].reverse()) tbody.appendChild(tr);
    });
    const r = await resolver.act(page, approve22, { timeoutMs: 1000 }, (l) => l.click());
    expect(r.ok).toBe(true);
    expect(await statusOf("ORD-22")).toBe("approved");
    expect(await statusOf("ORD-10")).toBe("open");
  });

  it("finds the same element in a changed viewport", async () => {
    await page.setViewportSize({ width: 360, height: 640 });
    const r = await resolver.resolve(page, approve22, { timeoutMs: 1000 });
    expect(r.ok).toBe(true);
    if (r.ok) await r.locator.click();
    expect(await statusOf("ORD-22")).toBe("approved");
  });

  it("waits, bounded, for a target that appears later", async () => {
    await page.evaluate(() => setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<button>Later</button>"), 300));
    const r = await resolver.resolve(page, { role: "button", name: "Later" }, { timeoutMs: 3000 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.waitedMs).toBeGreaterThanOrEqual(200);
  });

  it("reports a missing target with diagnostics and a screenshot, and never acts", async () => {
    let acted = false;
    let shots = 0;
    const r = await resolver.act(
      page,
      { role: "button", name: "Reject" },
      { timeoutMs: 400, screenshot: async () => (shots++, "screenshots/missing.png") },
      async () => {
        acted = true;
      },
    );
    expect(acted).toBe(false);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("TARGET_MISSING");
    expect(r.diagnostics.sameRole).toEqual(["Approve", "Approve", "Approve"]);
    expect(r.diagnostics.screenshot).toBe("screenshots/missing.png");
    expect(r.diagnostics.waitedMs).toBeGreaterThanOrEqual(300);
    expect(r.diagnostics.waitedMs).toBeLessThan(2000);
    expect(r.diagnostics.title).toBe("Fixture Table");
    expect(shots).toBe(1);
  });

  it("refuses an ambiguous target and never acts", async () => {
    let acted = false;
    const r = await resolver.act(page, { role: "button", name: "Approve" }, { timeoutMs: 200 }, async () => {
      acted = true;
    });
    expect(acted).toBe(false);
    expect(r).toMatchObject({ ok: false, code: "TARGET_AMBIGUOUS", diagnostics: { matches: 3 } });
    for (const o of ["ORD-1", "ORD-10", "ORD-22"]) expect(await statusOf(o)).toBe("open");
  });

  it("refuses a container that matches several rows with similar content", async () => {
    const r = await resolver.act(page, { role: "button", name: "Approve", within: { role: "row", hasText: "ORD-1" } }, { timeoutMs: 200 }, (l) => l.click());
    expect(r).toMatchObject({ ok: false, code: "CONTAINER_AMBIGUOUS", diagnostics: { matches: 2 } });
    if (!r.ok) expect(r.diagnostics.candidates?.join(" ")).toContain("ORD-10");
    expect(await statusOf("ORD-10")).toBe("open");
  });

  it("refuses snapshot refs and hidden targets", async () => {
    expect(await resolver.resolve(page, { ref: "s1e3" }, { timeoutMs: 200 })).toMatchObject({ ok: false, code: "REF_TARGET" });
    await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<button data-testid="hidden" style="display:none">Hidden</button>'));
    expect(await resolver.resolve(page, { testId: "hidden" }, { timeoutMs: 200 })).toMatchObject({ ok: false, code: "TARGET_NOT_VISIBLE" });
    expect(await resolver.resolve(page, { testId: "hidden" }, { timeoutMs: 200, visible: false })).toMatchObject({ ok: true });
  });

  it("stops waiting when aborted", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const t = Date.now();
    const r = await resolver.resolve(page, { role: "button", name: "Never" }, { timeoutMs: 5000, signal: ac.signal });
    expect(r).toMatchObject({ ok: false, code: "ABORTED" });
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
