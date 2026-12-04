import { describe, expect, it } from "vitest";
import {
  RunEventSchema,
  RunRecordSchema,
  ToolResultSchema,
  PendingDialogSchema,
  SseEventSchema,
  RunIdSchema,
  newId,
  countResults,
  ID_PREFIX,
} from "../../src/shared/index.js";

describe("shared contracts", () => {
  it("generates IDs matching their schemas", () => {
    const id = newId(ID_PREFIX.run);
    expect(RunIdSchema.parse(id)).toBe(id);
    expect(RunIdSchema.safeParse("s_abcdefgh").success).toBe(false);
  });

  it("round-trips an event through JSON", () => {
    const ev = { seq: 1, ts: new Date().toISOString(), runId: "r_abcdef12", type: "action", actor: "agent", summary: "click Submit", sessionId: "requester", pageId: "p1", durationMs: 12 } as const;
    expect(RunEventSchema.parse(JSON.parse(JSON.stringify(ev)))).toEqual(ev);
    expect(RunEventSchema.safeParse({ ...ev, extra: 1 }).success).toBe(false);
    expect(RunEventSchema.safeParse({ ...ev, summary: "x".repeat(501) }).success).toBe(false);
  });

  it("applies run record defaults", () => {
    const run = RunRecordSchema.parse({
      id: "r_abcdef12", suiteId: "s_abcdef12", suiteName: "S", name: "N", dir: "/x", mode: "interactive",
      lifecycle: "active", control: "RUNNING", stepMode: false, plan: { state: "none", revision: 0 }, lastSeq: 0,
      createdAt: "t", startedAt: "t",
    });
    expect(run.cases).toEqual([]);
    expect(run.reconcileRequired).toBe(false);
    expect(countResults([{ result: "PASS" }, { result: "FAIL" }, { result: "PASS" }])).toEqual({ PASS: 2, FAIL: 1, BLOCKED: 0, SKIPPED: 0, NOT_RUN: 0 });
  });

  it("validates tool results, dialogs and SSE messages", () => {
    expect(ToolResultSchema.parse({ status: "BLOCKED", reason: "PAUSED" }).reason).toBe("PAUSED");
    expect(ToolResultSchema.safeParse({ status: "NOPE" }).success).toBe(false);
    expect(PendingDialogSchema.safeParse({ dialog: "d_abcdef", session: "a", page: "p1", type: "confirm", message: "m", triggerOp: "op_abcdef", triggerStatus: "suspended" }).success).toBe(true);
    expect(SseEventSchema.safeParse({ kind: "other" }).success).toBe(false);
  });
});
