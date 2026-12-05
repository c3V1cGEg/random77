import type { BlockReason } from "../../shared/status.js";

/**
 * Promise-based serialized browser operation scheduler (§5).
 *
 * - Operations run strictly one at a time in FIFO order, even when requests arrive concurrently.
 * - Admission is checked synchronously immediately before invocation (no await in between).
 * - A timeout returns TIMEOUT to the caller but does NOT assume the in-flight Playwright call was
 *   cancelled: the queue stays blocked until the operation settles, or until the settle limit
 *   elapses and the recovery hook has run.
 * - An operation may suspend itself (pending JavaScript dialog). Its caller is answered at once,
 *   the queue continues with only the operations the reservation admits, and the reservation is
 *   released when the original operation settles.
 */

export type OperationKind = "mutation" | "observation" | "dialog" | "lifecycle";

export type Admission = { ok: true } | { ok: false; reason: BlockReason; detail?: string };

export interface OperationContext {
  readonly id: string;
  /** Suspends this operation: answers the caller with `info` and reserves the scheduler. */
  suspend(info: unknown, reservation: (op: OperationSpec<unknown>) => boolean): void;
  readonly suspended: boolean;
}

export interface OperationSpec<T> {
  id: string;
  kind: OperationKind;
  label: string;
  runId?: string;
  sessionId?: string;
  /** Caller-visible timeout. Use Playwright-native timeouts inside `run` as the primary mechanism. */
  timeoutMs: number;
  /** Synchronous admission gate, evaluated immediately before invocation. */
  admit?: () => Admission;
  /** Called synchronously right after admission and right before `run` is invoked. */
  onAdmitted?: () => void;
  run: (ctx: OperationContext) => Promise<T>;
  /** For suspended operations: receives the final outcome when the original promise settles. */
  onLateSettle?: (outcome: SettledOutcome<T>) => void;
  /** Always called once when the operation's own promise settles (or is abandoned after recovery). */
  onSettled?: (outcome: SettledOutcome<T>) => void;
}

export type SettledOutcome<T> = { status: "ok"; value: T } | { status: "error"; error: Error } | { status: "abandoned" };

export type Outcome<T> =
  | { status: "ok"; value: T; durationMs: number }
  | { status: "error"; error: Error; durationMs: number }
  | { status: "blocked"; reason: BlockReason; detail?: string }
  | { status: "timeout"; durationMs: number }
  | { status: "suspended"; info: unknown; durationMs: number };

interface Queued {
  spec: OperationSpec<unknown>;
  resolve: (o: Outcome<unknown>) => void;
}

interface Suspension {
  opId: string;
  runId?: string;
  reservation: (op: OperationSpec<unknown>) => boolean;
  settled: Promise<void>;
}

export interface SchedulerOptions {
  /** Extra time after a caller timeout to wait for the operation to settle before recovery. */
  settleGraceMs?: number;
  /** Controlled recovery for an operation that never settled (e.g. close the browser context). */
  onStuck?: (spec: OperationSpec<unknown>) => Promise<void>;
  log?: (msg: string) => void;
}

export class OperationScheduler {
  private queue: Queued[] = [];
  private active: OperationSpec<unknown> | null = null;
  private suspension: Suspension | null = null;
  private shuttingDown = false;
  private idleWaiters: (() => void)[] = [];
  private readonly settleGraceMs: number;

  constructor(private readonly opts: SchedulerOptions = {}) {
    this.settleGraceMs = opts.settleGraceMs ?? 30_000;
  }

  get busy(): boolean {
    return this.active !== null || this.queue.length > 0;
  }

  get activeOperation(): { id: string; label: string; runId?: string } | null {
    return this.active ? { id: this.active.id, label: this.active.label, ...(this.active.runId ? { runId: this.active.runId } : {}) } : null;
  }

  get suspendedOperationId(): string | null {
    return this.suspension?.opId ?? null;
  }

