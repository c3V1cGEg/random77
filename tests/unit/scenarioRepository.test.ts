import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScenarioRepoError, ScenarioRepository } from "../../src/server/replay/repository.js";

const SUITE = "s_abc12345";

const doc = (title = "Approve an order", extra: Record<string, unknown>[] = []) => ({
  schemaVersion: 1,
  title,
  sourceRun: "r_abc12345",
  environment: { origins: ["https://app.example.test"] },
  roles: [{ id: "requester", profileId: "req" }],
  cases: [
    {
      id: "TC-01",
      title: "Open",
      steps: [{ id: "s1", op: "navigate", url: { literal: "https://app.example.test/" } }, { id: "s2", op: "click", target: { role: "button", name: "New" } }, ...extra],
    },
  ],
});

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as ScenarioRepoError).code;
  }
  return "no error";
};

describe("ScenarioRepository", () => {
  let root: string;
  let repo: ScenarioRepository;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "bt-scen-"));
    repo = new ScenarioRepository(root);
    repo.load();
  });
  afterEach(() => {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  it("creates a scenario as a draft revision 1 and reads it back", () => {
    const r = repo.create(SUITE, { doc: doc(), createdBy: "agent:c1" });
    expect(r.meta.id).toMatch(/^sc_/);
    expect(r.revision).toMatchObject({ revision: 1, state: "draft", gaps: [], createdBy: "agent:c1" });
    expect(r.scenario).toMatchObject({ id: r.meta.id, suiteId: SUITE, revision: 1, title: "Approve an order" });
    const file = path.join(root, "scenarios", SUITE, r.meta.id, "r1.json");
    expect(JSON.parse(readFileSync(file, "utf8")).revision).toBe(1);
    expect(repo.read(r.meta.id).scenario).toEqual(r.scenario);
  });

  it("adds revisions without touching earlier ones, and lists and reloads", () => {
    const a = repo.create(SUITE, { doc: doc(), createdBy: "agent" });
    const before = readFileSync(path.join(root, "scenarios", SUITE, a.meta.id, "r1.json"), "utf8");
    const b = repo.addRevision(a.meta.id, { doc: doc("Approve an order v2"), createdBy: "human", note: "renamed" });
    expect(b.revision.revision).toBe(2);
    expect(readFileSync(path.join(root, "scenarios", SUITE, a.meta.id, "r1.json"), "utf8")).toBe(before);
    expect(repo.read(a.meta.id, 1).scenario.title).toBe("Approve an order");
    expect(repo.read(a.meta.id).scenario.title).toBe("Approve an order v2");
    repo.create("s_other999", { doc: doc("Other"), createdBy: "agent" });
    expect(repo.list().map((m) => m.title)).toEqual(["Approve an order v2", "Other"]);
    expect(repo.list({ suiteId: SUITE })).toHaveLength(1);
    const fresh = new ScenarioRepository(root);
    expect(fresh.load()).toEqual({ loaded: 2, skipped: [] });
    expect(fresh.meta(a.meta.id).revisions.map((r) => r.revision)).toEqual([1, 2]);
    expect(fresh.filesOnDisk(a.meta.id)).toEqual([1, 2]);
    expect(code(() => repo.read(a.meta.id, 9))).toBe("REVISION_NOT_FOUND");
    expect(code(() => repo.read("sc_missing1"))).toBe("SCENARIO_NOT_FOUND");
  });

  it("never overwrites an existing revision file", () => {
    const a = repo.create(SUITE, { doc: doc(), createdBy: "agent" });
    // A revision file that exists without being indexed (e.g. a crash before scenario.json was written).
    writeFileSync(path.join(root, "scenarios", SUITE, a.meta.id, "r2.json"), "{}");
    expect(code(() => repo.addRevision(a.meta.id, { doc: doc(), createdBy: "agent" }))).toBe("REVISION_EXISTS");
    expect(readFileSync(path.join(root, "scenarios", SUITE, a.meta.id, "r2.json"), "utf8")).toBe("{}");
    expect(repo.meta(a.meta.id).revisions).toHaveLength(1);
  });

  it("detects a revision changed on disk", () => {
    const a = repo.create(SUITE, { doc: doc(), createdBy: "agent" });
    const file = path.join(root, "scenarios", SUITE, a.meta.id, "r1.json");
    writeFileSync(file, readFileSync(file, "utf8").replace("Approve an order", "Tampered"));
    expect(code(() => repo.read(a.meta.id))).toBe("INVALID_SCENARIO");
  });

  it("refuses path traversal and invalid IDs", () => {
    expect(code(() => repo.create("../../etc", { doc: doc(), createdBy: "a" }))).toBe("INVALID");
    expect(code(() => repo.create("s_abc12345/../x", { doc: doc(), createdBy: "a" }))).toBe("INVALID");
    expect(code(() => repo.read("../s_abc12345"))).toBe("SCENARIO_NOT_FOUND");
    expect(code(() => repo.meta("sc_../../x"))).toBe("SCENARIO_NOT_FOUND");
    // A planted folder with a traversal-like name or a symlink out of the root is ignored on load.
    const outside = mkdtempSync(path.join(os.tmpdir(), "bt-out-"));
    mkdirSync(path.join(outside, "sc_planted1"));
    writeFileSync(path.join(outside, "sc_planted1", "scenario.json"), "{}");
    symlinkSync(outside, path.join(root, "scenarios", "s_link1234"));
    mkdirSync(path.join(root, "scenarios", SUITE), { recursive: true });
    symlinkSync(path.join(outside, "sc_planted1"), path.join(root, "scenarios", SUITE, "sc_planted1"));
    expect(new ScenarioRepository(root).load()).toEqual({ loaded: 0, skipped: [] });
    rmSync(outside, { recursive: true, force: true });
  });

  it("refuses unsafe content and keeps fixable problems as gaps", () => {
    expect(code(() => repo.create(SUITE, { doc: doc("x", [{ id: "x1", op: "navigate", url: { literal: "javascript:alert(1)" } }]), createdBy: "a" }))).toBe("INVALID_SCENARIO");
    expect(code(() => repo.create(SUITE, { doc: doc("x", [{ id: "x1", op: "fill", target: { label: "K" }, value: { literal: "password=hunter2" } }]), createdBy: "a" }))).toBe("INVALID_SCENARIO");
    expect(code(() => repo.create(SUITE, { doc: doc("x", [{ id: "x1", op: "eval" }]), createdBy: "a" }))).toBe("INVALID_SCENARIO");
    const g = repo.create(SUITE, {
      doc: doc("gaps", [{ id: "x1", op: "click", target: { ref: "s3e7" } }]),
      createdBy: "recorder",
      gaps: [{ code: "FAILED_STEP", message: "browser_click failed and was left out", sourceSeq: 12 }],
    });
    expect(g.revision.gaps.map((x) => x.code)).toEqual(["FAILED_STEP", "REF_TARGET"]);
    expect(code(() => repo.approve(g.meta.id, 1, "human"))).toBe("NOT_APPROVABLE");
    expect(code(() => repo.refFor(g.meta.id, 1))).toBe("NOT_APPROVABLE");
  });

  it("approves a clean revision and gives replay runs an exact reference", () => {
    const a = repo.create(SUITE, { doc: doc(), createdBy: "agent" });
    expect(code(() => repo.refFor(a.meta.id, 1))).toBe("NOT_APPROVABLE");
    const file = path.join(root, "scenarios", SUITE, a.meta.id, "r1.json");
    const content = readFileSync(file, "utf8");
    const approved = repo.approve(a.meta.id, 1, "human", new Date("2026-12-05T10:00:00Z"));
    expect(approved).toMatchObject({ state: "approved", approvedBy: "human", approvedAt: "2026-12-05T10:00:00.000Z" });
    expect(readFileSync(file, "utf8")).toBe(content);
    repo.addRevision(a.meta.id, { doc: doc("v2"), createdBy: "agent" });
    expect(repo.latestApproved(a.meta.id)?.revision).toBe(1);
    const ref = repo.refFor(a.meta.id, 1);
    expect(ref).toEqual({ scenarioId: a.meta.id, revision: 1, sha256: approved.sha256 });
    const runDir = path.join(root, "run-x");
    mkdirSync(runDir);
    const copied = repo.copyToRun(ref, runDir);
    expect(readFileSync(copied, "utf8")).toBe(content);
    expect(code(() => repo.copyToRun({ ...ref, sha256: "0".repeat(64) }, runDir))).toBe("INVALID_SCENARIO");
    expect(existsSync(path.join(runDir, "scenario.json"))).toBe(true);
  });
});
