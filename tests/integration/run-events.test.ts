import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { RunStore } from "../../src/server/runs/index.js";
import type { RunEvent } from "../../src/shared/events.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("persisted run event stream", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("records every tool call with type, status, expected/actual, duration and evidence links", async () => {
    const run = { id: (await c.call("test_run_start", { name: "Events", suite: "Recorder", mode: "autonomous" })).run as string };
    app.runs.store.update(run.id, (r) => void (r.currentCaseId = "TC-01"));
    const s = { run: run.id, sessionId: "default" };
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}form.html` });
    await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "ann@example.com" });
    await c.call("browser_assert", { ...s, check: "title", expected: "No such title" });
    const shot = await c.call("browser_screenshot", { ...s, name: "TC-01-form" });
    const shot2 = await c.call("browser_screenshot", { ...s, name: "TC-01-form" });
    expect(shot2.path).not.toBe(shot.path);
    await c.call("browser_navigate", { ...s, url: `${fx.url}dialogs.html` });
    const d = await c.call("browser_click", { ...s, target: { role: "button", name: "Alert" } });
    await c.call("browser_handle_dialog", { run: run.id, dialogId: d.dialog, action: "accept" });

    const evs = app.runs.store.events(run.id);
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i + 1));
    expect(evs.map((e) => e.type)).toEqual(["run.started", "run.attached", "session.opened", "action", "assertion", "screenshot", "screenshot", "action", "dialog.opened", "action", "action", "dialog.resolved"]);
    const assertion = evs.find((e) => e.type === "assertion")!;
    expect(assertion).toMatchObject({ status: "FAILED", caseId: "TC-01", sessionId: "default", expected: `title "No such title"`, actor: "agent" });
    expect(assertion.actual).toBe("Fixture Form");
    expect(evs.filter((e) => e.type === "screenshot").map((e) => e.evidence![0])).toEqual([shot.path, shot2.path]);
    for (const e of evs.filter((x) => x.type === "screenshot")) expect(fs.existsSync(path.join(app.runs.store.runDir(run.id), e.evidence![0]!))).toBe(true);
    const fill = evs.find((e) => e.tool === "browser_fill")!;
    expect(fill.durationMs).toBeGreaterThanOrEqual(0);
    expect(fill.operationId).toMatch(/^op_/);
    // The value is not in the event text; the structured intent keeps it for replay (not a password field).
    expect(JSON.stringify(evs.map(({ data: _d, ...e }) => e))).not.toContain("ann@example.com");
    expect(fill.data?.intent).toMatchObject({ tool: "browser_fill", target: { label: "Name" }, args: { value: "ann@example.com" } });
    // The suspended click is recorded as DIALOG_PENDING, then once more with its final result when the dialog is handled.
    expect(evs.filter((e) => e.tool === "browser_click" && e.type === "action").map((e) => [e.status, e.operationId])).toEqual([
      ["DIALOG_PENDING", d.op],
      ["OK", d.op],
    ]);
    expect(fill.status).toBe("OK");
    await c.call("browser_close", { run: run.id, sessionId: "default" });
  });

  it("replays events in order without loss or duplication, live and after reload", async () => {
    const run = app.runs.create({ name: "Replay" });
    const live: RunEvent[] = [];
    const off = app.runs.store.onEvent((e) => e.runId === run.id && live.push(e));
    await Promise.all(Array.from({ length: 60 }, (_, i) => Promise.resolve().then(() => app.runs.event(run.id, { type: "note", actor: "human", summary: `n${i}` }))));
    off();
    const all = app.runs.store.events(run.id);
    expect(all).toHaveLength(61);
    expect(live.map((e) => e.seq)).toEqual(all.slice(1).map((e) => e.seq));

    // Paged reconnect from the last seen sequence.
    const seen: number[] = [];
    let after = 0;
    for (;;) {
      const page = app.runs.store.events(run.id, { afterSeq: after, limit: 7 });
      if (!page.length) break;
      seen.push(...page.map((e) => e.seq));
      after = page.at(-1)!.seq;
    }
    expect(seen).toEqual(all.map((e) => e.seq));
    expect(new Set(seen).size).toBe(seen.length);

    const reloaded = new RunStore(app.config.artifactRoot);
    reloaded.load();
    expect(reloaded.events(run.id)).toEqual(all);
    expect(reloaded.get(run.id).lastSeq).toBe(61);
  });
});
