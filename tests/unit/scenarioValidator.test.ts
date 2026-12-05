import { describe, expect, it } from "vitest";
import type { ScenarioInput } from "../../src/shared/scenario.js";
import { migrateScenario, validateScenario, type ScenarioIssueCode } from "../../src/server/replay/validator.js";

const base = (): ScenarioInput => ({
  schemaVersion: 1,
  id: "sc_abc12345",
  suiteId: "s_abc12345",
  revision: 1,
  title: "Approve an order",
  sourceRun: "r_abc12345",
  skillVersion: "1.1.0",
  environment: { origins: ["https://app.example.test"] },
  roles: [
    { id: "requester", profileId: "req" },
    { id: "approver", profileId: "appr" },
  ],
  params: [{ name: "customer", default: "ACME" }],
  variables: [{ name: "orderId", type: "id", owned: true }],
  cases: [
    {
      id: "TC-01",
      title: "Create and approve",
      steps: [
        { id: "s01", op: "checkpoint", role: "requester", instruction: "Sign in as a requester", expectedState: "The header shows the requester" },
        { id: "s02", op: "navigate", role: "requester", url: { literal: "https://app.example.test/orders/new" } },
        { id: "s03", op: "fill", target: { label: "Customer" }, value: { param: "customer" } },
        { id: "s04", op: "fill", target: { label: "Title" }, value: { concat: [{ literal: "Req " }, { generate: { kind: "id", length: 8 } }] } },
        { id: "s05", op: "select", target: { label: "Kind" }, values: [{ literal: "travel" }] },
        { id: "s06", op: "click", target: { role: "button", name: "Submit" } },
        { id: "s07", op: "capture", name: "orderId", source: "text", target: { testId: "order-id" }, pattern: "(ORD-\\d+)", type: "id" },
        { id: "s08", op: "switch_session", role: "approver" },
        { id: "s09", op: "navigate", url: { concat: [{ literal: "https://app.example.test/orders/" }, { var: "orderId" }] } },
        { id: "s10", op: "click", target: { role: "button", name: "Approve", within: { role: "row", hasText: { var: "orderId" } } } },
        { id: "s11", op: "assert", check: "text", target: { testId: "status" }, expected: { literal: "approved" } },
        { id: "s12", op: "assert", check: "url", expected: { var: "orderId" } },
        { id: "s13", op: "wait", check: "count", target: { role: "row" }, expected: 3 },
        { id: "s14", op: "press", key: "Escape" },
        { id: "s15", op: "screenshot", name: "approved" },
        { id: "s16", op: "dialog", action: "accept", promptText: { param: "customer" }, expectType: "prompt", expectMessage: { literal: "Reason" } },
      ],
    },
  ],
  cleanup: { policy: "best_effort", steps: [{ id: "c01", op: "click", role: "requester", target: { role: "button", name: "Delete", within: { role: "row", hasText: { var: "orderId" } } } }] },
});

const codes = (doc: unknown): ScenarioIssueCode[] => {
  const r = validateScenario(doc);
  return r.ok ? [] : r.issues.map((i) => i.code);
};

const withStep = (step: Record<string, unknown>, mutate?: (d: ScenarioInput) => void) => {
  const d = base();
  d.cases[0]!.steps.push(step as never);
  mutate?.(d);
  return d;
};

