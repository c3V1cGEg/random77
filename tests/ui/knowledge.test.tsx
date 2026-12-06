import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeView } from "../../src/shared/api.js";
import { App } from "../../src/ui/App.js";

const XSS = `<img src=x onerror="window.__pwned=1">`;
const none = { total: 0, runs: [] };
const base = { repoPath: "/home/me/kb", remote: "origin", approvedRef: "origin/main" };
const branch = (over: Partial<NonNullable<KnowledgeView["branch"]>> = {}): NonNullable<KnowledgeView["branch"]> => ({
  name: "knowledge/discounts",
  writable: true,
  uncommitted: [],
  rules: [],
  affected: [],
  validation: { ok: true, errors: [], warnings: [] },
  prDescription: "## What was learned\n- TODO: one line for each change.\n",
  ...over,
});

describe("knowledge view", () => {
  let routes: Record<string, unknown>;
  let calls: { url: string; init?: RequestInit }[];
  beforeEach(() => {
    routes = {};
    calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, ...(init ? { init } : {}) });
        const body = routes[`${init?.method ?? "GET"} ${url}`];
        return new Response(JSON.stringify(body ?? { error: "nope" }), { status: body ? 200 : 404, headers: { "Content-Type": "application/json" } });
      }),
    );
    history.replaceState(null, "", "/knowledge");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    history.replaceState(null, "", "/");
  });
  const show = async (view: KnowledgeView) => {
    routes["GET /api/knowledge"] = view;
    const r = render(<App />);
    await screen.findByLabelText("Knowledge repository");
    return r;
  };
  const repo = () => within(screen.getByLabelText("Knowledge repository"));

  it("is reachable from the header", async () => {
    history.replaceState(null, "", "/");
    routes["GET /api/suites"] = { suites: [] };
    routes["GET /api/knowledge"] = { state: "unavailable", selected: none };
    render(<App />);
    fireEvent.click(screen.getByText("Knowledge"));
    expect(location.pathname).toBe("/knowledge");
    expect(await screen.findByLabelText("Knowledge repository")).toBeTruthy();
  });

  it("unavailable: says what to configure and shows no branch or search", async () => {
    await show({ state: "unavailable", reason: "no knowledge.repoPath is configured", note: "No knowledge repository is configured or found.", selected: none });
    expect(repo().getByText("unavailable")).toBeTruthy();
    expect(repo().getByText("not configured (knowledge.repoPath)")).toBeTruthy();
    // The path line already says it is not configured; the reason is not said twice.
    expect(repo().queryByText("no knowledge.repoPath is configured")).toBeNull();
    expect(screen.queryByLabelText("Knowledge branch")).toBeNull();
    expect(screen.queryByLabelText("Rule search")).toBeNull();
    expect(screen.getByText(/No runs are selected/)).toBeTruthy();
  });

  it.each([
    ["not-a-clone", "the folder is not a Git clone"],
    ["no-default-branch", "origin/main does not exist"],
  ])("%s: shows the state and the reason", async (state, reason) => {
    await show({ state, reason, ...base, selected: none });
    expect(repo().getByText(state)).toBeTruthy();
    expect(repo().getByText(reason)).toBeTruthy();
    expect(repo().getByText("/home/me/kb")).toBeTruthy();
    expect(screen.queryByLabelText("Knowledge branch")).toBeNull();
  });

  it("empty on the default branch: zero rules and the write refusal", async () => {
    await show({
      state: "empty",
      ...base,
      revision: "0123456789ab",
      rules: 0,
      note: "The knowledge base has zero approved rules.",
      branch: branch({ name: "main", writable: false, writeRefused: "the clone is on the default branch 'main'. Create and check out a branch for the changes first." }),
      selected: none,
    });
    expect(repo().getByText("origin/main @ 0123456789ab")).toBeTruthy();
    expect(repo().getByText("0")).toBeTruthy();
    const b = within(screen.getByLabelText("Knowledge branch"));
    expect(b.getByText("read only")).toBeTruthy();
    expect(b.getByText(/on the default branch 'main'/)).toBeTruthy();
    expect(b.getByText("No rule changes on this branch.")).toBeTruthy();
  });

  it("ready on a knowledge branch: changed and affected rules, uncommitted files, upstream warning, PR draft, search and selection", async () => {
    routes["GET /api/knowledge/search?q=discount"] = { state: "ready", total: 1, rules: [{ id: "BR-010", title: `Discount ${XSS}`, kind: "business", scope: "orders", tags: [], summary: "Applies once." }] };
    routes["POST /api/runs/r_1/knowledge-extraction"] = { extraction: null };
    const { container } = await show({
      state: "ready",
      ...base,
      revision: "0123456789ab",
      rules: 12,
      application: "shop",
      branch: branch({
        uncommitted: ["modified: applications/shop/business-rules/orders/BR-010.md"],
        rules: [
          { id: "BR-010", title: "Discount", change: "modified", path: "applications/shop/business-rules/orders/BR-010.md" },
          { id: "BR-020", title: "Label", change: "moved", path: "applications/shop/b/BR-020.md", from: "applications/shop/a/BR-020.md" },
        ],
        affected: [{ id: "BR-011", links: [{ to: "BR-010", type: "relates_to" }] }],
        upstream: { behind: 2, commits: ["abc Teammate change"], overlapping: ["applications/shop/business-rules/orders/BR-010.md"], hint: "origin/main has 2 new commit(s) since your branch started. Rebase your branch onto origin/main." },
        prDescription: `## Changed rules\n- BR-010 Discount: modified ${XSS}\n`,
      }),
      selected: { total: 1, runs: [{ id: "r_1", suite: "Checkout", name: "Discounts", selectedAt: "2026-01-01T00:00:00Z", outcome: "FAIL", counts: { FAIL: 1 } }] },
    });
    const b = within(screen.getByLabelText("Knowledge branch"));
    expect(b.getByText("knowledge/discounts")).toBeTruthy();
    expect(b.getByText("writable")).toBeTruthy();
    expect(b.getByText("BR-020")).toBeTruthy();
    expect(b.getByText("applications/shop/a/BR-020.md → applications/shop/b/BR-020.md")).toBeTruthy();
    expect(b.getByText("BR-011")).toBeTruthy();
    expect(b.getByText("relates_to BR-010")).toBeTruthy();
    expect(b.getByText("modified: applications/shop/business-rules/orders/BR-010.md")).toBeTruthy();
    expect(b.getByRole("status").textContent).toMatch(/Rebase your branch onto origin\/main.*Overlapping files: applications\/shop\/business-rules\/orders\/BR-010.md/);
    expect(b.getByLabelText("Pull request description draft").textContent).toContain(`modified ${XSS}`);
    // Short lists are open; the search comes before the branch.
    expect([...container.querySelectorAll("details.fold")].every((d) => (d as HTMLDetailsElement).open)).toBe(true);
    expect(screen.getByLabelText("Rule search").compareDocumentPosition(screen.getByLabelText("Knowledge branch")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();

    fireEvent.change(screen.getByLabelText("Search rules"), { target: { value: "discount" } });
    fireEvent.click(screen.getByText("Search"));
    expect(await screen.findByText(`Discount ${XSS}`)).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    routes["GET /api/knowledge/search?q=discount%20code"] = { state: "ready", total: 7, allWords: 1, rules: [] };
    fireEvent.change(screen.getByLabelText("Search rules"), { target: { value: "discount code" } });
    fireEvent.click(screen.getByText("Search"));
    expect(await screen.findByText("7 approved rule(s) found, 1 with all words.")).toBeTruthy();

    const sel = within(screen.getByLabelText("Evidence selection"));
    expect(sel.getByText("Discounts").getAttribute("href")).toBe("/runs/r_1");
    routes["GET /api/knowledge"] = { state: "ready", ...base, rules: 12, selected: none };
    fireEvent.click(sel.getByText("Remove"));
    await waitFor(() => expect(screen.getByText(/No runs are selected/)).toBeTruthy());
    const post = calls.find((c) => c.init?.method === "POST")!;
    expect(JSON.parse(String(post.init!.body))).toEqual({ include: false });
  });

  it.each([
    ["fetch-failed", "fetch failed: could not reach the remote", "results are from the last fetched revision"],
    ["invalid", "3 validation errors at 0123456", "the approved revision has validation errors"],
  ])("%s: shows the warning with the last revision", async (state, reason, note) => {
    await show({ state, reason, note, ...base, revision: "0123456789ab", rules: 4, errors: state === "invalid" ? ["glossary.md:3 DUPLICATE_TERM: 'Order' is defined twice"] : undefined, selected: none } as KnowledgeView);
    expect(repo().getByText(state)).toBeTruthy();
    expect(repo().getByText(reason)).toBeTruthy();
    expect(repo().getByText(note)).toBeTruthy();
    if (state === "invalid") expect(repo().getByText(/DUPLICATE_TERM/)).toBeTruthy();
    expect(screen.getByLabelText("Rule search")).toBeTruthy();
  });

  it("pages a long selection and shows case counts when a run has no outcome", async () => {
    const run = (i: number) => ({ id: `r_${i}`, suite: "S", name: `Run ${i}`, selectedAt: "2026-01-01T00:00:00Z", counts: { PASS: 2, FAIL: 1 } });
    routes["GET /api/knowledge/selected?cursor=2"] = { total: 3, runs: [run(3)] };
    await show({ state: "unavailable", selected: { total: 3, runs: [run(1), run(2)], next: 2 } });
    const sel = within(screen.getByLabelText("Evidence selection"));
    expect(sel.getByText("2 of 3")).toBeTruthy();
    expect(sel.getAllByText("2 pass, 1 fail")).toHaveLength(2);
    fireEvent.click(sel.getByText("Show more"));
    expect(await sel.findByText("Run 3")).toBeTruthy();
    expect(sel.queryByText("Show more")).toBeNull();
    expect(sel.queryByText("2 of 3")).toBeNull();
  });

  it("folds long lists of changed rules and uncommitted files, with their size", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `BR-${100 + i}`);
    await show({
      state: "ready",
      ...base,
      rules: 12,
      branch: branch({ rules: ids.map((id) => ({ id, title: id, change: "added", path: `a/${id}.md` })), uncommitted: ids.map((id) => `untracked: a/${id}.md`) }),
      selected: none,
    });
    const folds = [...screen.getByLabelText("Knowledge branch").querySelectorAll("details.fold")] as HTMLDetailsElement[];
    expect(folds.map((d) => [d.querySelector("summary")!.textContent, d.open])).toEqual([
      ["Changed rules 11", false],
      ["Uncommitted files 11", false],
    ]);
  });

  it("shows API errors", async () => {
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toBe("nope");
  });
});
