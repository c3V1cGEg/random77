import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import type { RunEvent } from "../../src/shared/events.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

/** Minimal SSE reader over node:http so Last-Event-ID can be set explicitly. */
function openStream(base: string, runId: string, lastEventId?: number) {
  const messages: { id?: number; data: any }[] = [];
  let waiters: (() => void)[] = [];
  let buf = "";
  const req = http.get(`${base}api/runs/${runId}/stream`, { headers: { ...(lastEventId !== undefined ? { "Last-Event-ID": String(lastEventId) } : {}) } });
  const ready = new Promise<http.IncomingMessage>((resolve) => req.on("response", resolve));
  req.on("response", (res) => {
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let id: number | undefined;
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) id = Number(line.slice(4));
          else if (line.startsWith("data: ")) data += line.slice(6);
        }
        if (data) messages.push({ ...(id !== undefined ? { id } : {}), data: JSON.parse(data) });
      }
      const w = waiters;
      waiters = [];
      w.forEach((f) => f());
    });
  });
  req.on("error", () => {});
  const events = () => messages.filter((m) => m.data.kind === "event").map((m) => m.data.event as RunEvent);
  return {
    ready,
    messages,
    events,
    async until(pred: () => boolean, ms = 5000) {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error(`SSE condition not met; got ${events().map((e) => `${e.seq}:${e.type}`).join(", ")}`);
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, 100);
        });
      }
    },
    close: () => req.destroy(),
  };
}

