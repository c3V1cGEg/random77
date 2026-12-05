import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { focusNative, NoNativeFocus, type FocusTarget, type NativeFocusResult, type WindowFocusManager } from "../../src/server/browser/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/** Scriptable native adapter: records what it was asked and answers as told. */
class FakeFocus implements WindowFocusManager {
  readonly name = "fake";
  calls: FocusTarget[] = [];
  answer: (t: FocusTarget) => Promise<NativeFocusResult> = async () => ({ state: "focused" });
  focus(t: FocusTarget): Promise<NativeFocusResult> {
    this.calls.push(t);
    return this.answer(t);
  }
}

describe("browser_focus and auto-focus on switch", () => {
  let fx: FixtureServer;
  let app: App;
  let c: TestClient;
  const fake = new FakeFocus();
  const config = testConfig({ browser: { autoFocusOnSwitch: true }, profiles: [{ id: "requester", role: "Requester" }, { id: "approver", role: "Approver" }] });

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(config, { focus: fake });
    c = await connectClient(app);
    await c.call("browser_open", { sessionId: "requester", profileId: "requester", url: `${fx.url}form.html` });
    await c.call("browser_open", { sessionId: "approver", profileId: "approver", url: `${fx.url}index.html` });
  });
  afterAll(async () => {
    await c?.close();
    await app?.shutdown();
    await fx.close();
  });

  it("brings the page to front, asks the adapter for the session's own window and marks it active", async () => {
    fake.calls = [];
    const r = await c.call("browser_focus", { sessionId: "requester" });
    expect(r).toMatchObject({ status: "OK", session: "requester", role: "Requester", active: true, page: "front", window: "focused" });
    expect(r.note).toBeUndefined();
    expect(fake.calls).toEqual([{ sessionId: "requester", profileDir: app.sessions.get("requester").profile.dir, pageTitle: "Fixture Form" }]);
    expect(app.sessions.activeSession).toBe("requester");
    expect(await app.sessions.primaryPage("requester").evaluate(() => document.visibilityState)).toBe("visible");
    const ev = app.runs.store.events(c.run).filter((e) => e.tool === "browser_focus").pop();
    expect(ev).toMatchObject({ sessionId: "requester", role: "Requester", summary: "focus session requester (page front, window focused): OK" });
  });

  it("reports an ambiguous, failing or slow adapter without failing the call", async () => {
    fake.answer = async () => ({ state: "ambiguous", detail: "2 windows match the profile" });
    expect(await c.call("browser_focus", { sessionId: "approver" })).toMatchObject({ status: "OK", page: "front", window: "ambiguous", note: "2 windows match the profile" });
    fake.answer = async () => {
      throw new Error("permission denied");
    };
    expect(await c.call("browser_focus", { sessionId: "approver" })).toMatchObject({ status: "OK", window: "failed", note: "permission denied" });
    fake.answer = async () => ({ state: "focused" });
  });

  it("switching requests focus without waiting for it, and routing is unchanged", async () => {
    fake.calls = [];
    let release!: () => void;
    fake.answer = () => new Promise((resolve) => (release = () => resolve({ state: "focused" })));
    const t0 = Date.now();
    const r = await c.call("browser_switch", { sessionId: "approver" });
    expect(r).toMatchObject({ status: "OK", session: "approver", active: true, focus: "requested" });
    // The adapter is still pending; other sessions' calls run meanwhile.
    expect((await c.call("browser_fill", { sessionId: "requester", target: { label: "Name" }, value: "still routed" })).status).toBe("OK");
    expect(Date.now() - t0).toBeLessThan(2500);
    await expect.poll(() => fake.calls.map((x) => x.sessionId)).toEqual(["approver"]);
    release();
    fake.answer = async () => ({ state: "focused" });
  });

  it("refuses an unknown session", async () => {
    expect(await c.call("browser_focus", { sessionId: "nobody" })).toMatchObject({ status: "ERROR" });
  });
});

describe("native focus helpers", () => {
  it("the default adapter reports native focus as unsupported", async () => {
    const r = await new NoNativeFocus("plan9").focus();
    expect(r).toMatchObject({ state: "unsupported" });
    expect(r.detail).toContain("plan9");
  });

  it("bounds a hanging adapter", async () => {
    const hang: WindowFocusManager = { name: "hang", focus: () => new Promise(() => {}) };
    const r = await focusNative(hang, { sessionId: "s", profileDir: "/p" }, 50);
    expect(r).toMatchObject({ state: "failed" });
    expect(r.detail).toContain("50 ms");
  });
});

describe("browser_focus without a native adapter", () => {
  it("still activates the page and says the window was not raised", async () => {
    const fx = await startFixtureServer();
    const app = await startTestApp(testConfig());
    const c = await connectClient(app);
    try {
      await c.call("browser_open", { sessionId: "a", profileId: "default", url: fx.url });
      const r = await c.call("browser_focus", { sessionId: "a" });
      expect(r).toMatchObject({ status: "OK", page: "front", window: "unsupported" });
      expect(r.note).toContain("no native window focus adapter");
      // Switching without autoFocusOnSwitch does not request focus.
      expect((await c.call("browser_switch", { sessionId: "a" })).focus).toBeUndefined();
    } finally {
      await c.close();
      await app.shutdown();
      await fx.close();
    }
  });
});
