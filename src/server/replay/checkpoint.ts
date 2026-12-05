/** What a human sends to continue a replay waiting at a checkpoint. */
export interface CheckpointConfirmation {
  /** What the human did; required, recorded as the intervention. */
  note: string;
  /** Values of the variables the checkpoint `provides`. */
  variables?: Record<string, string>;
  by?: string;
}

export class CheckpointError extends Error {
  constructor(
    message: string,
    readonly code: "NO_CHECKPOINT" | "INVALID_ARGS",
  ) {
    super(message);
    this.name = "CheckpointError";
  }
}

interface Pending {
  stepId: string;
  /** Returns a reason when the confirmation cannot be accepted. */
  check: (c: CheckpointConfirmation) => string | undefined;
  resolve: (c: CheckpointConfirmation) => void;
}

/**
 * Checkpoints replays are waiting at, one per run. The engine waits outside the browser queue; a
 * confirmation that the checkpoint would not accept (no note, missing or invalid variables) is
 * refused right away, and the replay keeps waiting.
 */
export class CheckpointManager {
  private readonly pending = new Map<string, Pending>();

  /** Resolves with the confirmation, or undefined when `signal` aborts first. */
  wait(runId: string, stepId: string, check: Pending["check"], signal: AbortSignal): Promise<CheckpointConfirmation | undefined> {
    return new Promise((resolve) => {
      const done = (c: CheckpointConfirmation | undefined) => {
        if (this.pending.get(runId)?.stepId === stepId) this.pending.delete(runId);
        signal.removeEventListener("abort", onAbort);
        resolve(c);
      };
      const onAbort = () => done(undefined);
      if (signal.aborted) return resolve(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(runId, { stepId, check, resolve: done });
    });
  }

  waiting(runId: string): string | undefined {
    return this.pending.get(runId)?.stepId;
  }

  /** Accepts a confirmation for the checkpoint `runId` is waiting at (optionally only if it is `stepId`). */
  confirm(runId: string, c: CheckpointConfirmation, stepId?: string): string {
    const p = this.pending.get(runId);
    if (!p || (stepId !== undefined && p.stepId !== stepId)) throw new CheckpointError(`run ${runId} is not waiting at ${stepId ? `checkpoint ${stepId}` : "a checkpoint"}`, "NO_CHECKPOINT");
    if (typeof c.note !== "string" || !c.note.trim()) throw new CheckpointError("describe what you did in a note", "INVALID_ARGS");
    if (c.note.length > 1000) throw new CheckpointError("the note is longer than 1000 characters", "INVALID_ARGS");
    const why = p.check(c);
    if (why) throw new CheckpointError(why, "INVALID_ARGS");
    p.resolve(c);
    return p.stepId;
  }
}
