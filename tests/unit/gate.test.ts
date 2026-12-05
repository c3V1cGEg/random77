import { describe, expect, it } from "vitest";
import { OperationScheduler, type OperationKind, type OperationSpec } from "../../src/server/execution/scheduler.js";
import { GateError, RunControlGate } from "../../src/server/execution/gate.js";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
let n = 0;
function gated<T>(gate: RunControlGate, run: () => Promise<T>, kind: OperationKind = "mutation"): OperationSpec<T> {
  return {
    id: `op_${++n}`, kind, label: "t", timeoutMs: 1000, run,
    admit: () => gate.admit(kind),
    onAdmitted: () => gate.onAdmitted(kind),
    onSettled: () => gate.onSettled(kind),
  };
}

describe("RunControlGate", () => {
  it("pause with an in-flight operation: PAUSE_REQUESTED until it settles, queued work blocked", async () => {
    const s = new OperationScheduler();
    const g = new RunControlGate();
    const ran: string[] = [];
    const first = s.submit(gated(g, async () => { await delay(40); ran.push("first"); }));
    const second = s.submit(gated(g, async () => { ran.push("second"); }));
    await delay(5);
    expect(g.pause()).toBe("PAUSE_REQUESTED");
    expect(() => g.resume()).toThrow(GateError);
    expect((await first).status).toBe("ok");
    expect(await second).toEqual({ status: "blocked", reason: "PAUSED" });
    expect(g.state).toBe("PAUSED");
    expect(ran).toEqual(["first"]);
    expect(await s.submit(gated(g, async () => ran.push("x")))).toEqual({ status: "blocked", reason: "PAUSED" });
    g.resume();
    expect((await s.submit(gated(g, async () => ran.push("third")))).status).toBe("ok");
    expect(ran).toEqual(["first", "third"]);
  });

  it("pause without in-flight work goes straight to PAUSED", () => {
    const g = new RunControlGate();
    expect(g.pause()).toBe("PAUSED");
  });

  it("step permits exactly one operation, including when several are queued concurrently", async () => {
    const s = new OperationScheduler();
    const g = new RunControlGate();
    g.pause();
    g.step();
    const results = await Promise.all([1, 2, 3].map((i) => s.submit(gated(g, async () => { await delay(5); return i; }))));
    expect(results.map((r) => r.status)).toEqual(["ok", "blocked", "blocked"]);
    expect(g.snapshot()).toMatchObject({ control: "PAUSED", stepMode: true, stepPermits: 0 });
    g.step();
    expect((await s.submit(gated(g, async () => 4))).status).toBe("ok");
    expect(g.state).toBe("PAUSED");
    g.resume();
    expect(g.snapshot()).toMatchObject({ control: "RUNNING", stepMode: false });
  });

  it("pause with an operation suspended on a dialog: answering it needs a step (or resume), which is granted", () => {
    const g = new RunControlGate();
    g.onAdmitted("mutation"); // the triggering click, suspended on its dialog
    expect(g.pause()).toBe("PAUSE_REQUESTED");
    expect(g.admit("dialog")).toEqual({ ok: false, reason: "PAUSE_REQUESTED" });
    expect(() => g.step()).toThrow(GateError); // not knowing it is suspended: still in flight
    expect(g.step(1)).toBe("RUNNING");
    expect(g.admit("dialog")).toEqual({ ok: true });
    g.onAdmitted("dialog");
    expect(g.admit("mutation")).toEqual({ ok: false, reason: "PAUSED" }); // the permit is used
    g.onSettled("mutation"); // the trigger finishes after the answer
    g.onSettled("dialog");
    expect(g.state).toBe("PAUSED");
    g.resume();
    g.onAdmitted("mutation");
    expect(g.pause()).toBe("PAUSE_REQUESTED");
    expect(() => g.resume()).toThrow(GateError);
    expect(g.resume(1)).toBe("RUNNING");
    g.stop();
    expect(g.admit("dialog")).toEqual({ ok: false, reason: "STOPPED" });
  });

  it("step is rejected while an operation is in flight", async () => {
    const s = new OperationScheduler();
    const g = new RunControlGate();
    const p = s.submit(gated(g, () => delay(30)));
    await delay(5);
    g.pause();
    expect(() => g.step()).toThrow(GateError);
    await p;
    expect(() => g.step()).not.toThrow();
  });

  it("stop is terminal and blocks everything except lifecycle operations", async () => {
    const s = new OperationScheduler();
    const g = new RunControlGate();
    g.stop();
    expect(await s.submit(gated(g, async () => 1))).toEqual({ status: "blocked", reason: "STOPPED" });
    expect(await s.submit(gated(g, async () => 1, "observation"))).toEqual({ status: "blocked", reason: "STOPPED" });
    expect((await s.submit(gated(g, async () => 1, "lifecycle"))).status).toBe("ok");
    expect(() => g.resume()).toThrow(GateError);
    expect(() => g.step()).toThrow(GateError);
  });

  it("REPLAN_REQUIRED blocks mutations but allows observations", async () => {
    const s = new OperationScheduler();
    const g = new RunControlGate();
    g.requireReplan();
    expect(await s.submit(gated(g, async () => 1))).toEqual({ status: "blocked", reason: "REPLAN_REQUIRED" });
    expect((await s.submit(gated(g, async () => 1, "observation"))).status).toBe("ok");
    expect(() => g.resume()).toThrow(GateError);
    g.clearReplan();
    expect(g.state).toBe("PAUSED");
  });

  it("waitFor is bounded, cancellable and wakes on state change", async () => {
    const g = new RunControlGate();
    g.pause();
    expect(await g.waitFor((s) => s.control === "RUNNING", 20)).toBe(false);
    const ac = new AbortController();
    const aborted = g.waitFor((s) => s.control === "RUNNING", 5000, ac.signal);
    ac.abort();
    expect(await aborted).toBe(false);
    const woke = g.waitFor((s) => s.control === "RUNNING", 5000);
    setTimeout(() => g.resume(), 10);
    expect(await woke).toBe(true);
  });

  it("emits change events and restores persisted state safely", () => {
    const g = new RunControlGate();
    const seen: string[] = [];
    g.onChange((s, p) => seen.push(`${p.control}->${s.control}`));
    g.pause();
    g.resume();
    expect(seen).toEqual(["RUNNING->PAUSED", "PAUSED->RUNNING"]);
    expect(new RunControlGate({ control: "PAUSE_REQUESTED" }).state).toBe("PAUSED");
    expect(new RunControlGate({ control: "RUNNING", stepMode: true }).state).toBe("PAUSED");
  });
});
