import { describe, expect, it } from "vitest";
import type { RunEvent } from "../../src/shared/events.js";
import { segments } from "../../src/ui/pages/RunPage.js";

const ev = (seq: number, type: string, caseId?: string): RunEvent => ({ seq, ts: "", runId: "r", type, actor: "agent", summary: "", ...(caseId ? { caseId } : {}) }) as RunEvent;

describe("timeline case groups", () => {
  it("keeps events with no case in the open case until its result; run events stand alone", () => {
    const g = segments([ev(1, "run.started"), ev(2, "case.started", "A"), ev(3, "control"), ev(4, "action", "A"), ev(5, "case.result", "A"), ev(6, "note"), ev(7, "case.started", "B"), ev(8, "run.interrupted"), ev(9, "action", "B")]);
    expect(g.map((s) => [s.caseId ?? "-", s.events.map((e) => e.seq)])).toEqual([
      ["-", [1]],
      ["A", [2, 3, 4, 5]],
      ["-", [6]],
      ["B", [7]],
      ["-", [8]],
      ["B", [9]],
    ]);
  });
});
