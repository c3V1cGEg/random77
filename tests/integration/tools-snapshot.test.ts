import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";
import { sliceLines } from "../../src/server/mcp/tools/observe.js";

describe("browser_snapshot", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ snapshot: { maxChars: 600 }, profiles: [{ id: "default" }, { id: "other" }] }));
    c = await connectClient(app);
    await c.call("browser_open", { sessionId: "a", profileId: "default", url: `${fx.url}form.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("returns refs usable as targets and rejects them after navigation", async () => {
    const snap = await c.call("browser_snapshot", { sessionId: "a" });
    expect(snap).toMatchObject({ status: "OK", title: "Fixture Form" });
    const ref = /textbox "Name" \[ref=(s\d+(?:f\d+)?e\d+)\]/.exec(snap.snapshot)?.[1];
    expect(ref).toBeDefined();
    expect((await c.call("browser_fill", { sessionId: "a", target: { ref }, value: "Zed" })).status).toBe("OK");
    expect(await app.sessions.primaryPage("a").getByLabel("Name").inputValue()).toBe("Zed");
    await c.call("browser_navigate", { sessionId: "a", url: `${fx.url}index.html` });
    expect(await c.call("browser_click", { sessionId: "a", target: { ref } })).toMatchObject({ status: "ERROR", code: "STALE_REF" });
  });

  it("rejects refs from another session", async () => {
    expect((await c.call("browser_open", { sessionId: "b", profileId: "other", url: `${fx.url}index.html` })).status).toBe("OK");
    await c.call("browser_snapshot", { sessionId: "b", target: { role: "banner" } });
    const snap = await c.call("browser_snapshot", { sessionId: "a" });
    const ref = /\[ref=(s\d+(?:f\d+)?e\d+)\]/.exec(snap.snapshot)![1]!;
    const last = [...snap.snapshot.matchAll(/\[ref=(s\d+(?:f\d+)?e\d+)\]/g)].pop()![1];
    const r = await c.call("browser_click", { sessionId: "b", target: { ref: last } });
    expect(r).toMatchObject({ status: "ERROR", code: "CROSS_SESSION_REF" });
    expect(r.error).toContain("comes from a snapshot of a/p1");
    expect(r.hint).toContain("sessionId 'a'");
    // a's scope tag on a Playwright ref number that b's own snapshot uses: rejected, not mis-targeted on b.
    const own = await c.call("browser_snapshot", { sessionId: "b" });
    const bRef = /\[ref=(s\d+(?:f\d+)?e\d+)\]/.exec(own.snapshot)![1]!;
    const shared = `${/^s\d+/.exec(ref)![0]}${bRef.replace(/^s\d+/, "")}`;
    expect(shared).not.toBe(bRef);
    expect(await c.call("browser_click", { sessionId: "b", target: { ref: shared } })).toMatchObject({ code: "CROSS_SESSION_REF" });
    const rawA = ref.replace(/^s\d+/, "");
    // A ref without its scope tag is invalid input.
    expect(await c.call("browser_click", { sessionId: "a", target: { ref: rawA } })).toMatchObject({ status: "ERROR", isError: true, raw: expect.stringContaining("ref") });
  });

  it("scopes to a component and truncates with a continuation cursor", async () => {
    await c.call("browser_navigate", { sessionId: "a", url: `${fx.url}form.html` });
    const scoped = await c.call("browser_snapshot", { sessionId: "a", target: { label: "Kind" } });
    expect(scoped.snapshot).toContain("combobox");
    expect(scoped.snapshot).not.toContain("Create request");
    await c.call("browser_navigate", { sessionId: "a", url: `${fx.url}index.html` });
    const full = await c.call("browser_snapshot", { sessionId: "a", maxChars: 500 });
    expect(full.truncated).toBe(true);
    expect(full.snapshot.length).toBeLessThanOrEqual(500);
    const more = await c.call("browser_snapshot", { sessionId: "a", cursor: full.cursor, maxChars: 50_000 });
    expect(more.status).toBe("OK");
    expect(more.truncated).toBeUndefined();
    expect(more.url).toBeUndefined();
    await c.call("browser_navigate", { sessionId: "a", url: `${fx.url}form.html` });
    expect(await c.call("browser_snapshot", { sessionId: "a", cursor: full.cursor })).toMatchObject({ status: "ERROR", code: "STALE_CURSOR" });
  });

  it("slices at line boundaries", () => {
    expect(sliceLines("aa\nbb\ncc", 0, 6)).toEqual({ chunk: "aa\nbb", next: 6 });
    expect(sliceLines("aa\nbb\ncc", 6, 6)).toEqual({ chunk: "cc" });
  });
});