describe("scenario validation", () => {
  it("accepts a complete scenario and fills defaults", () => {
    const r = validateScenario(base());
    expect(r.ok ? [] : r.issues).toEqual([]);
    if (!r.ok) return;
    expect(r.scenario.cases[0]!.steps).toHaveLength(16);
    const min = base();
    delete min.params;
    delete min.variables;
    delete min.cleanup;
    min.cases[0]!.steps = [{ id: "s1", op: "navigate", url: { literal: "https://app.example.test/" } }];
    const m = validateScenario(min);
    expect(m.ok && m.scenario.cleanup).toEqual({ policy: "none", steps: [] });
  });

  it("rejects unknown operations and unknown fields", () => {
    expect(codes(withStep({ id: "x1", op: "evaluate", script: "alert(1)" }))).toEqual(["UNKNOWN_OP"]);
    expect(codes(withStep({ id: "x1", op: "click", target: { role: "button", name: "Go" }, script: "x" }))).toEqual(["SCHEMA"]);
    expect(codes(withStep({ id: "x1", op: "click", target: { css: "#go" } }))).toContain("SCHEMA");
    expect(codes({ ...base(), extra: true })).toEqual(["SCHEMA"]);
  });

  it("rejects ref-only and malformed targets", () => {
    expect(codes(withStep({ id: "x1", op: "click", target: { ref: "s1e5" } }))).toEqual(["REF_TARGET"]);
    expect(codes(withStep({ id: "x1", op: "click", target: { role: "button", label: "Go" } }))).toEqual(["BAD_TARGET"]);
    expect(codes(withStep({ id: "x1", op: "click", target: { role: "knob" } }))).toEqual(["BAD_TARGET"]);
    expect(codes(withStep({ id: "x1", op: "click", target: { name: "Go", text: "Go" } }))).toEqual(["BAD_TARGET"]);
    expect(codes(withStep({ id: "x1", op: "click", target: { role: "button", within: { hasText: { literal: "x" } } } }))).toEqual(["BAD_TARGET"]);
  });

  it("rejects positional targets unless the step is confirmed", () => {
    expect(codes(withStep({ id: "x1", op: "click", target: { role: "button", name: "Open", nth: 1 } }))).toEqual(["POSITIONAL"]);
    expect(codes(withStep({ id: "x1", op: "click", target: { role: "button", name: "Open", nth: 1 }, confirmed: true }))).toEqual([]);
  });

  it("rejects script and unsafe URLs and paths", () => {
    expect(codes(withStep({ id: "x1", op: "navigate", url: { literal: "javascript:alert(1)" } }))).toEqual(["UNSAFE_URL"]);
    expect(codes(withStep({ id: "x1", op: "navigate", url: { literal: "file:///etc/passwd" } }))).toEqual(["UNSAFE_URL"]);
    expect(codes(withStep({ id: "x1", op: "navigate", url: { literal: "/relative" } }))).toEqual(["UNSAFE_URL"]);
    expect(codes(withStep({ id: "x1", op: "navigate", url: { var: "orderId" } }))).toEqual(["UNSAFE_URL"]);
    expect(codes(withStep({ id: "x1", op: "navigate", url: { param: "customer" } }))).toEqual([]);
    expect(codes(withStep({ id: "x1", op: "screenshot", name: "../../evil" }))).toEqual(["SCHEMA"]);
    const d = base();
    d.environment.origins = ["ftp://files.example.test"];
    expect(codes(d)).toEqual(["UNSAFE_URL"]);
  });

  it("rejects literal secrets anywhere they could be stored", () => {
    expect(codes(withStep({ id: "x1", op: "fill", target: { label: "Key" }, value: { literal: "Bearer abcdefghijklmnop" } }))).toEqual(["LITERAL_SECRET"]);
    expect(codes(withStep({ id: "x1", op: "fill", target: { label: "Key" }, value: { concat: [{ literal: "password=hunter2" }, { literal: "x" }] } }))).toEqual(["LITERAL_SECRET"]);
    expect(codes(withStep({ id: "x1", op: "checkpoint", instruction: "Type token: abc123xyz", expectedState: "Signed in" }))).toEqual(["LITERAL_SECRET"]);
    expect(codes(withStep({ id: "x1", op: "fill", target: { label: "Key" }, value: { secret: "APP_API_KEY" } }))).toEqual([]);
    expect(codes(withStep({ id: "x1", op: "fill", target: { label: "Key" }, value: { secret: "lower" } }))).toEqual(["SCHEMA"]);
  });

  it("checks parameters, variables and their order", () => {
    expect(codes(withStep({ id: "x1", op: "fill", target: { label: "A" }, value: { param: "missing" } }))).toEqual(["UNDECLARED_PARAM"]);
    expect(codes(withStep({ id: "x1", op: "fill", target: { label: "A" }, value: { var: "other" } }))).toEqual(["UNDECLARED_VAR"]);
    const early = base();
    early.cases[0]!.steps.unshift({ id: "x0", op: "fill", target: { label: "A" }, value: { var: "orderId" } } as never);
    expect(codes(early)).toEqual(["VAR_BEFORE_CAPTURE"]);
    expect(codes(withStep({ id: "x1", op: "capture", name: "orderId", source: "url", type: "integer" }))).toEqual(["UNDECLARED_VAR"]);
    expect(codes(withStep({ id: "x1", op: "capture", name: "orderId", source: "url", pattern: "(a)(b)", type: "id" }))).toEqual(["BAD_PATTERN"]);
    expect(codes(withStep({ id: "x1", op: "capture", name: "orderId", source: "text", type: "id" }))).toEqual(["MISSING_FIELD"]);
  });

  it("checks variable scopes: case-scoped variables end with their case, unshared ones stay with their role", () => {
    const use = (role: string | undefined) => ({ id: "x1", op: "fill", ...(role ? { role } : {}), target: { label: "A" }, value: { var: "orderId" } });
    // Run scope, same role, later case: allowed.
    const later = base();
    later.cases.push({ id: "TC-02", title: "Later", steps: [use(undefined) as never] });
    expect(codes(later)).toEqual([]);
    // Another role needs a shared declaration.
    const other = base();
    other.cases.push({ id: "TC-02", title: "Approver", steps: [use("approver") as never] });
    expect(codes(other)).toEqual(["VAR_SCOPE"]);
    other.variables = [{ name: "orderId", type: "id", shared: true, owned: true }];
    expect(codes(other)).toEqual([]);
    // Case scope: usable in its case, not in the next case or in cleanup.
    const scoped = base();
    scoped.variables = [{ name: "orderId", type: "id", scope: "case", owned: true }];
    scoped.cleanup = { policy: "none", steps: [] };
    expect(codes(scoped)).toEqual([]);
    scoped.cases.push({ id: "TC-02", title: "Later", steps: [use(undefined) as never] });
    scoped.cleanup = { policy: "best_effort", steps: [{ ...use(undefined), id: "c01" } as never] };
    const r = validateScenario(scoped);
    expect(r.ok ? [] : r.issues.map((i) => [i.code, i.path])).toEqual([
      ["VAR_BEFORE_CAPTURE", "cases.1.steps.0.value"],
      ["VAR_BEFORE_CAPTURE", "cleanup.steps.0.value"],
      ["CLEANUP_NOT_OWNED", "cleanup.steps.0"],
    ]);
  });

  it("checks IDs, roles and required fields", () => {
    expect(codes(withStep({ id: "s01", op: "press", key: "Enter" }))).toEqual(["DUPLICATE_ID"]);
    expect(codes(withStep({ id: "x1", op: "switch_session", role: "auditor" }))).toEqual(["UNKNOWN_ROLE"]);
    expect(codes(withStep({ id: "x1", op: "switch_session" }))).toEqual(["MISSING_FIELD"]);
    expect(codes(withStep({ id: "x1", op: "assert", check: "visible" }))).toEqual(["MISSING_FIELD"]);
    expect(codes(withStep({ id: "x1", op: "assert", check: "text", target: { testId: "x" } }))).toEqual(["MISSING_FIELD"]);
    expect(codes(withStep({ id: "x1", op: "press", key: "Ctrl+<script>" }))).toEqual(["BAD_KEY"]);
    expect(codes(withStep({ id: "x1", op: "dialog", action: "dismiss", promptText: { literal: "x" } }))).toEqual(["BAD_DIALOG"]);
    const d = base();
    d.cases.push({ ...d.cases[0]!, steps: [{ id: "y1", op: "press", key: "Tab" }] });
    expect(codes(d)).toEqual(["DUPLICATE_ID"]);
    const c = base();
    c.cleanup = { policy: "required", steps: [] };
    expect(codes(c)).toEqual(["MISSING_FIELD"]);
  });

  it("handles schema versions through the migration entry point", () => {
    expect(codes({ ...base(), schemaVersion: 2 })).toEqual(["VERSION"]);
    expect(codes({ ...base(), schemaVersion: 0 })).toEqual(["VERSION"]);
    expect(codes({ ...base(), schemaVersion: "1" })).toEqual(["VERSION"]);
    expect(codes([])).toEqual(["SCHEMA"]);
    expect(migrateScenario(base()).doc).toMatchObject({ schemaVersion: 1 });
  });
});
