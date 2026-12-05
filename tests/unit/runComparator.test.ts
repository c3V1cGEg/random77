import { describe, expect, it } from "vitest";
import type { RunEvent } from "../../src/shared/events.js";
import type { RunRecord } from "../../src/shared/run.js";
import type { Scenario, Step } from "../../src/shared/scenario.js";
import { CompareError, compareRuns } from "../../src/server/replay/comparator.js";

const nav: Step = { id: "n", op: "navigate", url: { literal: "http://app.test/orders" } };
const check = (expected: string, id = "a"): Step => ({ id, op: "assert", check: "exactText", target: { testId: "status" }, expected: { literal: expected } });
const fillAmount: Step = { id: "f", op: "fill", target: { label: "Amount" }, value: { param: "amount" } };

function scenario(revision: number, cases: Scenario["cases"]): Scenario {
  return { schemaVersion: 1, id: "sc_1", suiteId: "s", revision, title: "T", environment: { origins: ["http://app.test"] }, roles: [{ id: "main", profileId: "default" }], cases } as unknown as Scenario;
}

function run(id: string, revision: number, results: Record<string, string>, params: Record<string, string> = {}): RunRecord {
  return {
    id,
    suiteId: "s",
    cases: Object.entries(results).map(([caseId, result]) => ({ id: caseId, title: caseId, result })),
    replay: { scenarioId: "sc_1", scenarioRevision: revision, sha256: "0".repeat(64), params },
  } as unknown as RunRecord;
}

/** Events of a replay: each `case/step` maps to the tool status it ended with. */
function events(outcomes: Record<string, string>, extra: Partial<RunEvent>[] = []): RunEvent[] {
  let seq = 0;
  const out = Object.entries(outcomes).map(([key, status]) => {
    const [caseId, stepId] = key.split("/");
    return { seq: ++seq, type: "assertion", tool: "browser_assert", status, caseId, stepId, summary: key } as unknown as RunEvent;
  });
  return [...out, ...extra.map((e) => ({ seq: ++seq, summary: "", ...e }) as RunEvent)];
}

