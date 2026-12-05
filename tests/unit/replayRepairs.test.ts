import { describe, expect, it } from "vitest";
import type { RunEvent } from "../../src/shared/events.js";
import { RepairError, ReplayRepairs } from "../../src/server/replay/repairs.js";
import type { RunManager } from "../../src/server/runs/manager.js";
import type { ScenarioRepository } from "../../src/server/replay/repository.js";

function fakeRuns(lifecycle: string, events: Partial<RunEvent>[], replay = true) {
  const evs = events.map((e, i) => ({ seq: i + 1, ts: `2026-01-01T00:00:0${i}Z`, runId: "r_1", actor: "replay", summary: "", ...e }) as RunEvent);
  return {
    store: {
      has: (id: string) => id === "r_1",
      get: () => ({ id: "r_1", lifecycle, ...(replay ? { replay: { scenarioId: "sc_1", scenarioRevision: 1 } } : {}) }),
      events: (_id: string, o: { types?: readonly string[] } = {}) => evs.filter((e) => !o.types || o.types.includes(e.type)),
    },
    event: () => {
      throw new Error("must not record");
    },
  } as unknown as RunManager;
}
const noScenarios = {} as ScenarioRepository;
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as RepairError).code;
  }
  return "none";
};

describe("replay repairs", () => {
  it("are proposed only for a replay that has finished", () => {
    expect(code(() => new ReplayRepairs(fakeRuns("active", []), noScenarios).propose("r_1", { stepId: "s1", target: { label: "x" }, rationale: "r", proposedBy: "a" }))).toBe("NOT_FINISHED");
    expect(code(() => new ReplayRepairs(fakeRuns("interrupted", []), noScenarios).failures("r_1"))).toBe("NOT_FINISHED");
    expect(code(() => new ReplayRepairs(fakeRuns("completed", [], false), noScenarios).failures("r_1"))).toBe("NOT_REPLAY");
    expect(code(() => new ReplayRepairs(fakeRuns("completed", []), noScenarios).list("r_x"))).toBe("NOT_REPLAY");
  });

  it("derive their state from the run's events; a decision counts once and only for a known proposal", () => {
    const repair = { scenarioId: "sc_1", baseRevision: 1, op: "click", failure: { code: "TARGET_MISSING", message: "m", seq: 1 }, before: { label: "a" }, after: { label: "b" }, rationale: "r", proposedBy: "Claude Code", changesCheck: false };
    const runs = fakeRuns("completed", [
      { type: "action", status: "ERROR:TARGET_MISSING", stepId: "s1" },
      { type: "repair.proposed", actor: "agent", stepId: "s1", caseId: "TC-01", data: { repair } },
      { type: "repair.rejected", actor: "human", stepId: "s1", data: { decision: { repair: 99, by: "x", note: "unknown proposal" } } },
      { type: "repair.approved", actor: "human", stepId: "s1", data: { decision: { repair: 2, by: "lead", revision: 2 } } },
      { type: "repair.proposed", actor: "agent", stepId: "s1", caseId: "TC-01", data: { repair } },
    ]);
    const list = new ReplayRepairs(runs, noScenarios).list("r_1");
    expect(list.map((r) => [r.id, r.state, r.decidedBy, r.revision])).toEqual([
      [2, "approved", "lead", 2],
      [5, "proposed", undefined, undefined],
    ]);
    expect(code(() => new ReplayRepairs(runs, noScenarios).reject("r_1", 2, "lead", "late"))).toBe("DECIDED");
    expect(code(() => new ReplayRepairs(runs, noScenarios).get("r_1", 3))).toBe("REPAIR_NOT_FOUND");
  });
});
