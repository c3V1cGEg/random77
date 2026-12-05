import type { RunEvent } from "../../../src/shared/events.js";
import type { RunRecord } from "../../../src/shared/run.js";

/** A run recorded with structured intent: requester creates an order, approver rejects it with a reason. */
export const intentRun: RunRecord = {
  id: "r_intent01",
  suiteId: "s_intent01",
  suiteName: "Orders",
  name: "Order approval",
  dir: "x",
  lifecycle: "COMPLETED",
  control: "RUNNING",
  mode: "manual",
  stepMode: false,
  plan: { state: "approved", revision: 1, approvedRevision: 1 },
  strategies: [],
  skillVersion: "1.1.0",
  sessions: [
    { sessionId: "requester", profileId: "requester", entryUrl: "http://app.test/" },
    { sessionId: "approver", profileId: "approver" },
  ],
  cases: [
    { id: "TC-01", title: "Requester creates an order", result: "PASS" },
    { id: "TC-02", title: "Approver rejects it", result: "PASS" },
  ],
  instructions: [],
  uncertain: [],
  reconcileRequired: false,
  lastSeq: 30,
  createdAt: "2026-12-05T10:00:00Z",
  startedAt: "2026-12-05T10:00:00Z",
} as unknown as RunRecord;

let seq = 0;
const ev = (e: Partial<RunEvent> & { type: RunEvent["type"] }): RunEvent =>
  ({ seq: ++seq, ts: "2026-12-05T10:00:00Z", runId: "r_intent01", actor: "agent", summary: `${e.tool ?? e.type}`, ...e }) as RunEvent;
const intent = (tool: string, rest: Record<string, unknown>) => ({ intent: { v: 1, tool, ...rest } });
const act = (tool: string, sessionId: string, caseId: string, status: string, rest: Record<string, unknown>, extra: Partial<RunEvent> = {}) =>
  ev({ type: tool === "browser_assert" || tool === "browser_wait_for" ? "assertion" : "action", tool, sessionId, caseId, status, data: intent(tool, rest), ...extra });

export const intentEvents: RunEvent[] = [
  ev({ type: "session.opened", tool: "browser_open", sessionId: "requester", status: "OK" }), // 1
  ev({ type: "checkpoint", summary: "Sign in as requester", data: { checkpoint: { instruction: "Sign in as requester", expectedState: "Header shows requester", sessionId: "requester" } } }), // 2
  ev({ type: "case.started", caseId: "TC-01", sessionId: "requester" }), // 3
  act("browser_navigate", "requester", "TC-01", "OK", { args: { url: "http://app.test/orders/new" } }), // 4
  act("browser_fill", "requester", "TC-01", "OK", { target: { label: "Customer" }, args: { value: "ACME", input: { kind: "param", name: "customer" } } }), // 5
  act("browser_fill", "requester", "TC-01", "OK", { target: { label: "Title" }, args: { value: "Req 123", input: { kind: "generated", rule: "text" } } }), // 6
  act("browser_fill", "requester", "TC-01", "OK", { target: { label: "PIN" }, args: { value: "[REDACTED]", redacted: true } }), // 7
  act("browser_click", "requester", "TC-01", "OK", { target: { role: "button", name: "Submit", exact: true }, ref: "s2e9" }), // 8
  ev({ type: "capture", tool: "browser_capture", sessionId: "requester", caseId: "TC-01", status: "OK", data: { ...intent("browser_capture", { target: { testId: "order-id" }, args: { name: "orderId", source: "text", pattern: "(ORD-\\d+)", type: "id" } }), capture: { name: "orderId", value: "ORD-17", type: "id" } } }), // 9
  act("browser_assert", "requester", "TC-01", "OK", { target: { testId: "status" }, args: { check: "text", expected: "Pending" } }), // 10
  act("browser_click", "requester", "TC-01", "FAILED", { target: { role: "button", name: "Nope" } }), // 11
  act("browser_assert", "requester", "TC-01", "FAILED", { target: { testId: "total" }, args: { check: "text", expected: "100" } }), // 12
  ev({ type: "case.started", caseId: "TC-02", sessionId: "approver" }), // 13
  act("browser_navigate", "approver", "TC-02", "OK", { args: { url: "http://app.test/orders/ORD-17?…" } }), // 14
  act("browser_click", "approver", "TC-02", "DIALOG_PENDING", { target: { role: "button", name: "Reject", within: { role: "row", hasText: "ORD-17" } } }, { operationId: "op_reject1" }), // 15
  act("browser_assert", "approver", "TC-02", "OK", { args: { check: "dialog", expected: "Reason", dialogType: "prompt" } }), // 16
  act("browser_click", "approver", "TC-02", "OK", { target: { role: "button", name: "Reject", within: { role: "row", hasText: "ORD-17" } } }, { operationId: "op_reject1" }), // 17
  ev({ type: "dialog.resolved", tool: "browser_handle_dialog", sessionId: "approver", caseId: "TC-02", status: "OK", data: intent("browser_handle_dialog", { args: { action: "accept", promptText: "too expensive", dialogType: "prompt" } }) }), // 18
  act("browser_click", "approver", "TC-02", "OK", { target: { role: "button", name: "Approve ORD-17" } }), // 19
  act("browser_click", "approver", "TC-02", "OK", { ref: "s5e3", targetIssue: "unresolved" }), // 20
  act("browser_hover", "approver", "TC-02", "OK", { target: { role: "menu" } }), // 21
  ev({ type: "intervention", actor: "human", summary: "Human closed a cookie banner", sessionId: "approver" }), // 22
  ev({ type: "reconciled", summary: "Banner gone, order list visible" }), // 23
  ev({ type: "uncertain", tool: "browser_click", sessionId: "approver", caseId: "TC-02", status: "UNCERTAIN", data: intent("browser_click", { target: { role: "button", name: "Save" } }) }), // 24
  act("browser_assert", "approver", "TC-02", "OK", { target: { role: "row", name: "ORD-17" }, args: { check: "text", expected: "Rejected" } }), // 25
];
