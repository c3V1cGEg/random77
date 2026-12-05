import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunStore, slugify, uniqueFileName } from "../../src/server/runs/index.js";

describe("RunStore", () => {
  let root: string;
  beforeEach(() => (root = mkdtempSync(path.join(os.tmpdir(), "bt-store-"))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("creates an isolated run directory with plan, metadata, event log and evidence folders", () => {
    const s = new RunStore(root);
    s.load();
    const r = s.createRun({ name: "Login: happy path!", suiteName: "Auth", plan: "# Plan\n", now: new Date("2026-12-04T10:00:00Z") });
    expect(r.dir).toBe(`20261204T100000Z-login-happy-path-${r.id}`);
    const dir = s.runDir(r.id);
    for (const f of ["plan.md", "run.json", "steps.jsonl", "screenshots", "logs"]) expect(existsSync(path.join(dir, f))).toBe(true);
    expect(readFileSync(path.join(dir, "plan.md"), "utf8")).toBe("# Plan\n");
    expect(r).toMatchObject({ suiteName: "Auth", lifecycle: "active", plan: { state: "awaiting_approval", revision: 1 } });
  });

  it("groups reruns under the same suite without overwriting history", () => {
    const s = new RunStore(root);
    s.load();
    const a = s.createRun({ name: "Smoke", suiteName: "Checkout" });
    const b = s.createRun({ name: "Smoke", suiteName: "checkout" });
    const c = s.createRun({ name: "Again", suiteId: a.suiteId });
    expect(new Set([a.suiteId, b.suiteId, c.suiteId]).size).toBe(1);
    expect(new Set([a.dir, b.dir, c.dir]).size).toBe(3);
    expect(s.getSuite(a.suiteId).runIds).toHaveLength(3);
  });

  it("assigns ordered sequences and sanitizes event content", () => {
    const s = new RunStore(root);
    s.load();
    const r = s.createRun({ name: "x" });
    s.append(r.id, { type: "run.started", actor: "agent", summary: "start" });
    const e = s.append(r.id, { type: "action", actor: "agent", summary: "fill password=hunter2 " + "y".repeat(800), actual: "Bearer abcdefghijklmnopqrstuvwxyz" });
    expect(e.seq).toBe(2);
    expect(e.summary).not.toContain("hunter2");
    expect(e.summary.length).toBeLessThanOrEqual(500);
    expect(e.actual).not.toContain("abcdefghijklmnop");
    expect(s.events(r.id).map((x) => x.seq)).toEqual([1, 2]);
    expect(s.events(r.id, { afterSeq: 1 }).map((x) => x.seq)).toEqual([2]);
  });

  it("keeps all evidence written before a crash and repairs a torn final record", () => {
    const s = new RunStore(root);
    s.load();
    const r = s.createRun({ name: "crashy", plan: "plan v1" });
    for (let i = 0; i < 5; i++) s.append(r.id, { type: "action", actor: "agent", summary: `step ${i}` });
    const shot = s.artifactPath(r.id, "screenshots", "login", "png");
    writeFileSync(shot.file, "png");
    // Simulate the process dying mid-write: a partial JSON line, and run.json never updated with lastSeq.
    appendFileSync(path.join(s.runDir(r.id), "steps.jsonl"), '{"seq":6,"ts":"2026');

    // A clean log whose run.json only lags behind (the normal state after a shutdown) is not a repair.
    const clean = s.createRun({ name: "clean", plan: "plan v1" });
    s.append(clean.id, { type: "action", actor: "agent", summary: "step" });

    const after = new RunStore(root);
    const res = after.load();
    expect(res.repaired).toContain(r.id);
    expect(res.repaired).not.toContain(clean.id);
    expect(after.get(clean.id).lastSeq).toBe(1);
    const rec = after.get(r.id);
    expect(rec.lastSeq).toBe(5);
    expect(after.events(r.id).map((e) => e.summary)).toEqual(["step 0", "step 1", "step 2", "step 3", "step 4"]);
    expect(after.readPlan(r.id)).toBe("plan v1");
    expect(existsSync(shot.file)).toBe(true);
    expect(after.append(r.id, { type: "note", actor: "human", summary: "after restart" }).seq).toBe(6);
    expect(after.events(r.id, { afterSeq: 5 })).toHaveLength(1);
  });

  it("produces collision-safe artifact names and safe slugs", () => {
    const s = new RunStore(root);
    s.load();
    const r = s.createRun({ name: "n" });
    const a = s.artifactPath(r.id, "screenshots", "../../etc/passwd", "png");
    writeFileSync(a.file, "");
    const b = s.artifactPath(r.id, "screenshots", "../../etc/passwd", "png");
    expect(a.rel).toBe("screenshots/etc-passwd.png");
    expect(b.rel).toBe("screenshots/etc-passwd-2.png");
    expect(path.dirname(b.file)).toBe(path.join(s.runDir(r.id), "screenshots"));
    expect(slugify("Ünïcödé  & spaces")).toBe("unicode-spaces");
    expect(slugify("!!!")).toBe("run");
    expect(uniqueFileName(root, "a b", "txt")).toBe("a-b.txt");
  });

  it("persists metadata updates atomically and skips unreadable run folders", () => {
    const s = new RunStore(root);
    s.load();
    const r = s.createRun({ name: "meta" });
    s.update(r.id, (x) => {
      x.cases.push({ id: "TC-01", title: "Login", result: "PASS" });
    });
    writeFileSync(path.join(root, "garbage-dir-run.json"), "{");
    const bad = path.join(root, "broken");
    rmSync(bad, { recursive: true, force: true });
    mkdirSync(bad);
    writeFileSync(path.join(bad, "run.json"), "{not json");
    const t = new RunStore(root);
    const res = t.load();
    expect(res.skipped).toEqual(["broken"]);
    expect(t.get(r.id).cases[0]).toMatchObject({ id: "TC-01", result: "PASS" });
  });
});
