import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "../../src/server/app.js";
import { connectClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Claude Code keeps a standalone event stream (GET) open for its whole MCP session and exits without
 * DELETE. The server must notice the dropped stream, so a new agent can attach without a takeover.
 */
describe("MCP client disconnect without DELETE", () => {
  let app: App;
  const logs: string[] = [];
  beforeAll(async () => {
    app = new App({ config: testConfig(), uiDir: path.join(ROOT, "dist/ui"), resourcesDir: path.join(ROOT, "resources"), mcpDisconnectGraceMs: 1000, log: (m) => logs.push(m) });
    await app.start();
  });
  afterAll(async () => {
    await app.shutdown();
  });

  it("a new agent attaches right after the previous one exited: attach waits for the release", async () => {
    const a = await connectClient(app, undefined, { run: false });
    const { run } = await a.call("test_run_start", { name: "Exit without DELETE", mode: "autonomous" });
    await sleep(100); // let the client open its event stream
    await a.client.close(); // process exit: connections drop, no DELETE
    const b = await connectClient(app, undefined, { run: false });
    const t0 = Date.now();
    expect(await b.call("test_run_attach", { run })).toMatchObject({ status: "OK", attached: true });
    expect(Date.now() - t0).toBeGreaterThan(500); // it waited for the grace period, no takeover
    expect(logs.some((l) => /dropped its event stream/.test(l))).toBe(true);
    const { events } = await b.call("test_run_read", { run, what: "events" });
    expect(events.some((e: { type: string; summary: string }) => e.type === "run.interrupted" && /disconnected/.test(e.summary))).toBe(true);
    await b.call("test_run_finish", { run });
    await b.close();
  });

  it("a connected holder is not displaced: attach fails at once", async () => {
    const a = await connectClient(app, undefined, { run: false });
    const { run } = await a.call("test_run_start", { name: "Still connected", mode: "autonomous" });
    await sleep(100);
    const b = await connectClient(app, undefined, { run: false });
    const t0 = Date.now();
    expect(await b.call("test_run_attach", { run })).toMatchObject({ code: "ATTACHED_ELSEWHERE" });
    expect(Date.now() - t0).toBeLessThan(500);
    await a.call("test_run_finish", { run });
    await a.close();
    await b.close();
  });
});
