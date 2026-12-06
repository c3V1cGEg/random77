import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PreflightResult } from "../../src/shared/preflight.js";
import { App } from "../../src/ui/App.js";
import { redactValue } from "../../src/ui/pages/RunPage.js";

class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((m: MessageEvent<string>) => void) | null = null;
  constructor(readonly url: string) {}
  close() {}
}

const XSS = `<img src=x onerror="window.__pwned=1">`;
const SHA = "a".repeat(64);

const meta = (over: Record<string, unknown> = {}) => ({
  id: "sc_1",
  suiteId: "s_1",
  title: `Approval ${XSS}`,
  sourceRun: "r_src",
  createdAt: "2026-01-01T00:00:00Z",
  revisions: [
    { revision: 1, state: "approved", createdAt: "2026-01-01T00:00:00Z", createdBy: "lead", sha256: SHA, gaps: [], approvedBy: "lead" },
    { revision: 2, state: "draft", createdAt: "2026-01-02T00:00:00Z", createdBy: "agent", sha256: SHA, gaps: [{ code: "UNRESOLVED_REF", message: "Step s4 needs a stable target", stepId: "s4" }] },
  ],
  ...over,
});

const preflight = (over: Partial<PreflightResult> = {}): PreflightResult => ({
  ok: true,
  scenarioId: "sc_1",
  revision: 1,
  title: "Approval",
  suiteId: "s_1",
  sourceRun: "r_src",
  environment: { origins: ["http://127.0.0.1:4000"], production: [] },
  roles: [
    { id: "requester", profileId: "alice", available: true },
    { id: "approver", profileId: "bob", available: true },
  ],
  params: [{ name: "amount", required: true, source: "given", value: "7" }],
  data: { generated: [{ stepId: "a2", kind: "text" }], secrets: ["APP_PASSWORD"] },
  checkpoints: [{ stepId: "cp", instruction: "Approve in the back office", expectedState: "Request approved" }],
  cleanup: { policy: "best_effort", steps: 1 },
  mutatingSteps: 4,
  gaps: [],
  checks: [{ id: "scenario", status: "pass", message: "ok" }],
  ...over,
});

function replayRun(over: Record<string, unknown> = {}, replay: Record<string, unknown> = {}) {
  return {
    id: "r_2",
    suiteId: "s_1",
    suiteName: "Checkout",
    name: "Replay of Approval",
    dir: "x",
    mode: "replay",
    lifecycle: "active",
    control: "RUNNING",
    stepMode: false,
    plan: { state: "approved", revision: 1, approvedRevision: 1 },
    strategies: [],
    sessions: [],
    cases: [{ id: "TC-01", title: "Submit", result: "NOT_RUN" }],
    instructions: [],
    uncertain: [],
    reconcileRequired: false,
    lastSeq: 2,
    createdAt: "2026-01-01T00:00:00Z",
    startedAt: "2026-01-01T00:00:00Z",
    replay: {
      scenarioId: "sc_1",
      scenarioRevision: 1,
      sha256: SHA,
      replayOf: "r_src",
      params: { amount: "7" },
      data: { generatorVersion: 1, seed: "seed-1234", clock: "2026-01-01T00:00:00.000Z", namespace: "ab12", values: [{ stepId: "a2", rule: "email", value: "secret.person@ab12.example.test" }] },
      ...replay,
    },
    ...over,
  };
}