describe("RunComparator: replay against an earlier replay of the same scenario", () => {
  const rev1 = scenario(1, [
    { id: "TC-01", title: "fixed", steps: [nav, check("approved")] },
    { id: "TC-02", title: "still failing", steps: [nav, check("approved")] },
    { id: "TC-03", title: "blocked", steps: [nav, check("approved")] },
    { id: "TC-04", title: "amount", steps: [nav, fillAmount, check("approved")] },
    { id: "TC-05", title: "removed later", steps: [nav, check("x")] },
    { id: "TC-06", title: "not reached", steps: [nav, check("approved")] },
  ]);
  const source = run("r_src", 1, { "TC-01": "FAIL", "TC-02": "FAIL", "TC-03": "PASS", "TC-04": "FAIL", "TC-05": "PASS", "TC-06": "PASS" }, { amount: "10" });
  const sourceEvents = events({ "TC-01/n": "OK", "TC-01/a": "FAILED", "TC-02/a": "FAILED", "TC-04/a": "FAILED", "TC-06/n": "OK", "TC-06/a": "OK" }, [
    { type: "intervention", caseId: "TC-02", stepId: "a", summary: "Human closed a banner" } as Partial<RunEvent>,
  ]);

  it("claims fixes and new failures only for equivalent cases, and explains every other verdict", () => {
    const rev2 = scenario(2, [...rev1.cases.filter((c) => c.id !== "TC-05"), { id: "TC-07", title: "new", steps: [nav] }]);
    const replay = run("r_rep", 2, { "TC-01": "PASS", "TC-02": "FAIL", "TC-03": "BLOCKED", "TC-04": "PASS", "TC-06": "FAIL", "TC-07": "PASS" }, { amount: "20" });
    const cmp = compareRuns({ source, sourceEvents, replay, replayEvents: events({ "TC-01/n": "OK", "TC-01/a": "OK", "TC-04/a": "OK", "TC-06/n": "ERROR" }), scenario: rev2, sourceScenario: rev1 });
    const v = Object.fromEntries(cmp.cases.map((c) => [c.caseId, c]));
    expect(v["TC-01"]).toMatchObject({ verdict: "fixed", equivalent: true });
    expect(v["TC-01"]!.steps.map((s) => s.change ?? null)).toEqual([null, "fixed"]);
    expect(v["TC-02"]).toMatchObject({ verdict: "unchanged_fail", interventions: { source: [{ stepId: "a", summary: "Human closed a banner" }], replay: [] } });
    expect(v["TC-02"]!.reasons).toEqual(["1 check(s) did not run in the replay"]);
    expect(v["TC-03"]).toMatchObject({ verdict: "inconclusive", equivalent: true });
    expect(v["TC-03"]!.reasons[0]).toMatch(/only PASS and FAIL are compared/);
    // Same steps, but the amount it fills differs: a pass now is no fix.
    expect(v["TC-04"]).toMatchObject({ verdict: "not_comparable", equivalent: false, reasons: ["parameter value(s) differ: amount"], steps: [] });
    expect(v["TC-05"]).toMatchObject({ verdict: "only_in_source", skippedChecks: [expect.stringMatching(/^assert/)] });
    expect(v["TC-07"]).toMatchObject({ verdict: "only_in_replay" });
    // The replay stopped before the check: it is a new failure of the case, and the check is listed as skipped.
    expect(v["TC-06"]).toMatchObject({ verdict: "new_failure", skippedChecks: [expect.stringMatching(/^assert/)] });
    expect(v["TC-06"]!.steps.map((s) => [s.source, s.replay, s.change ?? null])).toEqual([
      ["pass", "fail", null],
      ["pass", "not_run", null],
    ]);
    expect(cmp.summary).toMatchObject({ fixed: 1, new_failure: 1, unchanged_fail: 1, inconclusive: 1, not_comparable: 1, only_in_source: 1, only_in_replay: 1, skippedChecks: 3, interventions: { source: 1, replay: 0 } });
    expect(cmp.revision).toEqual({ source: 1, replay: 2, changed: true, changedCases: ["TC-04", "TC-05", "TC-07"] });
    expect(cmp.notes.join(" ")).toMatch(/Manual interventions/);
  });

  it("treats steps that differ only in IDs, notes and timeouts as equivalent, and a changed precondition as not", () => {
    const cosmetic = scenario(2, [{ id: "TC-01", title: "fixed", steps: [{ ...nav, id: "x1", note: "open the list", timeoutMs: 9000 }, { ...check("approved"), id: "x2" }] }]);
    const replay = run("r_rep", 2, { "TC-01": "PASS" }, { amount: "10" });
    const ok = compareRuns({ source, sourceEvents, replay, replayEvents: events({ "TC-01/x1": "OK", "TC-01/x2": "OK" }), scenario: cosmetic, sourceScenario: rev1 });
    expect(ok.cases.find((c) => c.caseId === "TC-01")).toMatchObject({ verdict: "fixed", equivalent: true });

    const moved = scenario(2, [{ id: "TC-01", title: "fixed", steps: [{ ...nav, url: { literal: "http://app.test/other" } }, check("approved")] }]);
    const changed = compareRuns({ source, sourceEvents, replay, replayEvents: events({ "TC-01/a": "OK" }), scenario: moved, sourceScenario: rev1 }).cases.find((c) => c.caseId === "TC-01")!;
    expect(changed).toMatchObject({ verdict: "not_comparable", reasons: ["the preconditions differ: steps were added, removed, reordered or changed"], skippedChecks: [] });
  });

  it("refuses runs that are not replays or replay another scenario", () => {
    const plain = { ...source, replay: undefined } as RunRecord;
    const base = { source, sourceEvents, replayEvents: [], scenario: rev1, sourceScenario: rev1 };
    expect(() => compareRuns({ ...base, replay: plain })).toThrow(expect.objectContaining({ code: "NOT_A_REPLAY" }));
    const other = { ...source, replay: { ...source.replay!, scenarioId: "sc_2" } } as RunRecord;
    expect(() => compareRuns({ ...base, source: other, replay: run("r_rep", 1, {}) })).toThrow(CompareError);
    expect(() => compareRuns({ ...base, sourceScenario: undefined, replay: run("r_rep", 1, {}) } as never)).toThrow(/was not recorded from run r_src/);
  });
});
