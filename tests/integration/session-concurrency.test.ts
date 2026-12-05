import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/**
 * Multi-session behaviour over MCP: concurrent tool calls for different sessions are routed to the
 * right browser, switching never changes routing, profiles are locked across processes, and
 * shutdown releases every lock.
 */
describe("multi-session routing, locking and cleanup", () => {
  let fx: FixtureServer;
  let app: App;
  let c: TestClient;
  const config = testConfig({ profiles: [{ id: "requester", role: "Requester" }, { id: "approver", role: "Approver" }, { id: "admin", role: "Admin" }] });

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(config);
    c = await connectClient(app);
    for (const id of ["requester", "approver", "admin"])
      expect((await c.call("browser_open", { sessionId: id, profileId: id, url: `${fx.url}form.html` })).status).toBe("OK");
  });
  afterAll(async () => {
    await c?.close();
    await app?.shutdown();
    await fx.close();
  });

  it("routes concurrent calls for different sessions to their own browser", async () => {
    const ids = ["requester", "approver", "admin"];
    const fills = await Promise.all(ids.map((id) => c.call("browser_fill", { sessionId: id, target: { label: "Name" }, value: `user-${id}` })));
    expect(fills.map((r) => r.status)).toEqual(["OK", "OK", "OK"]);
    for (const id of ids) expect(await app.sessions.primaryPage(id).getByLabel("Name").inputValue()).toBe(`user-${id}`);

    // Interleaved observations come back with the state of the session they name.
    const reads = await Promise.all(
      [...ids, ...ids].map((id) => c.call("browser_assert", { sessionId: id, check: "value", target: { label: "Name" }, expected: `user-${id}` })),
    );
    expect(reads.map((r) => r.status)).toEqual(Array(6).fill("OK"));

    // Every recorded event names the session the call targeted, with its role.
    const evs = app.runs.store.events(c.run).filter((e) => e.tool === "browser_fill");
    expect(evs.map((e) => `${e.sessionId}:${e.role}`).sort()).toEqual(["admin:Admin", "approver:Approver", "requester:Requester"]);
  });

  it("concurrent snapshots give refs that only work in their own session", async () => {
    const [a, b] = await Promise.all([c.call("browser_snapshot", { sessionId: "requester" }), c.call("browser_snapshot", { sessionId: "approver" })]);
    const refOf = (snap: string) => /textbox "Name"[^\n]*?\[ref=(s\d+(?:f\d+)?e\d+)\]/.exec(snap)![1]!;
    const ra = refOf(a.snapshot);
    const rb = refOf(b.snapshot);
    expect(ra).not.toBe(rb);
    const [ok1, ok2, cross] = await Promise.all([
      c.call("browser_fill", { sessionId: "requester", target: { ref: ra }, value: "via-ref-a" }),
      c.call("browser_fill", { sessionId: "approver", target: { ref: rb }, value: "via-ref-b" }),
      c.call("browser_fill", { sessionId: "admin", target: { ref: ra }, value: "wrong" }),
    ]);
    expect([ok1.status, ok2.status]).toEqual(["OK", "OK"]);
    expect(cross).toMatchObject({ status: "ERROR", code: "CROSS_SESSION_REF" });
    expect(await app.sessions.primaryPage("requester").getByLabel("Name").inputValue()).toBe("via-ref-a");
    expect(await app.sessions.primaryPage("approver").getByLabel("Name").inputValue()).toBe("via-ref-b");
    expect(await app.sessions.primaryPage("admin").getByLabel("Name").inputValue()).toBe("user-admin");
  });

  it("switching the active session does not redirect explicitly targeted calls", async () => {
    expect((await c.call("browser_switch", { sessionId: "admin" })).active).toBe(true);
    expect((await c.call("browser_fill", { sessionId: "requester", target: { label: "Name" }, value: "after-switch" })).status).toBe("OK");
    expect(await app.sessions.primaryPage("requester").getByLabel("Name").inputValue()).toBe("after-switch");
    expect(await app.sessions.primaryPage("admin").getByLabel("Name").inputValue()).toBe("user-admin");
    const list = (await c.call("browser_list", {})).sessions as { session: string; active?: boolean }[];
    expect(list.filter((s) => s.active).map((s) => s.session)).toEqual(["admin"]);
  });

  it("closing a session while calls for others are queued leaves the others working", async () => {
    const [closed, other, gone] = await Promise.all([
      c.call("browser_close", { sessionId: "admin" }),
      c.call("browser_fill", { sessionId: "approver", target: { label: "Name" }, value: "still-here" }),
      // Queued after the close: the session is reported closed, with how to reopen it.
      c.call("browser_snapshot", { sessionId: "admin" }),
    ]);
    expect(closed.status).toBe("OK");
    expect(other.status).toBe("OK");
    expect(gone).toMatchObject({ status: "ERROR", code: "SESSION_CLOSED" });
    expect(await app.sessions.primaryPage("approver").getByLabel("Name").inputValue()).toBe("still-here");
  });

  it("locks profiles across application instances and releases every lock on shutdown", async () => {
    // A second instance on the same data directory cannot use a profile the first one holds.
    const other = await startTestApp(config);
    try {
      const err = await other.sessions.open("x", "requester").catch((e: { code?: string }) => e);
      expect(err).toMatchObject({ code: "PROFILE_IN_USE" });
      // A profile that is free here (admin was closed) can be used by the other instance.
      expect((await other.sessions.open("admin", "admin")).reused).toBe(false);
    } finally {
      await other.shutdown();
    }

    const lockFiles = () => config.profiles.map((p) => `${path.resolve(p.dir)}.lock`).filter((f) => fs.existsSync(f));
    expect(lockFiles()).toHaveLength(2);
    expect(app.sessions.openSessionIds().sort()).toEqual(["approver", "requester"]);
    await c.close();
    await app.shutdown();
    expect(app.sessions.openSessionIds()).toEqual([]);
    expect(lockFiles()).toEqual([]);
    // After shutdown, a new instance can open every profile again.
    const next = await startTestApp(config);
    try {
      for (const id of ["requester", "approver", "admin"]) expect((await next.sessions.open(id, id)).reused).toBe(false);
    } finally {
      await next.shutdown();
    }
    expect(lockFiles()).toEqual([]);
  });
});
