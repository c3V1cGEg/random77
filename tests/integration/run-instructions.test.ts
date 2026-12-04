import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("human instructions and notes", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}form.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("an unacknowledged instruction blocks mutations until delivered and acknowledged", async () => {
    const run = c.run;
    const ins = app.runs.addInstruction(run, "Also test an empty name", "qa-lead");
    expect(ins.id).toMatch(/^i_/);
    expect(app.runs.store.get(run).instructions[0]).toMatchObject({ state: "queued", author: "qa-lead" });

    const blocked = await c.call("browser_fill", { sessionId: "default", target: { label: "Name" }, value: "x" });
    expect(blocked).toMatchObject({ status: "BLOCKED", reason: "INSTRUCTIONS_PENDING" });
    expect(blocked.hint).toContain("acknowledge");
    // Observations stay possible.
    expect((await c.call("browser_snapshot", { sessionId: "default" })).status).toBe("OK");

    // Acknowledging before reading is rejected; reading delivers.
    expect((await c.call("test_run_event", { run, type: "acknowledge", instructionIds: [ins.id], summary: "ok" })).code).toBe("NOT_DELIVERED");
    const read = await c.call("test_run_read", { run, what: "instructions" });
    expect(read.instructions).toEqual([expect.objectContaining({ id: ins.id, state: "delivered", text: "Also test an empty name" })]);
    expect((await c.call("browser_fill", { sessionId: "default", target: { label: "Name" }, value: "x" })).reason).toBe("INSTRUCTIONS_PENDING");

    expect((await c.call("test_run_event", { run, type: "acknowledge", instructionIds: ["i_unknown1"], summary: "?" })).code).toBe("INVALID_ARGS");
    const ack = await c.call("test_run_event", { run, type: "acknowledge", instructionIds: [ins.id], summary: "Will add TC-03 for an empty name" });
    expect(ack).toMatchObject({ status: "OK", acknowledged: [ins.id] });
    expect(app.runs.store.get(run).instructions[0]).toMatchObject({ state: "acknowledged", response: "Will add TC-03 for an empty name" });
    expect((await c.call("browser_fill", { sessionId: "default", target: { label: "Name" }, value: "x" })).status).toBe("OK");

    const types = app.runs.store.events(run, { types: ["instruction.queued", "instruction.delivered", "instruction.acknowledged"] });
    expect(types.map((e) => [e.type, e.actor])).toEqual([
      ["instruction.queued", "human"],
      ["instruction.delivered", "server"],
      ["instruction.acknowledged", "agent"],
    ]);
  });

  it("delivers pending instructions through status and wait_for_resume", async () => {
    const run = c.run;
    app.runs.gate(run).pause();
    const waiting = c.call("test_run_wait_for_resume", { run, timeoutMs: 10_000 });
    await new Promise((r) => setTimeout(r, 200));
    const ins = app.runs.addInstruction(run, "Skip the upload case");
    const w = await waiting;
    expect(w).toMatchObject({ status: "TIMEOUT", control: "PAUSED" });
    expect(w.pendingInstructions).toEqual([expect.objectContaining({ id: ins.id, state: "delivered" })]);
    expect(w.hint).toContain("instruction");
    await c.call("test_run_event", { run, type: "acknowledge", instructionIds: [ins.id], summary: "Upload case will be SKIPPED" });
    app.runs.gate(run).resume();
    expect((await c.call("test_run_status", { run })).pendingInstructions).toBeUndefined();
  });

  it("notes are annotations on an event or the current position, not commands", async () => {
    const run = c.run;
    const target = app.runs.store.events(run, { types: ["action"] })[0]!;
    const n1 = app.runs.addNote(run, "The label looked misaligned here", "ann", target.seq);
    expect(n1).toMatchObject({ type: "note", actor: "human", refSeq: target.seq, data: { author: "ann", position: "event" } });
    const n2 = app.runs.addNote(run, "Coffee break, resuming soon");
    expect(n2.refSeq).toBe(n1.seq);
    expect(n2.data).toMatchObject({ position: "current" });
    expect(() => app.runs.addNote(run, "bad", "x", 99_999)).toThrow(RangeError);
    // Notes never block the agent.
    expect((await c.call("browser_fill", { sessionId: "default", target: { label: "Name" }, value: "y" })).status).toBe("OK");
    expect(app.runs.store.get(run).instructions.every((i) => i.state === "acknowledged")).toBe(true);
  });
});
