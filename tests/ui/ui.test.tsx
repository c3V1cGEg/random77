import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/ui/App.js";
import { Markdown, safeHref } from "../../src/ui/components/Markdown.js";
import { SuitePage } from "../../src/ui/pages/SuitePage.js";
import { RunPage } from "../../src/ui/pages/RunPage.js";
import type { RunEvent } from "../../src/shared/events.js";

class FakeEventSource {
  static last: FakeEventSource | undefined;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((m: MessageEvent<string>) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.last = this;
    setTimeout(() => this.onopen?.(), 0);
  }
  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent<string>);
  }
  close() {
    this.closed = true;
  }
}

const XSS = `<img src=x onerror="window.__pwned=1">`;

function runRecord(over: Record<string, unknown> = {}) {
  return {
    id: "r_1",
    suiteId: "s_1",
    suiteName: "Checkout",
    name: `Run ${XSS}`,
    dir: "x",
    mode: "interactive",
    lifecycle: "active",
    control: "RUNNING",
    stepMode: false,
    plan: { state: "awaiting_approval", revision: 2 },
    strategies: [],
    sessions: [{ sessionId: "s1", profileId: "default" }],
    cases: [{ id: "TC-01", title: `Title ${XSS}`, result: "FAIL" }],
    instructions: [],
    uncertain: [],
    reconcileRequired: false,
    lastSeq: 2,
    createdAt: "2026-01-01T00:00:00Z",
    startedAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

const ev = (seq: number, over: Partial<RunEvent> = {}): RunEvent => ({ seq, ts: "2026-01-01T00:00:00Z", runId: "r_1", type: "action", actor: "agent", summary: `event ${seq}`, ...over });

describe("UI", () => {
  let calls: { url: string; init?: RequestInit }[];
  let routes: Record<string, unknown>;
  beforeEach(() => {
    calls = [];
    routes = {};
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, ...(init ? { init } : {}) });
        const body = routes[`${init?.method ?? "GET"} ${url}`];
        return new Response(JSON.stringify(body ?? { error: "nope" }), { status: body ? 200 : 404, headers: { "Content-Type": "application/json" } });
      }),
    );
    vi.stubGlobal("confirm", () => true);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    history.replaceState(null, "", "/");
  });

  it("renders Markdown without active HTML or unsafe links", () => {
    const { container } = render(<Markdown source={`# Plan\n\n<script>window.__pwned=1</script>\n\n${XSS}\n\n- [x] done **bold**\n- [click](javascript:alert(1))\n- [ok](https://example.test/a)\n\n| a | b |\n|---|---|\n| <b>1</b> | 2 |\n\n\`\`\`\n<script>x</script>\n\`\`\``} />);
    expect(container.querySelector("script, img, b")).toBeNull();
    expect(container.textContent).toContain("<script>window.__pwned=1</script>");
    expect(container.textContent).toContain(XSS);
    const links = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toEqual(["https://example.test/a"]);
    expect(container.querySelector("a")!.getAttribute("rel")).toContain("noreferrer");
    expect(container.querySelector("h3")!.textContent).toBe("Plan");
    expect(container.querySelector("table td")!.textContent).toBe("<b>1</b>");
    expect(safeHref("vbscript:x")).toBeUndefined();
    expect(safeHref("//evil.test")).toBeUndefined();
    expect(safeHref("screenshots/a.png")).toBe("screenshots/a.png");
  });

  it("Markdown tables: a short one-word cell such as a case ID does not wrap; longer text does", () => {
    const { container } = render(<Markdown source={"| Case | What |\n|---|---|\n| TC-01 | Quantity 5 accepted |\n| `TC-02` | https://example.com/a/very/long/path/that/must/wrap |"} />);
    const cells = [...container.querySelectorAll("td")].map((td) => td.className);
    expect(cells).toEqual(["nowrap", "", "nowrap", ""]);
  });

  it("renders the escapes of a report: escaped pipes and HTML, line breaks and resolved evidence links", () => {
    const md = "| Case | Title | Evidence |\n|---|---|---|\n| TC-01 | A &lt;b&gt;bold&lt;/b&gt; \\| case<br>rules: BR-1 | [a.png](<screenshots/a b.png>) |\n\nSee [site](https://example.test/x) and [plan](<plan.r1.md>).";
    const { container } = render(<Markdown source={md} resolve={(h) => `/api/runs/r_1/files/${h}`} />);
    const cells = [...container.querySelectorAll("td")];
    expect(cells).toHaveLength(3);
    expect(cells[1]!.textContent).toBe("A <b>bold</b> | caserules: BR-1");
    expect(cells[1]!.querySelector("br")).not.toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/api/runs/r_1/files/screenshots/a b.png", "https://example.test/x", "/api/runs/r_1/files/plan.r1.md"]);
  });

  it("lists suites and navigates to the suite run history", async () => {
    routes["GET /api/suites"] = { suites: [{ id: "s_1", name: `Checkout ${XSS}`, latestStatus: "completed", lastRunAt: "2026-01-01T00:00:00Z", runCount: 2, latestRunId: "r_1", latestCounts: { PASS: 3, FAIL: 1 } }] };
    routes["GET /api/suites/s_1?limit=50"] = {
      suite: { id: "s_1", name: "Checkout" },
      total: 1,
      runs: [{ id: "r_1", suiteId: "s_1", name: "First", lifecycle: "completed", control: "RUNNING", plan: "approved", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:02.900Z", counts: { PASS: 3, FAIL: 1, BLOCKED: 0, SKIPPED: 0, NOT_RUN: 0 }, executing: false, attached: false, resumable: false }],
    };
    const { container } = render(<App />);
    await screen.findByText(`Checkout ${XSS}`);
    expect(container.querySelector("img")).toBeNull();
    // The latest run: its status links to it, and its results are coloured counts.
    expect(screen.getByText("completed").closest("a")!.getAttribute("href")).toBe("/runs/r_1");
    expect([...container.querySelectorAll(".counts .badge")].map((b) => [b.textContent, b.className])).toEqual([
      ["3 pass", "badge ok"],
      ["1 fail", "badge bad"],
    ]);
    cleanup();
    history.replaceState(null, "", "/");
    render(<App />);
    fireEvent.click(await screen.findByText(`Checkout ${XSS}`));
    expect(location.pathname).toBe("/suites/s_1");
    expect(await screen.findByText("3 pass")).toBeTruthy();
    expect(screen.getByText("1 fail").className).toBe("badge bad");
    expect(screen.getByText("First").getAttribute("href")).toBe("/runs/r_1");
    expect(screen.getByText("2.9 s")).toBeTruthy();
    expect(screen.queryByText("Show more")).toBeNull();
  });

  it("suite run history: shows more runs on request", async () => {
    const run = (i: number) => ({ id: `r_${i}`, suiteId: "s_1", name: `Run ${i}`, lifecycle: "completed", control: "RUNNING", plan: "approved", startedAt: "2026-01-01T00:00:00Z", counts: { PASS: 1 }, executing: false, attached: false, resumable: false });
    routes["GET /api/suites/s_1?limit=50"] = { suite: { id: "s_1", name: "Checkout" }, total: 51, runs: Array.from({ length: 50 }, (_, i) => run(i)) };
    routes["GET /api/suites/s_1?limit=100"] = { suite: { id: "s_1", name: "Checkout" }, total: 51, runs: Array.from({ length: 51 }, (_, i) => run(i)) };
    render(<SuitePage suiteId="s_1" />);
    expect(await screen.findByText("50 of 51 runs.")).toBeTruthy();
    fireEvent.click(screen.getByText("Show more"));
    expect(await screen.findByText("Run 50")).toBeTruthy();
    expect(screen.queryByText("Show more")).toBeNull();
  });

  it("run detail: escapes untrusted text, streams the timeline without duplicates, approves the plan with the CSRF header", async () => {
    routes["GET /api/runs/r_1"] = { run: runRecord(), plan: `## Scope\n\n${XSS}`, executing: false, attached: true };
    routes["POST /api/runs/r_1/plan"] = { run: {} };
    routes["POST /api/runs/r_1/control"] = { run: {} };
    routes["POST /api/runs/r_1/notes"] = { event: ev(9) };
    const { container } = render(<RunPage runId="r_1" />);
    await screen.findByText("Approve plan revision 2");
    const es = FakeEventSource.last!;
    expect(es.url).toBe("/api/runs/r_1/stream");
    act(() => {
      es.emit({ kind: "event", event: ev(1, { summary: `click ${XSS}` }) });
      es.emit({ kind: "event", event: ev(2, { type: "screenshot", evidence: ["screenshots/a b.png"] }) });
      es.emit({ kind: "event", event: ev(1, { summary: "duplicate" }) });
      es.emit({ kind: "run", run: { id: "r_1", control: "RUNNING", lifecycle: "active", plan: "awaiting_approval", counts: {}, executing: true, attached: true } });
    });
    await waitFor(() => expect(container.querySelectorAll("li.ev")).toHaveLength(2));
    expect(screen.queryByText("duplicate")).toBeNull();
    expect(screen.getByText(`click ${XSS}`)).toBeTruthy();
    expect(screen.getByText("executing browser operation…")).toBeTruthy();
    // Only the evidence image (run-scoped URL) exists; untrusted text produced no elements.
    const imgs = [...container.querySelectorAll("img")];
    expect(imgs.map((i) => i.getAttribute("src"))).toEqual(["/api/runs/r_1/files/screenshots/a%20b.png"]);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    // A click on the thumbnail opens a preview in the page, with a link to the full image; Escape closes it.
    fireEvent.click(imgs[0]!);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector("img")!.getAttribute("src")).toBe("/api/runs/r_1/files/screenshots/a%20b.png");
    expect(screen.getByText("Open full image in new tab").getAttribute("target")).toBe("_blank");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByText("Approve plan revision 2"));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/runs/r_1/plan")).toBe(true));
    const post = calls.find((c) => c.url === "/api/runs/r_1/plan")!;
    expect(JSON.parse(String(post.init!.body))).toEqual({ decision: "approve", revision: 2 });
    expect((post.init!.headers as Record<string, string>)["Content-Type"]).toBe("application/json");

    fireEvent.click(screen.getByText("Pause"));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/runs/r_1/control" && JSON.parse(String(c.init!.body)).action === "pause")).toBe(true));

    // Notes attach to a selected event.
    fireEvent.click(screen.getByText("#2"));
    fireEvent.change(screen.getByLabelText("Note"), { target: { value: "Looks off" } });
    fireEvent.click(screen.getByText("Add Note"));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/runs/r_1/notes")).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.url === "/api/runs/r_1/notes")!.init!.body))).toEqual({ text: "Looks off", refSeq: 2 });
  });

  it("API events: a request line with method, path, status class, time and auth, and the evidence in a JSON view", async () => {
    routes["GET /api/runs/r_1"] = { run: runRecord(), plan: "", executing: false, attached: true };
    const evidence = {
      request: { method: "POST", url: "http://api.test/orders?api_key=••••", headers: { authorization: "Bearer ••••", "content-type": "application/json" }, body: { item: "pen", access_token: "[REDACTED]" }, bytes: 30 },
      response: { status: 201, statusText: "Created", headers: { location: "/orders/1" }, body: { id: "1", note: `<img src=x onerror="window.__pwned=1">` }, bytes: 20, url: "http://api.test/orders" },
      redirects: [{ status: 307, url: "http://api.test/orders" }],
      timing: { start: "2026-01-01T00:00:00Z", ms: 84 },
    };
    routes["GET /api/runs/r_1/files/api/0003-createOrder.json"] = evidence;
    const { container } = render(<RunPage runId="r_1" />);
    await waitFor(() => expect(FakeEventSource.last).toBeTruthy());
    const http = (status: number, extra: Record<string, unknown> = {}) => ({ http: { method: "POST", pathTemplate: "/orders", status, ms: 84, auth: "approver", schema: "valid", ...extra } });
    act(() => {
      FakeEventSource.last!.emit({ kind: "event", event: ev(3, { tool: "api_request", summary: "POST /orders → 201 · 84 ms · 2/3 checks (failed: item equals)", data: http(201), evidence: ["api/0003-createOrder.json"] }) });
      FakeEventSource.last!.emit({ kind: "event", event: ev(4, { tool: "api_request", summary: "POST /orders → 500 · 9 ms", data: http(500, { auth: undefined, schema: "invalid" }) }) });
    });
    await waitFor(() => expect(container.querySelectorAll(".http-line")).toHaveLength(2));
    const [ok, bad] = [...container.querySelectorAll(".http-line")];
    expect(ok!.textContent).toBe("POST /orders → 201 · 84 ms · approver2/3 checks (failed: item equals)");
    expect(ok!.querySelector(".http-status")!.className).toContain("ok");
    expect(bad!.querySelector(".http-status")!.className).toContain("bad");
    expect(bad!.textContent).toContain("schema");
    expect(bad!.textContent).not.toContain("approver");

    fireEvent.click(screen.getByText("request and response"));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.querySelectorAll("pre.api-body")).toHaveLength(2));
    expect(dialog.textContent).toContain("POST http://api.test/orders?api_key=••••");
    expect(dialog.textContent).toContain("Bearer ••••");
    expect(dialog.textContent).toContain("201 Created · 84 ms");
    expect(dialog.textContent).toContain("307 → http://api.test/orders");
    expect(dialog.querySelector("img")).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("run header: coloured result counts with the outcome, the duration, no live badge once finished, and spaced evidence links", async () => {
    const cases = [{ id: "TC-01", title: "a", result: "PASS" }, { id: "TC-02", title: "b", result: "PASS" }, { id: "TC-03", title: "c", result: "FAIL" }];
    routes["GET /api/runs/r_1"] = { run: runRecord({ lifecycle: "completed", cases, outcome: "1 defect", endedAt: "2026-01-01T00:04:05Z" }), plan: "", executing: false, attached: false };
    const { container } = render(<RunPage runId="r_1" />);
    const counts = await screen.findByLabelText("Case results");
    expect([...counts.querySelectorAll(".badge")].map((b) => [b.textContent, b.className])).toEqual([
      ["2 pass", "badge ok"],
      ["1 fail", "badge bad"],
    ]);
    expect(counts.textContent).toContain("1 defect");
    expect(screen.getByText(/took 4 min 05 s/)).toBeTruthy();
    act(() => FakeEventSource.last!.onopen?.());
    expect(screen.queryByText("live")).toBeNull();
    expect(screen.queryByText("reconnecting…")).toBeNull();
    act(() => FakeEventSource.last!.emit({ kind: "event", event: ev(3, { type: "report.generated", evidence: ["report.md", "report.json"] }) }));
    await waitFor(() => expect(container.querySelectorAll(".evidence-list a")).toHaveLength(2));
  });

  it("shows a page-not-found page with a link home for an unknown address", async () => {
    history.replaceState(null, "", "/nope");
    render(<App />);
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeTruthy();
    expect(screen.getByText("/nope")).toBeTruthy();
    fireEvent.click(screen.getByText("Go to the test suites"));
    expect(await screen.findByRole("heading", { name: "Test Suites" })).toBeTruthy();
  });

  it("interrupted run: no RUNNING badge, and a notice that says how to continue", async () => {
    routes["GET /api/runs/r_1"] = { run: runRecord({ lifecycle: "interrupted" }), plan: "", executing: false, attached: false };
    render(<RunPage runId="r_1" />);
    expect(await screen.findByText(/agent session ended before the run finished/)).toBeTruthy();
    expect(screen.queryByText("RUNNING")).toBeNull();
    expect(screen.getByText("interrupted")).toBeTruthy();
    cleanup();
    routes["GET /api/runs/r_1"] = { run: runRecord({ lifecycle: "interrupted", control: "PAUSED" }), plan: "", executing: false, attached: false };
    render(<RunPage runId="r_1" />);
    expect(await screen.findByText("PAUSED")).toBeTruthy();
    cleanup();
    routes["GET /api/runs/r_1"] = { run: runRecord(), plan: "", executing: false, attached: true };
    render(<RunPage runId="r_1" />);
    expect(await screen.findByText("RUNNING")).toBeTruthy();
    expect(screen.queryByText(/agent session ended/)).toBeNull();
  });

  it("deletes a run after confirmation and goes back to its suite; the button is off while an agent holds the run", async () => {
    routes["GET /api/runs/r_1"] = { run: runRecord({ lifecycle: "completed" }), plan: "", executing: false, attached: false };
    routes["DELETE /api/runs/r_1"] = { deleted: ["r_1"] };
    routes["GET /api/suites"] = { suites: [{ id: "s_1", name: "Checkout", latestStatus: "completed", lastRunAt: "", runCount: 1 }] };
    const asked: string[] = [];
    vi.stubGlobal("confirm", (m: string) => (asked.push(m), true));
    render(<RunPage runId="r_1" />);
    fireEvent.click(await screen.findByText("Delete run"));
    await waitFor(() => expect(location.pathname).toBe("/suites/s_1"));
    expect(asked[0]).toContain("cannot undo");
    const del = calls.find((c) => c.init?.method === "DELETE")!;
    expect(del.url).toBe("/api/runs/r_1");
    expect((del.init!.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    cleanup();
    routes["GET /api/runs/r_1"] = { run: runRecord(), plan: "", executing: false, attached: true };
    render(<RunPage runId="r_1" />);
    expect(((await screen.findByText("Delete run")) as HTMLButtonElement).disabled).toBe(true);
  });

  it("deletes a whole suite after confirmation, and shows a refusal", async () => {
    routes["GET /api/suites/s_1?limit=50"] = { suite: { id: "s_1", name: "Checkout" }, total: 0, runs: [] };
    history.replaceState(null, "", "/suites/s_1");
    render(<SuitePage suiteId="s_1" />);
    vi.stubGlobal("confirm", () => false);
    fireEvent.click(await screen.findByText("Delete suite"));
    expect(calls.some((c) => c.init?.method === "DELETE")).toBe(false);
    vi.stubGlobal("confirm", () => true);
    fireEvent.click(screen.getByText("Delete suite"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    routes["DELETE /api/suites/s_1"] = { deleted: [] };
    fireEvent.click(screen.getByText("Delete suite"));
    await waitFor(() => expect(location.pathname).toBe("/"));
  });

  it("follow scrolls the event list to its real end, also after a thumbnail loads; scrolling up stops it", async () => {
    routes["GET /api/runs/r_1"] = { run: runRecord(), plan: "", executing: false, attached: true };
    const { container } = render(<RunPage runId="r_1" />);
    await screen.findByLabelText("Show events");
    const ol = container.querySelector("ol.events") as HTMLOListElement;
    let height = 500;
    let top = 0;
    Object.defineProperty(ol, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(ol, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(ol, "scrollTop", { configurable: true, get: () => top, set: (v: number) => (top = Math.min(v, height - 200)) });
    act(() => FakeEventSource.last!.emit({ kind: "event", event: ev(3, { type: "screenshot", evidence: ["screenshots/a.png"] }) }));
    await waitFor(() => expect(top).toBe(300));
    // The thumbnail loads later and makes the list taller.
    height = 900;
    fireEvent.load(container.querySelector("ol.events img")!);
    expect(top).toBe(700);
    // The human scrolls up: follow stops, and a new event does not move the list.
    top = 100;
    fireEvent.scroll(ol);
    const box = screen.getByLabelText("follow") as HTMLInputElement;
    await waitFor(() => expect(box.checked).toBe(false));
    height = 1000;
    act(() => FakeEventSource.last!.emit({ kind: "event", event: ev(4) }));
    expect(top).toBe(100);
    // Back at the end: follow again.
    top = 800;
    fireEvent.scroll(ol);
    await waitFor(() => expect(box.checked).toBe(true));
  });

  it("run header: the title, badges and actions share one row; the results and the extraction choice the next", async () => {
    routes["GET /api/runs/r_1"] = { run: runRecord({ lifecycle: "completed", cases: [{ id: "TC-01", title: "a", result: "PASS" }] }), plan: "", executing: false, attached: false };
    const { container } = render(<RunPage runId="r_1" />);
    await screen.findByLabelText("Case results");
    const rows = [...container.querySelectorAll(".run-head > .run-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector("h1")).toBeTruthy();
    expect(rows[0]!.querySelector(".actions")!.textContent).toContain("Delete run");
    expect(rows[1]!.querySelector(".run-counts")).toBeTruthy();
    expect(rows[1]!.textContent).toContain("Include in knowledge extraction");
  });

  it("timeline: the events of a case fold under one header, one by one or all at once", async () => {
    const cases = [{ id: "TC-01", title: "Sign in", result: "PASS" }, { id: "TC-02", title: "Order", result: "FAIL" }];
    routes["GET /api/runs/r_1"] = { run: runRecord({ cases }), plan: "", executing: false, attached: false };
    const { container } = render(<RunPage runId="r_1" />);
    await screen.findByText("Timeline");
    act(() => {
      FakeEventSource.last!.emit({ kind: "event", event: ev(1, { type: "run.started" }) });
      FakeEventSource.last!.emit({ kind: "event", event: ev(2, { type: "case.started", caseId: "TC-01" }) });
      FakeEventSource.last!.emit({ kind: "event", event: ev(3, { type: "control", actor: "human", status: "PAUSED" }) });
      FakeEventSource.last!.emit({ kind: "event", event: ev(4, { type: "case.started", caseId: "TC-02" }) });
      FakeEventSource.last!.emit({ kind: "event", event: ev(5, { type: "defect", caseId: "TC-02" }) });
    });
    await screen.findByText("event 5");
    const heads = () => [...container.querySelectorAll<HTMLButtonElement>(".case-head")];
    expect(heads().map((h) => h.textContent)).toEqual([expect.stringContaining("TC-01 Sign in"), expect.stringContaining("1 problem")]);
    expect(heads()[1]!.textContent).toContain("2 events");
    // A human pause is not a problem.
    expect(heads()[0]!.textContent).not.toContain("problem");
    // The pause (#3) has no case but stays in the open case group.
    fireEvent.click(heads()[0]!);
    expect(heads()[0]!.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("event 3")).toBeNull();
    expect(screen.getByText("event 5")).toBeTruthy();
    expect(screen.getByText("event 1")).toBeTruthy();
    fireEvent.click(screen.getByText("Collapse all"));
    expect(screen.queryByText("event 5")).toBeNull();
    expect(screen.getByText("event 1")).toBeTruthy();
    expect((screen.getByText("Collapse all") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("Expand all"));
    expect(screen.getByText("event 3")).toBeTruthy();
    expect(screen.getByText("event 5")).toBeTruthy();
  });

  it("timeline filter: problems only, or the events of one case chosen in the list or from the cases table", async () => {
    const cases = [{ id: "TC-01", title: "a", result: "PASS" }, { id: "TC-02", title: "b", result: "FAIL" }];
    routes["GET /api/runs/r_1"] = { run: runRecord({ lifecycle: "completed", cases }), plan: "", executing: false, attached: false };
    const { container } = render(<RunPage runId="r_1" />);
    await screen.findByLabelText("Show events");
    act(() => {
      for (const e of [
        ev(1, { type: "case.started", caseId: "TC-01" }),
        ev(2, { type: "assertion", caseId: "TC-01", status: "OK" }),
        ev(3, { type: "case.started", caseId: "TC-02" }),
        ev(4, { type: "assertion", caseId: "TC-02", status: "FAIL", summary: "alert missing" }),
        ev(5, { type: "defect", caseId: "TC-02", summary: "quantity 100 accepted" }),
        ev(6, { type: "note", actor: "human" }),
      ])
        FakeEventSource.last!.emit({ kind: "event", event: e });
    });
    const seqs = () => [...container.querySelectorAll("li.ev")].map((li) => Number(li.getAttribute("data-seq")));
    await waitFor(() => expect(seqs()).toEqual([1, 2, 3, 4, 5, 6]));
    expect(screen.getByRole("option", { name: "Problems (2)" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Show events"), { target: { value: "problems" } });
    expect(seqs()).toEqual([4, 5]);
    expect(screen.getByText("2 of 6 events")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "TC-01" }));
    expect(seqs()).toEqual([1, 2]);
    expect((screen.getByLabelText("Show events") as HTMLSelectElement).value).toBe("TC-01");
    fireEvent.click(screen.getByText("Show all"));
    expect(seqs()).toHaveLength(6);
  });

  it("shows knowledge rule IDs on cases and events, and the knowledge revision", async () => {
    routes["GET /api/runs/r_1"] = {
      run: runRecord({ cases: [{ id: "TC-01", title: "Total", result: "PASS", rules: ["BR-001", "UX-TABLE-003"] }], knowledge: { revision: "a".repeat(40), state: "ready" } }),
      plan: "",
      executing: false,
      attached: true,
    };
    const { container } = render(<RunPage runId="r_1" />);
    await screen.findByText("UX-TABLE-003");
    expect(screen.getByTitle("a".repeat(40)).textContent).toBe("aaaaaaa");
    act(() => FakeEventSource.last!.emit({ kind: "event", event: ev(1, { type: "defect", rules: ["BR-009"] }) }));
    await screen.findByText("BR-009");
    expect([...container.querySelectorAll(".rule-id")].map((e) => e.textContent)).toEqual(["BR-001", "UX-TABLE-003", "BR-009"]);
  });

  it("shows no rule IDs or knowledge for an old run", async () => {
    routes["GET /api/runs/r_1"] = { run: runRecord(), plan: "", executing: false, attached: true };
    const { container } = render(<RunPage runId="r_1" />);
    await screen.findByText("TC-01");
    expect(container.querySelectorAll(".rule-id")).toHaveLength(0);
    expect(screen.queryByText(/· knowledge/)).toBeNull();
  });

  it("selects and deselects a run for knowledge extraction with a checkbox", async () => {
    let selected = false;
    routes["POST /api/runs/r_1/knowledge-extraction"] = { extraction: null };
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const u = String(url);
      calls.push({ url: u, ...(init ? { init } : {}) });
      if (u === "/api/runs/r_1/knowledge-extraction") selected = JSON.parse(String(init!.body)).include;
      const body =
        u === "/api/runs/r_1"
          ? { run: runRecord(selected ? { extraction: { selectedAt: "2026-01-01T00:00:00Z", by: "human" } } : {}), plan: "", executing: false, attached: true }
          : routes[`${init?.method ?? "GET"} ${u}`];
      return new Response(JSON.stringify(body ?? { error: "nope" }), { status: body ? 200 : 404, headers: { "Content-Type": "application/json" } });
    });
    render(<RunPage runId="r_1" />);
    const box = (await screen.findByLabelText("Include in knowledge extraction")) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.url.endsWith("/knowledge-extraction"))!.init!.body))).toEqual({ include: true });
    fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(false));
    // Only the flag route and run reloads were called.
    expect(new Set(calls.filter((c) => c.init?.method === "POST").map((c) => c.url))).toEqual(new Set(["/api/runs/r_1/knowledge-extraction"]));
  });

  it("shows API errors and offers intervention only when paused", async () => {
    routes["GET /api/runs/r_1"] = { run: runRecord({ control: "PAUSED", plan: { state: "approved", revision: 1, approvedRevision: 1 } }), plan: "", executing: false, attached: false };
    render(<RunPage runId="r_1" />);
    expect(await screen.findByText("Record intervention")).toBeTruthy();
    expect(screen.queryByText(/Approve plan/)).toBeNull();
    fireEvent.click(screen.getByText("Resume"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Resume: nope");
  });

  it("closes the stream when leaving the run page", async () => {
    routes["GET /api/runs/r_1"] = { run: runRecord({ lifecycle: "completed", endedAt: "2026-01-01T01:00:00Z" }), plan: "# done", executing: false, attached: false };
    const { unmount } = render(<RunPage runId="r_1" />);
    await screen.findByText("done");
    expect(screen.queryByRole("toolbar")).toBeNull();
    const es = FakeEventSource.last!;
    unmount();
    expect(es.closed).toBe(true);
  });
});