describe("HTTP API and SSE", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  /** `form`: sent as a cross-site form could send it (a plain-text body). */
  const api = (p: string, init: RequestInit & { form?: boolean } = {}) => {
    const { form = false, ...rest } = init;
    const headers: Record<string, string> = rest.body ? { "Content-Type": form ? "text/plain" : "application/json" } : {};
    return fetch(`${app.url}api/${p}`, { ...rest, headers });
  };
  const post = (p: string, body: unknown, form = false) => api(p, { method: "POST", body: JSON.stringify(body), form });

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}form.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("lists suites and runs and returns run detail and paged events", async () => {
    const suites = await (await api("suites")).json();
    expect(suites.suites).toEqual([expect.objectContaining({ name: "tests", runCount: 1 })]);
    const suite = await (await api(`suites/${suites.suites[0].id}`)).json();
    expect(suite.runs[0]).toMatchObject({ id: c.run, lifecycle: "active", attached: true, executing: false, resumable: true });
    expect((await api("suites/s_nope")).status).toBe(404);
    expect((await (await api("runs?filter=unfinished")).json()).runs).toHaveLength(1);
    const detail = await (await api(`runs/${c.run}`)).json();
    expect(detail).toMatchObject({ run: { id: c.run, mode: "autonomous" }, attached: true });
    expect(typeof detail.plan).toBe("string");
    const evs = await (await api(`runs/${c.run}/events?afterSeq=1&limit=1`)).json();
    expect(evs.events.map((e: RunEvent) => e.seq)).toEqual([2]);
    expect(evs.nextAfterSeq).toBe(2);
    expect((await api("runs/r_missing")).status).toBe(404);
  });

  it("rejects mutations that are not JSON (a cross-site form) and validates bodies", async () => {
    const res = await post(`runs/${c.run}/control`, { action: "pause" }, true);
    expect(res.status).toBe(415);
    expect((await res.json()).error).toContain("JSON");
    expect(app.runs.store.get(c.run).control).toBe("RUNNING");
    const bad = await post(`runs/${c.run}/control`, { action: "explode" });
    expect(bad.status).toBe(400);
    expect((await post(`runs/${c.run}/notes`, { text: "" })).status).toBe(400);
  });

  it("streams the timeline and replays exactly the missed events on reconnect", async () => {
    const s1 = openStream(app.url, c.run);
    const res = await s1.ready;
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const last = app.runs.store.get(c.run).lastSeq;
    await s1.until(() => s1.events().some((e) => e.seq === last));
    expect(s1.messages[0]!.data.kind).toBe("run");
    expect(s1.events().map((e) => e.seq)).toEqual(Array.from({ length: last }, (_, i) => i + 1));

    // Live delivery.
    await post(`runs/${c.run}/notes`, { text: "live note" });
    await s1.until(() => s1.events().some((e) => e.type === "note" && e.summary === "live note"));
    const seen = s1.events().at(-1)!.seq;
    s1.close();

    // Events produced while disconnected.
    await c.call("browser_fill", { sessionId: "default", target: { label: "Name" }, value: "Ann" });
    await post(`runs/${c.run}/notes`, { text: "while away" });
    const now = app.runs.store.get(c.run).lastSeq;
    expect(now).toBeGreaterThan(seen + 1);

    const s2 = openStream(app.url, c.run, seen);
    await s2.ready;
    await s2.until(() => s2.events().some((e) => e.seq === now));
    expect(s2.events().map((e) => e.seq)).toEqual(Array.from({ length: now - seen }, (_, i) => seen + 1 + i));
    expect(s2.messages.filter((m) => m.data.kind === "event").every((m) => m.id === m.data.event.seq)).toBe(true);
    // Run summaries follow state changes.
    await post(`runs/${c.run}/control`, { action: "pause" });
    await s2.until(() => s2.messages.some((m) => m.data.kind === "run" && m.data.run.control === "PAUSED"));
    s2.close();
  });

  it("applies controls, intervention, notes and instructions", async () => {
    expect(app.runs.store.get(c.run).control).toBe("PAUSED");
    expect(await c.call("browser_fill", { sessionId: "default", target: { label: "Name" }, value: "x" })).toMatchObject({ status: "BLOCKED", reason: "PAUSED" });

    // A single step lets the agent observe; the run pauses again afterwards.
    expect((await (await post(`runs/${c.run}/control`, { action: "step" })).json()).run.control).toBe("RUNNING");
    const snap = await c.call("browser_snapshot", { sessionId: "default" });
    expect(app.runs.store.get(c.run).control).toBe("PAUSED");
    const ref = /\[ref=(s\d+e\d+)\]/.exec(snap.snapshot)?.[1];
    expect(ref).toBeDefined();
    const iv = await post(`runs/${c.run}/intervention`, { description: "Cleared the form manually", sessionId: "default" });
    expect(iv.status).toBe(200);
    expect((await iv.json()).event).toMatchObject({ type: "intervention", actor: "human" });
    expect((await post(`runs/${c.run}/intervention`, { description: "x", sessionId: "other" })).status).toBe(400);

    const ins = await (await post(`runs/${c.run}/instructions`, { text: "Check the error message too", author: "lead" })).json();
    expect(ins.instruction).toMatchObject({ state: "queued", author: "lead" });
    const note = await (await post(`runs/${c.run}/notes`, { text: "Looks slow", refSeq: 2 })).json();
    expect(note.event).toMatchObject({ type: "note", refSeq: 2 });
    expect((await post(`runs/${c.run}/notes`, { text: "x", refSeq: 999_999 })).status).toBe(400);

    expect((await (await post(`runs/${c.run}/control`, { action: "resume" })).json()).run.control).toBe("RUNNING");
    expect((await c.call("test_run_read", { run: c.run, what: "instructions" })).instructions).toHaveLength(1);
    await c.call("test_run_event", { run: c.run, type: "acknowledge", instructionIds: [ins.instruction.id], summary: "Will check it" });
    // The intervention requires reconciliation first, and invalidated the old ref.
    expect((await c.call("browser_click", { sessionId: "default", target: { ref } })).reason).toBe("RECONCILE_REQUIRED");
    await c.call("test_run_event", { run: c.run, type: "reconcile", summary: "Form is empty after the manual clear" });
    expect((await c.call("browser_click", { sessionId: "default", target: { ref } })).code).toBe("STALE_REF");
    // Intervention requires a confirmed pause.
    expect((await post(`runs/${c.run}/intervention`, { description: "x" })).status).toBe(409);

    const controls = app.runs.store.events(c.run, { types: ["control"] }).map((e) => e.status);
    expect(controls).toEqual(["PAUSED", "RUNNING", "RUNNING"]);
  });

  it("serves only run-scoped, allow-listed artifacts", async () => {
    const shot = await c.call("browser_screenshot", { sessionId: "default", name: "form" });
    const img = await api(`runs/${c.run}/files/${shot.path}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("content-security-policy")).toContain("sandbox");
    const plan = await api(`runs/${c.run}/files/plan.md`);
    expect(plan.headers.get("content-type")).toContain("text/plain");

    const dir = app.runs.store.runDir(c.run);
    fs.writeFileSync(path.join(dir, "evil.html"), "<script>alert(1)</script>");
    expect((await api(`runs/${c.run}/files/evil.html`)).status).toBe(415);
    expect((await api(`runs/${c.run}/files/missing.png`)).status).toBe(404);
    expect((await api(`runs/${c.run}/files/..%2F..%2Fsecret.txt`)).status).toBeGreaterThanOrEqual(403);
    fs.writeFileSync(path.join(path.dirname(dir), "outside.txt"), "secret");
    fs.symlinkSync(path.join(path.dirname(dir), "outside.txt"), path.join(dir, "link.txt"));
    expect((await api(`runs/${c.run}/files/link.txt`)).status).toBe(403);
  });

  it("plan approval via API, and stop finishes a run with no attached agent", async () => {
    const { run } = await c.call("test_run_start", { name: "Interactive", suite: "tests", mode: "interactive" });
    await c.call("test_run_event", { run, type: "plan", plan: "# Plan r1", cases: [{ id: "TC-01", title: "A" }] });
    expect((await post(`runs/${run}/plan`, { decision: "approve", revision: 2 })).status).toBe(409);
    const ch = await (await post(`runs/${run}/plan`, { decision: "request_changes", revision: 1, comment: "Add a negative case" })).json();
    expect(ch.run.plan).toBe("changes_requested");
    expect(app.runs.store.get(run).instructions.at(-1)!.text).toContain("Add a negative case");
    expect((await post(`runs/${run}/plan`, { decision: "approve", revision: 1 })).status).toBe(409);
    await c.call("test_run_read", { run, what: "instructions" });
    await c.call("test_run_event", { run, type: "acknowledge", instructionIds: [app.runs.store.get(run).instructions.at(-1)!.id], summary: "Adding TC-02" });
    await c.call("test_run_event", { run, type: "plan", plan: "# Plan r2", cases: [{ id: "TC-01", title: "A" }, { id: "TC-02", title: "Negative" }] });
    const ok = await (await post(`runs/${run}/plan`, { decision: "approve", revision: 2 })).json();
    expect(ok.run.plan).toBe("approved");
    expect(app.runs.store.get(run).plan.approvedRevision).toBe(2);

    await c.call("test_run_detach", { run });
    const st = await (await post(`runs/${run}/control`, { action: "stop" })).json();
    expect(st.run).toMatchObject({ lifecycle: "stopped", control: "STOPPED" });
    expect((await post(`runs/${run}/control`, { action: "resume" })).status).toBe(409);
    expect((await post(`runs/${run}/instructions`, { text: "late" })).status).toBe(409);
  });
  it("deletes a run and a whole suite with their files, but never a run an agent holds", async () => {
    const del = (p: string, form = false) => api(p, { method: "DELETE", body: "{}", form });
    const { run: a } = await c.call("test_run_start", { name: "Old A", suite: "trash" });
    expect((await del(`runs/${a}`)).status).toBe(409);
    await c.call("test_run_detach", { run: a });
    const { run: b } = await c.call("test_run_start", { name: "Old B", suite: "trash" });
    await c.call("test_run_detach", { run: b });
    const dirA = app.runs.store.runDir(a);
    expect((await del(`runs/${a}`, true)).status).toBe(415);
    const res = await del(`runs/${a}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: [a] });
    expect(fs.existsSync(dirA)).toBe(false);
    expect((await api(`runs/${a}`)).status).toBe(404);
    expect((await del(`runs/${a}`)).status).toBe(404);

    const suiteId = app.runs.store.get(b).suiteId;
    const { run: c2 } = await c.call("test_run_start", { name: "Held", suite: "trash" });
    expect((await del(`suites/${suiteId}`)).status).toBe(409);
    expect(app.runs.store.has(b)).toBe(true);
    await c.call("test_run_detach", { run: c2 });
    const dirB = app.runs.store.runDir(b);
    const out = await (await del(`suites/${suiteId}`)).json();
    expect(out.deleted.sort()).toEqual([b, c2].sort());
    expect(fs.existsSync(dirB)).toBe(false);
    expect((await api(`suites/${suiteId}`)).status).toBe(404);
    expect((await (await api("suites")).json()).suites.map((s: { id: string }) => s.id)).not.toContain(suiteId);
  });
});