  /** The run of the operation suspended on a dialog, if any. */
  get suspendedRunId(): string | null {
    return this.suspension?.runId ?? null;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  submit<T>(spec: OperationSpec<T>): Promise<Outcome<T>> {
    if (this.shuttingDown) return Promise.resolve({ status: "blocked", reason: "SHUTTING_DOWN" });
    return new Promise<Outcome<T>>((resolve) => {
      this.queue.push({ spec: spec as OperationSpec<unknown>, resolve: resolve as (o: Outcome<unknown>) => void });
      this.pump();
    });
  }

  /** Resolves when no operation is active, queued or suspended. */
  whenIdle(): Promise<void> {
    if (!this.busy && !this.suspension) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /** Rejects new work, blocks queued work, and waits (bounded) for active/suspended operations. */
  async shutdown(maxWaitMs = 30_000): Promise<void> {
    this.shuttingDown = true;
    for (const q of this.queue.splice(0)) q.resolve({ status: "blocked", reason: "SHUTTING_DOWN" });
    await Promise.race([this.whenIdle(), new Promise((r) => setTimeout(r, maxWaitMs).unref?.())]);
  }

  private notifyIdle(): void {
    if (this.busy || this.suspension) return;
    for (const w of this.idleWaiters.splice(0)) w();
  }

  private pump(): void {
    while (!this.active && this.queue.length > 0) {
      const next = this.queue.shift()!;
      const { spec } = next;
      if (this.suspension && !this.suspension.reservation(spec)) {
        next.resolve({ status: "blocked", reason: "DIALOG_PENDING", detail: `operation ${this.suspension.opId} is suspended by a JavaScript dialog` });
        continue;
      }
      // Admission and invocation happen synchronously in this same tick (§5).
      const admission = spec.admit ? spec.admit() : ({ ok: true } as const);
      if (!admission.ok) {
        next.resolve({ status: "blocked", reason: admission.reason, ...(admission.detail ? { detail: admission.detail } : {}) });
        continue;
      }
      this.active = spec;
      spec.onAdmitted?.();
      this.execute(next);
    }
    this.notifyIdle();
  }

  private execute(q: Queued): void {
    const { spec } = q;
    const started = Date.now();
    let answered = false;
    let isSuspended = false;
    let releaseQueue: () => void = () => {};
    const queueReleased = new Promise<void>((r) => (releaseQueue = r));
    const answer = (o: Outcome<unknown>) => {
      if (answered) return;
      answered = true;
      q.resolve(o);
    };

    let settleSuspension: () => void = () => {};
    let stuckTimer: ReturnType<typeof setTimeout> | undefined;
    const ctx: OperationContext = {
      id: spec.id,
      get suspended() {
        return isSuspended;
      },
      suspend: (info, reservation) => {
        if (isSuspended || answered) return;
        isSuspended = true;
        // A suspended operation waits for explicit dialog resolution, not for the stuck limit.
        clearTimeout(stuckTimer);
        this.suspension = { opId: spec.id, ...(spec.runId ? { runId: spec.runId } : {}), reservation, settled: new Promise<void>((r) => (settleSuspension = r)) };
        answer({ status: "suspended", info, durationMs: Date.now() - started });
        releaseQueue();
      },
    };

    let promise: Promise<unknown>;
    try {
      promise = spec.run(ctx);
    } catch (e) {
      promise = Promise.reject(e);
    }

    const timer = setTimeout(() => {
      if (!isSuspended) answer({ status: "timeout", durationMs: Date.now() - started });
    }, spec.timeoutMs);

    let settled = false;
    const finish = (outcome: SettledOutcome<unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      if (outcome.status === "ok") answer({ status: "ok", value: outcome.value, durationMs });
      else if (outcome.status === "error") answer({ status: "error", error: outcome.error, durationMs });
      if (isSuspended) {
        spec.onLateSettle?.(outcome);
        if (this.suspension?.opId === spec.id) this.suspension = null;
        settleSuspension();
      }
      spec.onSettled?.(outcome);
      if (isSuspended) {
        // The queue was already released at suspension; resume normal pumping and idle notification.
        this.pump();
        return;
      }
      releaseQueue();
    };

    promise.then(
      (value) => finish({ status: "ok", value }),
      (err: unknown) => finish({ status: "error", error: err instanceof Error ? err : new Error(String(err)) }),
    );

    // Hard limit: if the operation never settles, run controlled recovery before admitting more work.
    stuckTimer = setTimeout(async () => {
      if (settled || isSuspended) return;
      this.opts.log?.(`operation ${spec.id} (${spec.label}) did not settle; running recovery`);
      try {
        await this.opts.onStuck?.(spec);
      } catch (e) {
        this.opts.log?.(`recovery for ${spec.id} failed: ${(e as Error).message}`);
      }
      finish({ status: "abandoned" });
    }, spec.timeoutMs + this.settleGraceMs);
    stuckTimer.unref?.();

    void queueReleased.then(() => {
      if (settled) clearTimeout(stuckTimer);
      if (this.active === spec) this.active = null;
      this.pump();
    });
  }
}
