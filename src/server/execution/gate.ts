import type { BlockReason, ControlState } from "../../shared/status.js";
import type { Admission, OperationKind } from "./scheduler.js";

export type GateListener = (state: GateSnapshot, previous: GateSnapshot) => void;

export interface GateSnapshot {
  control: ControlState;
  stepMode: boolean;
  stepPermits: number;
  inFlight: number;
}

export class GateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateError";
  }
}

/**
 * Run-scoped control gate (§5, §9). Pause prevents admission; an admitted operation may finish
 * within its bounded timeout (PAUSE_REQUESTED until it settles, then PAUSED). Step mode grants
 * exactly one browser operation per explicit permit. Stop is terminal.
 */
export class RunControlGate {
  private control: ControlState;
  private stepMode: boolean;
  private stepPermits = 0;
  private inFlight = 0;
  private listeners = new Set<GateListener>();
  private waiters = new Set<() => void>();

  constructor(initial: { control?: ControlState; stepMode?: boolean } = {}) {
    // A restored PAUSE_REQUESTED has nothing in flight any more.
    this.control = initial.control === "PAUSE_REQUESTED" ? "PAUSED" : (initial.control ?? "RUNNING");
    this.stepMode = initial.stepMode ?? false;
    if (this.stepMode && this.control === "RUNNING") this.control = "PAUSED";
  }

  snapshot(): GateSnapshot {
    return { control: this.control, stepMode: this.stepMode, stepPermits: this.stepPermits, inFlight: this.inFlight };
  }

  get state(): ControlState {
    return this.control;
  }

  onChange(l: GateListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Synchronous admission decision; pair with onAdmitted() in the same tick. */
  admit(kind: OperationKind): Admission {
    if (kind === "lifecycle") return { ok: true };
    const block = (reason: BlockReason): Admission => ({ ok: false, reason });
    switch (this.control) {
      case "STOPPED":
        return block("STOPPED");
      case "PAUSED":
        return block("PAUSED");
      case "PAUSE_REQUESTED":
        return block("PAUSE_REQUESTED");
      case "REPLAN_REQUIRED":
        if (kind !== "observation") return block("REPLAN_REQUIRED");
        break;
      case "RUNNING":
        break;
    }
    if (this.stepMode && this.stepPermits <= 0) return block("PAUSED");
    return { ok: true };
  }

  onAdmitted(kind: OperationKind): void {
    if (kind === "lifecycle") return;
    this.mutate(() => {
      this.inFlight++;
      if (this.stepMode) this.stepPermits = Math.max(0, this.stepPermits - 1);
    });
  }

  onSettled(kind: OperationKind): void {
    if (kind === "lifecycle") return;
    this.mutate(() => {
      this.inFlight = Math.max(0, this.inFlight - 1);
      if (this.inFlight === 0) {
        if (this.control === "PAUSE_REQUESTED") this.control = "PAUSED";
        else if (this.control === "RUNNING" && this.stepMode && this.stepPermits === 0) this.control = "PAUSED";
      }
    });
  }

  pause(): ControlState {
    this.mutate(() => {
      if (this.control === "RUNNING" || this.control === "REPLAN_REQUIRED") this.control = this.inFlight > 0 ? "PAUSE_REQUESTED" : "PAUSED";
      this.stepPermits = 0;
    });
    return this.control;
  }

  /** `suspended`: as for step(). */
  resume(suspended = 0): ControlState {
    this.requireNotStopped();
    if (this.control === "REPLAN_REQUIRED") throw new GateError("a revised plan must be approved before resuming");
    if (this.control === "PAUSE_REQUESTED" && this.inFlight - suspended > 0) throw new GateError("pause still pending: the in-flight operation has not settled");
    this.mutate(() => {
      this.stepMode = false;
      this.stepPermits = 0;
      this.control = "RUNNING";
    });
    return this.control;
  }

  /**
   * Grants exactly one browser operation, then pauses again. `suspended` is how many in-flight
   * operations of the run are suspended on a JavaScript dialog: those only finish once the dialog is
   * answered, so a step may be granted for answering it (otherwise a pause would never complete).
   */
  step(suspended = 0): ControlState {
    this.requireNotStopped();
    if (this.control === "REPLAN_REQUIRED") throw new GateError("a revised plan must be approved before stepping");
    if (this.inFlight - suspended > 0) throw new GateError("an operation is still in flight");
    this.mutate(() => {
      this.stepMode = true;
      this.stepPermits = 1;
      this.control = "RUNNING";
    });
    return this.control;
  }

  setStepMode(on: boolean): void {
    this.requireNotStopped();
    this.mutate(() => {
      this.stepMode = on;
      this.stepPermits = 0;
      if (on && this.control === "RUNNING") this.control = this.inFlight > 0 ? "PAUSE_REQUESTED" : "PAUSED";
    });
  }

  stop(): ControlState {
    this.mutate(() => {
      this.control = "STOPPED";
      this.stepPermits = 0;
    });
    return this.control;
  }

  requireReplan(): void {
    this.requireNotStopped();
    this.mutate(() => {
      this.control = "REPLAN_REQUIRED";
    });
  }

  /** After approval of a revised plan: resume in the paused state so a human or agent explicitly continues. */
  clearReplan(next: ControlState = "PAUSED"): void {
    if (this.control !== "REPLAN_REQUIRED") return;
    this.mutate(() => {
      this.control = next;
    });
  }

  /** Bounded, cancellable wait until predicate holds. Never occupies the operation queue. */
  waitFor(predicate: (s: GateSnapshot) => boolean, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (predicate(this.snapshot())) return Promise.resolve(true);
    return new Promise((resolve) => {
      const check = () => {
        if (predicate(this.snapshot())) done(true);
      };
      const done = (v: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.waiters.add(check);
      signal?.addEventListener("abort", onAbort);
    });
  }

  private requireNotStopped(): void {
    if (this.control === "STOPPED") throw new GateError("run is stopped");
  }

  private mutate(fn: () => void): void {
    const prev = this.snapshot();
    fn();
    const next = this.snapshot();
    if (prev.control !== next.control || prev.stepMode !== next.stepMode || prev.stepPermits !== next.stepPermits || prev.inFlight !== next.inFlight) {
      for (const l of this.listeners) l(next, prev);
      for (const w of [...this.waiters]) w();
    }
  }
}
