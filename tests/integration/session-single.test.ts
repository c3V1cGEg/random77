import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserSessionManager, SessionError } from "../../src/server/browser/index.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";
import { testConfig } from "../helpers/config.js";

describe("BrowserSessionManager — single session", () => {
  let site: FixtureServer;
  const closed: string[] = [];
  const cfg = testConfig();
  const mgr = new BrowserSessionManager(cfg, { onPageClosed: (s, p, primary) => closed.push(`${s}/${p}/${primary}`) });
  beforeAll(async () => (site = await startFixtureServer()));
  afterAll(async () => {
    await mgr.closeAll();
    await site.close();
  });

  it("opens a persistent session on the fixture app and keeps it across operations", async () => {
    const { session, reused } = await mgr.open("default", "default", site.url);
    expect(reused).toBe(false);
    expect(session.profile.dir).toContain(cfg.profilesRoot);
    const page = mgr.primaryPage("default");
    await page.getByRole("button", { name: "Click me" }).click();
    await page.goto(site.url + "form.html");
    const info = await mgr.info("default");
    expect(info).toMatchObject({ sessionId: "default", profileId: "default", status: "open", active: true, primaryPage: { pageId: "p1", status: "open", title: "Fixture Form" } });
    const again = await mgr.open("default", "default");
    expect(again.reused).toBe(true);
    expect(mgr.primaryPage("default")).toBe(page);
  });

  it("rejects unknown profiles and sessions", async () => {
    await expect(mgr.open("x", "nope")).rejects.toThrow(SessionError);
    expect(() => mgr.get("missing")).toThrow("unknown session");
  });

  it("detects a manually closed primary page and restores it on reopen", async () => {
    await mgr.primaryPage("default").close();
    expect(closed).toContain("default/p1/true");
    expect((await mgr.info("default")).status).toBe("page_closed");
    expect(() => mgr.primaryPage("default")).toThrow("was closed");
    await mgr.open("default", "default", site.url);
    expect((await mgr.info("default")).primaryPage.status).toBe("open");
  });

  it("close marks the session closed and it can be reopened with persisted cookies", async () => {
    await mgr.primaryPage("default").goto(site.url + "login?user=alice");
    await mgr.close("default");
    expect(() => mgr.get("default")).toThrow("closed");
    await mgr.open("default", "default", site.url);
    expect(await mgr.primaryPage("default").locator("#user").textContent()).toBe("alice");
  });
});

describe("BrowserSessionManager — profile locking", () => {
  it("prevents two sessions on one profile and two managers on one profile", async () => {
    const cfg = testConfig({ profiles: [{ id: "shared" }] });
    const a = new BrowserSessionManager(cfg);
    const b = new BrowserSessionManager(cfg);
    await a.open("one", "shared");
    await expect(a.open("two", "shared")).rejects.toMatchObject({ code: "PROFILE_IN_USE" });
    // A second manager in the same process sees the on-disk lock held by a live pid.
    await expect(b.open("one", "shared")).rejects.toMatchObject({ code: "PROFILE_IN_USE" });
    await a.close("one");
    await b.open("one", "shared");
    await b.closeAll();
  });
});

describe("BrowserSessionManager — popups", () => {
  it("tracks application popups without retargeting the primary page", async () => {
    const site = await startFixtureServer();
    const mgr = new BrowserSessionManager(testConfig());
    try {
      await mgr.open("default", "default", site.url + "popup.html");
      const primary = mgr.primaryPage("default");
      const popupPromise = primary.context().waitForEvent("page");
      await primary.getByRole("button", { name: "Open popup" }).click();
      const popup = await popupPromise;
      await popup.waitForLoadState();
      const info = await mgr.info("default");
      expect(info.popups).toBe(1);
      expect(info.primaryPage).toMatchObject({ pageId: "p1", title: "Fixture Popup" });
      expect(mgr.primaryPage("default")).toBe(primary);
      expect(mgr.page("default", "p2").popup).toBe(true);
      await popup.close();
      expect((await mgr.info("default")).popups).toBe(0);
      // Closing the popup leaves the primary page usable.
      await expect(mgr.primaryPage("default").locator("#status").textContent()).resolves.toBe("primary");
    } finally {
      await mgr.closeAll();
      await site.close();
    }
  });
});
