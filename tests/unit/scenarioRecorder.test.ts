import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RunRecordSchema } from "../../src/shared/run.js";
import { parseEventLines } from "../../src/server/runs/store.js";
import { parseAssertion, parseTarget, recordScenario } from "../../src/server/replay/recorder.js";
import { ScenarioRepository } from "../../src/server/replay/repository.js";
import { intentEvents, intentRun } from "../fixtures/runs/intent-run.js";

const loadRun = (dir: string) => ({
  run: RunRecordSchema.parse(JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"))),
  events: parseEventLines(readFileSync(path.join(dir, "steps.jsonl"), "utf8")).events,
});
const codes = (gaps: { code: string }[]) => gaps.map((g) => g.code);
type Steps = { cases: { id: string; steps: Record<string, unknown>[] }[] };

describe("ScenarioRecorder: run with structured intent", () => {
  const d = recordScenario(intentRun, intentEvents);
  const doc = d.doc as unknown as Steps & Record<string, unknown>;
  const steps = (c: number) => doc.cases[c]!.steps;

  it("turns successful actions and assertions into steps", () => {
    expect(d.legacy).toBe(false);
    expect(doc).toMatchObject({ schemaVersion: 1, title: "Order approval", sourceRun: "r_intent01", skillVersion: "1.1.0", environment: { origins: ["http://app.test"] } });
    expect(doc.roles).toEqual([
      { id: "requester", profileId: "requester" },
      { id: "approver", profileId: "approver" },
    ]);
    expect(doc.cases.map((c) => c.id)).toEqual(["setup", "TC-01", "TC-02"]);
    expect(steps(0)).toEqual([{ id: "s2", op: "checkpoint", instruction: "Sign in as requester", expectedState: "Header shows requester", role: "requester", sourceSeq: 2 }]);
    expect(steps(1).map((s) => s.op)).toEqual(["navigate", "fill", "fill", "checkpoint", "click", "capture", "assert"]);
    expect(steps(1)[1]).toMatchObject({ value: { param: "customer" }, role: "requester" });
    expect(steps(1)[2]).toMatchObject({ value: { generate: { kind: "text" } } });
    expect(steps(1)[4]).toMatchObject({ target: { role: "button", name: "Submit", exact: true } });
    expect(steps(1)[5]).toMatchObject({ op: "capture", name: "orderId", source: "text", target: { testId: "order-id" }, pattern: "(ORD-\\d+)", type: "id" });
    expect(doc.params).toEqual([{ name: "customer", default: "ACME" }]);
    // Captured by the requester and used by the approver in the recorded run.
    expect(doc.variables).toEqual([{ name: "orderId", type: "id", shared: true }]);
  });

  it("uses captured variables, answers dialogs once, and keeps interventions as checkpoints", () => {
    expect(steps(2).map((s) => `${s.op}:${s.sourceSeq}`)).toEqual(["navigate:14", "click:15", "dialog:18", "click:19", "click:20", "checkpoint:22", "assert:25"]);
    expect(steps(2)[0]!.url).toEqual({ concat: [{ literal: "http://app.test/orders/" }, { var: "orderId" }] });
    expect(steps(2)[1]!.target).toEqual({ role: "button", name: "Reject", within: { role: "row", hasText: { var: "orderId" } } });
    expect(steps(2)[2]).toMatchObject({ action: "accept", promptText: { literal: "too expensive" }, expectType: "prompt", expectMessage: { literal: "Reason" } });
    expect(steps(2)[5]).toMatchObject({ instruction: "Manual step: Human closed a cookie banner", expectedState: "Banner gone, order list visible" });
  });

  it("reads a generated value back into a variable only when a later step checks it", () => {
    // In the run above nothing checks the generated title: no readback.
    expect(JSON.stringify(doc)).not.toContain("generated6");
    // Here the status assertion expects the generated title: the replay must compare with its own new value.
    const evs = intentEvents.map((e) => (e.seq === 10 ? { ...e, data: { ...e.data, intent: { ...(e.data!.intent as object), args: { check: "text", expected: "Title: Req 123" } } } } : e));
    const d2 = recordScenario(intentRun, evs);
    const s2 = (d2.doc as unknown as Steps).cases[1]!.steps;
    expect(s2.map((s) => s.id).slice(1, 4)).toEqual(["s5", "s6", "s6g"]);
    expect(s2[3]).toEqual({ id: "s6g", op: "capture", name: "generated6", source: "value", target: { label: "Title" }, type: "string", role: "requester", sourceSeq: 6 });
    expect(s2.find((s) => s.sourceSeq === 10)!.expected).toEqual({ concat: [{ literal: "Title: " }, { var: "generated6" }] });
    expect((d2.doc as { variables: unknown[] }).variables).toContainEqual({ name: "generated6", type: "string" });
  });

  it("lists failed and partial events and reports gaps", () => {
    expect(d.omitted.map((o) => `${o.seq}:${o.reason}`)).toEqual([
      "11:did not succeed (FAILED)",
      "12:did not succeed (FAILED)",
      "21:browser_hover is not a replay operation",
      "24:did not succeed (UNCERTAIN)",
    ]);
    expect(codes(d.gaps).sort()).toEqual(["QUERY_DROPPED", "REDACTED_VALUE", "REF_TARGET", "UNCERTAIN_STEP", "UNSUPPORTED_TOOL", "VALUE_IN_TARGET", "VALUE_IN_TARGET"]);
    expect(d.gaps.find((g) => g.code === "VALUE_IN_TARGET")).toMatchObject({ sourceSeq: 19, stepId: "s19" });
  });

  it("is saved as a draft that cannot be approved, and approves once every gap is fixed or resolved", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "bt-rec-"));
    try {
      const repo = new ScenarioRepository(root);
      repo.load();
      const saved = repo.create(intentRun.suiteId, { doc: d.doc, gaps: d.gaps, createdBy: "recorder" });
      expect(codes(saved.revision.gaps)).toEqual(codes(d.gaps));
      expect(() => repo.approve(saved.meta.id, 1, "human")).toThrow(/gap/);
      const fixed = structuredClone(d.doc) as unknown as Steps;
      const tc2 = fixed.cases[2]!;
      tc2.steps = tc2.steps.filter((s) => s.sourceSeq !== 19 && s.sourceSeq !== 20 && s.sourceSeq !== 25);
      // Gaps of changed or removed steps go away; the others carry over until someone resolves them.
      const r2 = repo.addRevision(saved.meta.id, { doc: fixed as never, createdBy: "human" });
      expect(codes(r2.revision.gaps)).toEqual(["REDACTED_VALUE", "QUERY_DROPPED", "UNSUPPORTED_TOOL", "UNCERTAIN_STEP"]);
      expect(() => repo.approve(saved.meta.id, 2, "human")).toThrow(/gap/);
      expect(() => repo.addRevision(saved.meta.id, { doc: fixed as never, createdBy: "human", resolve: [4] })).toThrow(/no gap 4/);
      const r3 = repo.addRevision(saved.meta.id, { doc: fixed as never, createdBy: "human", resolve: [0, 1, 2, 3] });
      expect(r3.revision.gaps).toEqual([]);
      expect(codes(r3.revision.resolvedGaps ?? [])).toEqual(codes(r2.revision.gaps));
      expect(repo.approve(saved.meta.id, 3, "human").state).toBe("approved");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ScenarioRecorder: runs recorded before structured intent", () => {
  it("builds a best-effort single-session draft where every step is a gap", () => {
    const { run, events } = loadRun("examples/e2e/results/run");
    const d = recordScenario(run, events);
    const doc = d.doc as unknown as Steps;
    expect(d.legacy).toBe(true);
    expect(doc.cases.map((c) => c.id)).toEqual(["TC-01", "TC-02", "TC-03", "TC-04", "TC-05", "TC-06", "TC-07"]);
    const tc6 = doc.cases[5]!.steps;
    expect(tc6.map((s) => s.op)).toEqual(["click", "dialog", "navigate", "assert"]);
    expect(tc6[1]).toMatchObject({ action: "dismiss", expectType: "confirm", expectMessage: { literal: "Cancel order ORD-1002?" } });
    // Failed assertions are left out.
    expect(doc.cases[4]!.steps.map((s) => s.op)).toEqual(["click", "fill", "fill", "click"]);
    expect(d.omitted.filter((o) => o.reason.startsWith("did not succeed")).map((o) => o.seq)).toEqual([71, 72]);
    const steps = doc.cases.flatMap((c) => c.steps);
    expect(d.gaps.filter((g) => g.code === "LEGACY_EVENT")).toHaveLength(steps.length);
    expect(d.gaps.filter((g) => g.code === "MISSING_VALUE")).toHaveLength(10);
    expect(new Set(codes(d.gaps))).toEqual(new Set(["LEGACY_EVENT", "MISSING_VALUE", "REF_TARGET"]));
    // Text that looks like a credential is redacted, so the draft can still be saved.
    expect((d.doc as { description?: string }).description).toMatch(/Session: \[REDACTED\]$/);
    const root = mkdtempSync(path.join(os.tmpdir(), "bt-rec-"));
    try {
      const repo = new ScenarioRepository(root);
      repo.load();
      const saved = repo.create(run.suiteId, { doc: d.doc, gaps: d.gaps, createdBy: "recorder" });
      expect(saved.revision).toMatchObject({ state: "draft", gaps: d.gaps });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("builds a best-effort multi-session draft with roles per session", () => {
    const { run, events } = loadRun("examples/e2e/results-multi/run");
    const d = recordScenario(run, events);
    const doc = d.doc as unknown as Steps & { roles: { id: string }[]; environment: { origins: string[] } };
    expect(d.legacy).toBe(true);
    expect(doc.roles.map((r) => r.id)).toEqual(["requester", "approver"]);
    expect(doc.environment.origins).toEqual(["http://127.0.0.1:47950"]);
    const tc2 = doc.cases.find((c) => c.id === "TC-02")!.steps;
    expect(tc2.map((s) => `${s.op}:${s.role}`)).toEqual(["navigate:approver", "assert:approver", "assert:approver", "assert:approver", "click:approver", "assert:approver", "assert:requester"]);
    const tc5 = doc.cases.find((c) => c.id === "TC-05")!.steps;
    expect(tc5.find((s) => s.op === "dialog")).toMatchObject({ action: "accept", expectType: "prompt", promptText: { param: "prompt92" } });
    expect(new Set(codes(d.gaps))).toEqual(new Set(["LEGACY_EVENT", "MISSING_VALUE"]));
    expect(d.omitted.map((o) => o.seq)).toEqual(expect.arrayContaining([43, 94, 97]));
  });

  it("parses target and assertion summaries", () => {
    expect(parseTarget('button "Approve ORD-1004"')).toEqual({ role: "button", name: "Approve ORD-1004" });
    expect(parseTarget('label "Item"')).toEqual({ label: "Item" });
    expect(parseTarget("f3e41")).toEqual({ ref: "f3e41" });
    expect(parseTarget("alert")).toEqual({ role: "alert" });
    expect(parseTarget("not a target")).toBeUndefined();
    expect(parseAssertion('text "Signed in as" text "approver"')).toEqual({ check: "text", target: { text: "Signed in as" }, expected: { literal: "approver" } });
    expect(parseAssertion('button "Approve" count 0')).toEqual({ check: "count", target: { role: "button", name: "Approve" }, expected: 0 });
    expect(parseAssertion("alert visible")).toEqual({ check: "visible", target: { role: "alert" } });
    expect(parseAssertion('url "/orders"')).toEqual({ check: "url", expected: { literal: "/orders" } });
  });
});
