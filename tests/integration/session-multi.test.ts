import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserSessionManager, SessionError } from "../../src/server/browser/index.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";
import { testConfig } from "../helpers/config.js";

describe("BrowserSessionManager — multiple named sessions", () => {
  let site: FixtureServer;
  const closedEvents: string[] = [];
  const cfg = testConfig({
    browser: { maxSessions: 2 },
    profiles: [{ id: "requester", role: "Requester" }, { id: "approver", role: "Approver" }, { id: "admin" }],
  });
  const mgr = new BrowserSessionManager(cfg, { onSessionClosed: (id, why) => closedEvents.push(`${id}:${why}`) });
  beforeAll(async () => (site = await startFixtureServer()));
  afterAll(async () => {
    await mgr.shutdown();
    await site.close();
  });

  it("opens sessions with their own profile, context and role label", async () => {
    const a = await mgr.open("requester", "requester", site.url);
    const b = await mgr.open("approver", "approver", site.url, { role: "Approver (EU)" });
    expect(a.session.context).not.toBe(b.session.context);
    expect(a.session.profile.dir).not.toBe(b.session.profile.dir);
    const list = await mgr.list();
    expect(list.map((s) => [s.sessionId, s.profileId, s.role])).toEqual([
      ["requester", "requester", "Requester"],
      ["approver", "approver", "Approver (EU)"],
    ]);
    expect(list.find((s) => s.active)?.sessionId).toBe("approver");
  });

  it("keeps browser storage separate per session", async () => {
    await mgr.primaryPage("requester").evaluate(() => localStorage.setItem("who", "requester"));
    await mgr.primaryPage("requester").context().addCookies([{ name: "sid", value: "req", url: site.url }]);
    expect(await mgr.primaryPage("approver").evaluate(() => localStorage.getItem("who"))).toBeNull();
    expect(await mgr.primaryPage("approver").context().cookies(site.url)).toEqual([]);
    expect(await mgr.primaryPage("requester").evaluate(() => localStorage.getItem("who"))).toBe("requester");
  });

  it("enforces the configured maximum and one session per profile", async () => {
    const max = await mgr.open("admin", "admin").catch((e: SessionError) => e);
    expect(max).toMatchObject({ code: "MAX_SESSIONS" });
    expect((max as Error).message).toContain("requester, approver");
    const again = await mgr.open("requester-2", "requester").catch((e: SessionError) => e);
    // The limit is checked first; with room left, a profile already in use is refused.
    expect(again).toMatchObject({ code: "MAX_SESSIONS" });
    const relabel = await mgr.open("approver", "approver", undefined, { role: "Approver" });
    expect(relabel).toMatchObject({ reused: true, session: { role: "Approver" } });
    expect(await mgr.open("approver", "admin").catch((e: SessionError) => e.code)).toBe("SESSION_EXISTS");
  });

  it("closing one session leaves the others operational and frees a slot", async () => {
    await mgr.close("approver");
    expect(closedEvents).toContain("approver:closed");
    expect(mgr.has("approver")).toBe(false);
    const page = mgr.primaryPage("requester");
    await page.goto(`${site.url}form.html`);
    expect(await page.title()).toBe("Fixture Form");
    expect(await page.evaluate(() => localStorage.getItem("who"))).toBe("requester");

    const inUse = await mgr.open("requester-2", "requester").catch((e: SessionError) => e.code);
    expect(inUse).toBe("PROFILE_IN_USE");
    const admin = await mgr.open("admin", "admin", site.url);
    expect(admin.reused).toBe(false);
    expect(mgr.openSessionIds().sort()).toEqual(["admin", "requester"]);
  });

  it("a session whose browser exits does not affect the others", async () => {
    await mgr.get("admin").context.close();
    await expect.poll(() => mgr.has("admin")).toBe(false);
    expect(closedEvents).toContain("admin:browser_closed");
    expect(await mgr.primaryPage("requester").title()).toBe("Fixture Form");
    // The profile is free again: the session can be reopened.
    expect((await mgr.open("admin", "admin")).reused).toBe(false);
  });
});

describe("browser_open role labels over MCP", () => {
  it("records each session's profile and role on the run and lists them", async () => {
    const { startTestApp, connectClient } = await import("../helpers/app.js");
    const site = await startFixtureServer();
    const app = await startTestApp(testConfig({ profiles: [{ id: "requester", role: "Requester" }, { id: "approver" }] }));
    const c = await connectClient(app);
    try {
      expect(await c.call("browser_open", { sessionId: "requester", profileId: "requester", url: site.url })).toMatchObject({ status: "OK", role: "Requester" });
      expect(await c.call("browser_open", { sessionId: "approver", profileId: "approver", role: "Approver", url: site.url })).toMatchObject({ status: "OK", role: "Approver" });
      expect((await c.call("test_run_status", { run: c.run })).sessions).toEqual([
        { sessionId: "requester", profileId: "requester", role: "Requester" },
        { sessionId: "approver", profileId: "approver", role: "Approver" },
      ]);
      const { sessions } = await c.call("browser_list", {});
      expect(sessions.map((s: { session: string; role?: string }) => `${s.session}:${s.role}`).sort()).toEqual(["approver:Approver", "requester:Requester"]);
      // browser_switch moves the logical target only; both sessions stay open.
      expect(await c.call("browser_switch", { sessionId: "requester" })).toMatchObject({ status: "OK", session: "requester", role: "Requester", active: true, previous: "approver" });
      const after = (await c.call("browser_list", {})).sessions as { session: string; active?: boolean; state: string }[];
      expect(after.filter((s) => s.active).map((s) => s.session)).toEqual(["requester"]);
      expect(after).toHaveLength(2);
      expect(await c.call("browser_switch", { sessionId: "nobody" })).toMatchObject({ status: "ERROR" });
      const events = (await c.call("test_run_read", { run: c.run, what: "events" })).events as { summary?: string }[];
      expect(events.some((e) => e.summary?.startsWith("switch to session requester (Requester) from approver"))).toBe(true);
      // State-changing tools refuse a call without an explicit sessionId, even with an active session.
      expect(await c.call("browser_click", { sessionId: undefined, target: { role: "link", name: "Form" } })).toMatchObject({ status: "ERROR", isError: true, raw: expect.stringContaining("sessionId") });
      expect((await c.call("browser_close", { sessionId: "approver" })).status).toBe("OK");
      expect(await c.call("browser_snapshot", { sessionId: "requester" })).toMatchObject({ status: "OK" });
    } finally {
      await c.close();
      await app.shutdown();
      await site.close();
    }
  });
});