describe("replay UI", () => {
  let calls: { url: string; method: string; body?: unknown; headers?: Record<string, string> }[];
  let routes: Record<string, unknown>;
  const go = (path: string) => {
    history.replaceState(null, "", path);
    return render(<App />);
  };
  const posts = (suffix: string) => calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));

  beforeEach(() => {
    calls = [];
    routes = {};
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}), ...(init?.headers ? { headers: init.headers as Record<string, string> } : {}) });
        const body = routes[`${method} ${url}`];
        if (body && typeof body === "object" && "status" in body && "body" in body) {
          const b = body as { status: number; body: unknown };
          return new Response(JSON.stringify(b.body), { status: b.status, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify(body ?? { error: "nope" }), { status: body ? 200 : 404, headers: { "Content-Type": "application/json" } });
      }),
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    history.replaceState(null, "", "/");
  });

  it("preflight view: shows source run, revision, environment, roles, data, checkpoints and risks; starts only after confirmation", async () => {
    routes["GET /api/scenarios/sc_1"] = { scenario: meta() };
    routes["POST /api/scenarios/sc_1/preflight"] = { preflight: preflight() };
    routes["POST /api/scenarios/sc_1/replays"] = { run: { id: "r_2" } };
    routes["GET /api/runs/r_2"] = { run: replayRun(), plan: "", executing: false, attached: false };
    const { container } = go("/scenarios/sc_1");
    const pf = await screen.findByLabelText("Preflight");
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(`Scenario: Approval ${XSS}`)).toBeTruthy();
    // The approved revision is preselected; the preflight asks for it.
    expect(posts("/preflight")[0]!.body).toEqual({ revision: 1 });
    const text = pf.textContent!;
    for (const s of ["r_src", "r1", "http://127.0.0.1:4000", "requester → profile alice", "approver → profile bob", "1 generated value(s) (text)", "APP_PASSWORD", "Approve in the back office", "4 step(s) change data", "cleanup best effort"]) expect(text).toContain(s);
    expect(screen.getByText("ready")).toBeTruthy();

    // Parameters are sent with the start; the button needs the human's confirmation.
    fireEvent.change(screen.getByLabelText(/amount/), { target: { value: "42" } });
    const startBtn = screen.getByRole("button", { name: "Start replay" }) as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/I reviewed the preflight/));
    expect(screen.getByText(/accept 4 step\(s\) that change data/)).toBeTruthy();
    expect(startBtn.disabled).toBe(false);
    fireEvent.click(startBtn);
    await waitFor(() => expect(location.pathname).toBe("/runs/r_2"));
    const start = posts("/replays")[0]!;
    expect(start.body).toEqual({ revision: 1, params: { amount: "42" } });
    expect(start.headers!["Content-Type"]).toBe("application/json");
    expect(await screen.findByText("sc_1 r1")).toBeTruthy();
  });

  it("shows failed checks as actionable blockers, refreshes them with new parameters, and approves a draft", async () => {
    routes["GET /api/scenarios/sc_1"] = { scenario: meta() };
    routes["POST /api/scenarios/sc_1/preflight"] = {
      preflight: preflight({
        ok: false,
        params: [{ name: "amount", required: true, source: "missing" }],
        roles: [{ id: "requester", profileId: "alice", available: false, note: "profile is in use" }],
        environment: { origins: ["https://app.example.com"], production: ["https://app.example.com"] },
        checks: [
          { id: "params", status: "fail", message: "missing required parameter amount" },
          { id: "roles", status: "fail", message: `profile alice is in use ${XSS}` },
          { id: "production", status: "warn", message: "the scenario targets production" },
        ],
      }),
    };
    const { container } = go("/scenarios/sc_1");
    const pf = await screen.findByLabelText("Preflight");
    expect(pf.querySelector("h2")!.textContent).toContain("blocked");
    expect(pf.textContent).toContain("production: https://app.example.com");
    expect(pf.textContent).toContain("unavailable");
    const blockers = [...container.querySelectorAll("li.blocker")].map((li) => li.textContent);
    expect(blockers).toHaveLength(3);
    expect(blockers[0]).toContain("Enter a value for each missing parameter");
    expect(blockers[1]).toContain("close the browser that holds its profile");
    expect(blockers[1]).toContain(XSS);
    expect(container.querySelector("img")).toBeNull();
    // A failed preflight cannot be confirmed or started.
    expect((screen.getByLabelText(/I reviewed the preflight/) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Start replay" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/amount/), { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(posts("/preflight").at(-1)!.body).toEqual({ revision: 1, params: { amount: "9" } }));

    // The draft revision with gaps lists them and cannot be approved; selecting it asks its preflight.
    fireEvent.click(screen.getByRole("button", { name: "r2" }));
    expect(await screen.findByText("Step s4 needs a stable target")).toBeTruthy();
    await waitFor(() => expect(posts("/preflight").at(-1)!.body).toEqual({ revision: 2, params: { amount: "9" } }));
    expect(screen.queryByRole("button", { name: "Approve r2" })).toBeNull();
  });

  it("a refused start shows the server's preflight and error", async () => {
    routes["GET /api/scenarios/sc_1"] = { scenario: meta() };
    routes["POST /api/scenarios/sc_1/preflight"] = { preflight: preflight() };
    routes["POST /api/scenarios/sc_1/replays"] = { status: 409, body: { error: "another run is executing", code: "REPLAY_BUSY", preflight: preflight({ ok: false, checks: [{ id: "busy", status: "fail", message: "run r_9 is executing" }] }) } };
    go("/scenarios/sc_1");
    await screen.findByText("ready");
    fireEvent.click(screen.getByLabelText(/I reviewed the preflight/));
    fireEvent.click(screen.getByRole("button", { name: "Start replay" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Start replay: another run is executing");
    expect(await screen.findByText(/Wait for the executing run to finish/)).toBeTruthy();
    expect(location.pathname).toBe("/scenarios/sc_1");
  });

  it("run list: replay label, scenario revision and source link; scenarios of the suite", async () => {
    routes["GET /api/suites/s_1?limit=50"] = {
      suite: { id: "s_1", name: "Checkout" },
      total: 2,
      runs: [
        { id: "r_2", suiteId: "s_1", name: "Replay of Approval", lifecycle: "completed", control: "RUNNING", plan: "approved", startedAt: "2026-01-01T00:00:00Z", counts: { PASS: 1 }, executing: false, attached: false, resumable: false, replay: { scenarioId: "sc_1", revision: 1, replayOf: "r_src" } },
        { id: "r_src", suiteId: "s_1", name: "Recorded", lifecycle: "completed", control: "RUNNING", plan: "approved", startedAt: "2026-01-01T00:00:00Z", counts: { PASS: 1 }, executing: false, attached: false, resumable: false },
      ],
    };
    routes["GET /api/scenarios?suiteId=s_1"] = { scenarios: [meta()] };
    const { container } = go("/suites/s_1");
    expect(await screen.findByText("sc_1 r1")).toBeTruthy();
    expect(screen.getAllByText("replay")).toHaveLength(1);
    expect(screen.getByText("sc_1 r1").getAttribute("href")).toBe("/scenarios/sc_1");
    expect([...container.querySelectorAll('a[href="/runs/r_src"]')].length).toBe(3);
    expect((await screen.findByText(`Approval ${XSS}`)).getAttribute("href")).toBe("/scenarios/sc_1");
    expect(screen.getByText("approved r1", { exact: false })).toBeTruthy();
  });

  it("checkpoint panel: shows the original instruction and confirms with a note and the provided values", async () => {
    const cp = { caseId: "TC-01", stepId: "cp", role: "approver", instruction: `Approve it in the back office ${XSS}`, expectedState: "Request approved", provides: ["ticket"], since: "2026-01-01T00:00:00Z", until: "2026-01-01T01:00:00Z" };
    routes["GET /api/runs/r_2"] = { run: replayRun({}, { checkpoint: cp }), plan: "", executing: false, attached: false };
    routes["POST /api/runs/r_2/checkpoint"] = { confirmed: "cp" };
    const { container } = go("/runs/r_2");
    const panel = await screen.findByLabelText("Checkpoint");
    expect(panel.textContent).toContain(`Approve it in the back office ${XSS}`);
    expect(panel.textContent).toContain("Expected afterwards: Request approved");
    expect(panel.textContent).toContain("role approver");
    expect(container.querySelector("img")).toBeNull();
    const confirm = screen.getByRole("button", { name: "Confirm checkpoint" }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("What did you do?"), { target: { value: "Approved it" } });
    expect(confirm.disabled).toBe(true); // the provided value is still missing
    fireEvent.change(screen.getByLabelText(/ticket/), { target: { value: " T-1 " } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(posts("/checkpoint")).toHaveLength(1));
    expect(posts("/checkpoint")[0]!.body).toEqual({ stepId: "cp", note: "Approved it", variables: { ticket: "T-1" } });
    expect(posts("/checkpoint")[0]!.headers!["Content-Type"]).toBe("application/json");
    // The replay's source and scenario are linked from the run.
    expect(screen.getByText("sc_1 r1").getAttribute("href")).toBe("/scenarios/sc_1");
  });

  it("generated data is shown redacted; an interrupted replay offers reconciliation, then resume", async () => {
    const interrupted = { caseId: "TC-01", stepId: "a4", at: "2026-01-01T00:00:00Z", uncertain: true };
    const uncertain = [{ operationId: "replay:TC-01:a4", tool: "replay click", reason: "in flight", at: "2026-01-01T00:00:00Z" }];
    routes["GET /api/runs/r_2"] = { run: replayRun({ lifecycle: "interrupted", reconcileRequired: true, uncertain }, { interrupted }), plan: "", executing: false, attached: false };
    routes["POST /api/runs/r_2/reconcile"] = { run: {} };
    const { container, unmount } = go("/runs/r_2");
    const blockers = await screen.findByLabelText("Replay blockers");
    expect(blockers.textContent).toContain("its outcome is unknown and it is never retried");
    expect(container.textContent).not.toContain("secret.person@ab12.example.test");
    expect(screen.getByLabelText("Test data").textContent).toContain(`a2 email: ${redactValue("secret.person@ab12.example.test")}`);
    expect(screen.getByLabelText("Test data").textContent).toContain("seed seed-1234");
    expect(screen.queryByRole("button", { name: "Resume replay" })).toBeNull();
    const rec = screen.getByRole("button", { name: "Record reconciliation" }) as HTMLButtonElement;
    expect(rec.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/describe its actual state/), { target: { value: "Nothing was submitted" } });
    fireEvent.click(rec);
    await waitFor(() => expect(posts("/reconcile")[0]?.body).toEqual({ summary: "Nothing was submitted" }));
    unmount();

    routes["GET /api/runs/r_2"] = { run: replayRun({ lifecycle: "interrupted" }, { interrupted }), plan: "", executing: false, attached: false };
    routes["POST /api/runs/r_2/replay/resume"] = { run: {} };
    go("/runs/r_2");
    fireEvent.click(await screen.findByRole("button", { name: "Resume replay" }));
    await waitFor(() => expect(posts("/replay/resume")).toHaveLength(1));
    expect(redactValue("abc")).toBe("••••");
    expect(redactValue("REQ-12345")).toBe("RE•••••••");
  });

  it("comparison panel: verdicts per case with reasons, skipped checks and changed steps; no fix claimed where cases differ", async () => {
    routes["GET /api/runs/r_2"] = { run: replayRun({ lifecycle: "completed", control: "STOPPED" }), plan: "", executing: false, attached: false };
    const summary = { fixed: 1, new_failure: 0, unchanged_pass: 0, unchanged_fail: 0, inconclusive: 0, not_comparable: 1, only_in_source: 0, only_in_replay: 0, skippedChecks: 1, interventions: { source: 1, replay: 0 } };
    const comparison = {
      sourceRun: "r_src",
      replayRun: "r_2",
      scenarioId: "sc_1",
      baseline: { kind: "recording", run: "r_src" },
      revision: { replay: 2, changed: true, changedCases: ["TC-02"] },
      summary,
      cases: [
        {
          caseId: "TC-01",
          title: "Submit",
          source: "FAIL",
          replay: "PASS",
          equivalent: true,
          verdict: "fixed",
          reasons: [],
          skippedChecks: [],
          steps: [{ index: 1, op: "assert", label: "assert …", replayStepId: "a1", source: "fail", replay: "pass", change: "fixed" }],
          interventions: { source: [{ seq: 4, summary: `Closed a banner ${XSS}` }], replay: [] },
        },
        { caseId: "TC-02", title: "Approve", source: "PASS", replay: "PASS", equivalent: false, verdict: "not_comparable", reasons: ["1 check(s) of the source run are not in the replayed revision"], skippedChecks: ['assert {"expected":"pending"}'], steps: [], interventions: { source: [], replay: [] } },
      ],
      notes: ["A fix or a new failure is claimed only for cases whose checks and preconditions are equivalent in both runs."],
    };
    routes["GET /api/runs/r_2/compare"] = { comparison };
    routes["GET /api/runs/r_2/compare?with=r_9"] = { status: 409, body: { error: "run r_9 did not replay scenario sc_1", code: "NOT_COMPARABLE" } };
    go("/runs/r_2");
    fireEvent.click(await screen.findByRole("button", { name: "Compare with source" }));
    const panel = await screen.findByLabelText("Comparison");
    await waitFor(() => expect(panel.querySelector('[data-case="TC-01"]')).not.toBeNull());
    const row = (id: string) => panel.querySelector(`[data-case="${id}"]`)!.textContent!;
    expect(row("TC-01")).toContain("fixed");
    expect(row("TC-01")).toContain("step a1: fail → pass (fixed)");
    expect(row("TC-01")).toContain("source: Closed a banner");
    expect(row("TC-02")).toContain("not comparable");
    expect(row("TC-02")).toContain("not in the replayed revision");
    expect(row("TC-02")).toContain('Skipped checks:assert {"expected":"pending"}');
    expect(panel.textContent).toContain("revision changed: TC-02");
    expect(panel.textContent).toContain("1 fixed · 0 new failure(s)");
    expect(panel.textContent).toContain("claimed only for cases whose checks and preconditions are equivalent");
    expect(panel.querySelector("img")).toBeNull();

    fireEvent.change(screen.getByLabelText(/Run to compare with/), { target: { value: "r_9" } });
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect((await screen.findByText(/did not replay scenario sc_1/)).getAttribute("role")).toBe("alert");
    expect(panel.querySelector("table")).toBeNull();
  });

  it("'Replay…' on a finished run opens its scenario, drafting one when the run has none", async () => {
    const done = replayRun({ id: "r_src", mode: "interactive", lifecycle: "completed", replay: undefined });
    routes["GET /api/runs/r_src"] = { run: done, plan: "", executing: false, attached: false };
    routes["GET /api/scenarios?suiteId=s_1"] = { scenarios: [] };
    routes["POST /api/runs/r_src/scenario"] = { scenario: meta({ id: "sc_new" }), revision: {}, document: {} };
    routes["GET /api/scenarios/sc_new"] = { scenario: meta({ id: "sc_new" }) };
    routes["POST /api/scenarios/sc_new/preflight"] = { preflight: preflight({ scenarioId: "sc_new" }) };
    go("/runs/r_src");
    fireEvent.click(await screen.findByRole("button", { name: "Replay…" }));
    await waitFor(() => expect(location.pathname).toBe("/scenarios/sc_new"));
    expect(posts("/runs/r_src/scenario")).toHaveLength(1);
    cleanup();

    // With a scenario recorded from the run, no new draft is made.
    routes["GET /api/scenarios?suiteId=s_1"] = { scenarios: [meta({ id: "sc_old" })] };
    routes["GET /api/scenarios/sc_old"] = { scenario: meta({ id: "sc_old" }) };
    go("/runs/r_src");
    fireEvent.click(await screen.findByRole("button", { name: "Replay…" }));
    await waitFor(() => expect(location.pathname).toBe("/scenarios/sc_old"));
    expect(posts("/runs/r_src/scenario")).toHaveLength(1);
  });

  it("the report page: built from the saved events, with evidence links, save, download and preview states", async () => {
    const done = replayRun({ id: "r_done", lifecycle: "completed" });
    routes["GET /api/runs/r_done"] = { run: done, plan: "", executing: false, attached: false };
    const md = "# Test report\n\n| Case | Evidence |\n|---|---|\n| TC-01 | [a.png](<screenshots/a.png>) |\n";
    routes["GET /api/runs/r_done/report"] = { markdown: md, throughSeq: 12, counts: { PASS: 1 }, files: [] };
    routes["POST /api/runs/r_done/report"] = { path: "report.md", jsonPath: "report.json", throughSeq: 12 };
    go("/runs/r_done");
    fireEvent.click(await screen.findByRole("link", { name: "Report" }));
    await waitFor(() => expect(location.pathname).toBe("/runs/r_done/report"));
    const article = await screen.findByLabelText("Report");
    expect(article.querySelector("h3, h2, h1")!.textContent).toBe("Test report");
    expect(within(article).getByText("a.png").getAttribute("href")).toBe("/api/runs/r_done/files/screenshots/a.png");
    expect(screen.getByRole("status").textContent).toMatch(/No report files are saved/);
    expect(screen.queryByText(/Download/)).toBeNull();
    // Saving writes the files and reloads: download links and the saved state appear.
    routes["GET /api/runs/r_done/report"] = { markdown: md, throughSeq: 13, counts: { PASS: 1 }, files: ["report.md", "report.json"], saved: { at: "2026-01-01T00:00:00Z", throughSeq: 12, stale: true } };
    fireEvent.click(screen.getByRole("button", { name: "Save report files" }));
    await waitFor(() => expect(posts("/runs/r_done/report")).toHaveLength(1));
    expect((await screen.findByText("Download report.md")).getAttribute("href")).toBe("/api/runs/r_done/files/report.md");
    expect(screen.getByRole("status").textContent).toMatch(/events #1–#12\. Newer events exist/);
    expect(screen.getByRole("button", { name: "Save report files again" })).toBeTruthy();
    cleanup();
    // An active run: a preview, and nothing to save.
    routes["GET /api/runs/r_done"] = { run: { ...done, lifecycle: "active" }, plan: "", executing: true, attached: false };
    routes["GET /api/runs/r_done/report"] = { markdown: md, throughSeq: 5, counts: {}, files: [] };
    go("/runs/r_done");
    expect(await screen.findByRole("link", { name: "Report preview" })).toBeTruthy();
    cleanup();
    go("/runs/r_done/report");
    expect((await screen.findByRole("status")).textContent).toMatch(/Preview: the run is active/);
    expect(screen.queryByRole("button", { name: /Save report files/ })).toBeNull();
  });

  it("proposed repairs: before and after targets, rationale, probe and a warning when a check changes; approve, and reject with a note", async () => {
    const done = replayRun({ id: "r_done", lifecycle: "completed" });
    routes["GET /api/runs/r_done"] = { run: done, plan: "", executing: false, attached: false };
    const repair = (id: number, over: Record<string, unknown> = {}) => ({
      id,
      state: "proposed",
      scenarioId: "sc_1",
      baseRevision: 1,
      caseId: "TC-01",
      stepId: `s${id}`,
      op: "click",
      failure: { code: "TARGET_MISSING", message: `no element matches button "Send"`, seq: 7 },
      before: { role: "button", name: "Send" },
      after: { role: "button", name: "Submit", within: { role: "form", name: "Order", hasText: { var: "orderId" } } },
      rationale: `the button is labelled Submit ${XSS}`,
      proposedBy: "Claude Code",
      proposedAt: "2026-01-01T00:00:00Z",
      changesCheck: false,
      probe: { ok: true, matches: 1 },
      ...over,
    });
    routes["GET /api/runs/r_done/repairs"] = { repairs: [repair(4), repair(9, { op: "assert", changesCheck: true, probe: { ok: false, matches: 2, note: "2 elements match" } }), repair(12, { state: "approved", decidedBy: "lead", decidedAt: "2026-01-01T01:00:00Z", revision: 3 })] };
    routes["POST /api/runs/r_done/repairs/4/approve"] = { repair: repair(4, { state: "approved" }), revision: 2 };
    routes["POST /api/runs/r_done/repairs/9/reject"] = { repair: repair(9, { state: "rejected" }) };
    const { container } = go("/runs/r_done");
    const panel = await screen.findByLabelText("Repairs");
    expect(container.querySelector("img")).toBeNull();
    const first = screen.getByLabelText("Repair of step s4").textContent!;
    for (const s of ['button "Send"', 'button "Submit" in form "Order" with {orderId}', `the button is labelled Submit ${XSS}`, "matched exactly one element", "TARGET_MISSING"]) expect(first).toContain(s);
    const second = screen.getByLabelText("Repair of step s9").textContent!;
    expect(second).toContain("changes what is checked");
    expect(second).toContain("did not match exactly one element (2): 2 elements match");
    expect(screen.getByLabelText("Repair of step s12").textContent).toContain("saved as r3");
    expect(panel.querySelectorAll("button").length).toBe(4);

    fireEvent.click(screen.getAllByRole("button", { name: "Approve repair" })[0]!);
    await waitFor(() => expect(posts("/runs/r_done/repairs/4/approve")).toHaveLength(1));
    // Rejecting needs a note.
    const reject = screen.getAllByRole("button", { name: "Reject" })[1] as HTMLButtonElement;
    expect(reject.disabled).toBe(true);
    fireEvent.change(screen.getAllByLabelText("Note")[1]!, { target: { value: "wrong button" } });
    expect(reject.disabled).toBe(false);
    fireEvent.click(reject);
    await waitFor(() => expect(posts("/runs/r_done/repairs/9/reject")).toHaveLength(1));
    expect(posts("/runs/r_done/repairs/9/reject")[0]!.body).toEqual({ note: "wrong button" });
  });
});
