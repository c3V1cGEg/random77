import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";

const ROOT = path.resolve("resources/skills/browser-testing");
const PLAN = path.resolve("plans/001 - TypeScript MCP Playwright Browser Testing Implementation Plan.md");
/** Files that later plans add to the plan 001 manifest. */
const ADDED_LATER = ["references/workflows/knowledge.md"]; // plan 003
/** Tools the skill names that are scheduled for later milestones. */
const NOT_YET_IMPLEMENTED = new Set<string>([]);

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

/** Expands shorthand like `test_run_start/list/attach` into full tool names. */
function toolNames(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b((?:browser|test_run|get|knowledge)_[a-z_]+)((?:\/[a-z_]+)*)/g)) {
    const first = m[1]!;
    out.push(first);
    const prefix = first.startsWith("test_run_") ? "test_run_" : first.startsWith("browser_") ? "browser_" : first.startsWith("knowledge_") ? "knowledge_" : "";
    for (const rest of (m[2] ?? "").split("/").filter(Boolean)) out.push(prefix + rest);
  }
  return out;
}

describe("skill source tree", () => {
  let app: App;
  let c: TestClient;
  beforeAll(async () => {
    app = await startTestApp();
    c = await connectClient(app, { run: false });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
  });

  it("contains exactly the files of the plan manifest", () => {
    const plan = fs.readFileSync(PLAN, "utf8");
    const section = plan.slice(plan.indexOf("## File manifest"), plan.indexOf("## SKILL.md"));
    const manifest = [...section.matchAll(/^- `([^`]+)`$/gm)].map((m) => m[1]!);
    expect(manifest).toHaveLength(20);
    const files = walk(ROOT).map((f) => path.relative(ROOT, f).split(path.sep).join("/"));
    expect(files.sort()).toEqual([...manifest, ...ADDED_LATER].sort());
    for (const f of files) {
      const body = fs.readFileSync(path.join(ROOT, f), "utf8");
      expect(body.endsWith("\n") && !body.endsWith("\n\n"), f).toBe(true);
      expect(body.includes("\r"), f).toBe(false);
      expect(/^(BEGIN|END) FILE:/m.test(body), f).toBe(false);
    }
  });

  it("has valid skill frontmatter with a semantic version", () => {
    const skill = fs.readFileSync(path.join(ROOT, "SKILL.md"), "utf8");
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(skill)![1]!;
    expect(fm).toMatch(/^name: browser-testing$/m);
    expect(fm).toMatch(/^description: .{20,1024}$/m);
    expect(fm).toMatch(/^ {2}version: "\d+\.\d+\.\d+"$/m);
  });

  it("references only tools the server implements (or has scheduled)", async () => {
    const { tools } = await c.client.listTools();
    const server = new Set(tools.map((t) => t.name));
    const used = new Set(walk(ROOT).flatMap((f) => toolNames(fs.readFileSync(f, "utf8"))));
    const unknown = [...used].filter((n) => !server.has(n) && !NOT_YET_IMPLEMENTED.has(n));
    expect(unknown).toEqual([]);
    for (const n of NOT_YET_IMPLEMENTED) if (server.has(n)) throw new Error(`${n} is implemented now; remove it from NOT_YET_IMPLEMENTED`);
    // The run-coordination and reporting tools are all documented.
    for (const n of [...server].filter((x) => x.startsWith("test_run_"))) expect(used, n).toContain(n);
  });
});

describe("knowledge-extraction skill source tree", () => {
  const KE = path.resolve("resources/skills/knowledge-extraction");
  /** Change tools that later tasks add. */
  const SCHEDULED = new Set(["knowledge_write", "knowledge_review"]);
  let app: App;
  let c: TestClient;
  beforeAll(async () => {
    app = await startTestApp();
    c = await connectClient(app, { run: false });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
  });

  it("has valid frontmatter, clean files and references only known tools", async () => {
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(fs.readFileSync(path.join(KE, "SKILL.md"), "utf8"))![1]!;
    expect(fm).toMatch(/^name: knowledge-extraction$/m);
    expect(fm).toMatch(/^description: .{20,1024}$/m);
    expect(fm).toMatch(/^ {2}version: "\d+\.\d+\.\d+"$/m);
    const files = walk(KE);
    for (const f of files) {
      const body = fs.readFileSync(f, "utf8");
      expect(body.endsWith("\n") && !body.endsWith("\n\n"), f).toBe(true);
      expect(body.includes("\r"), f).toBe(false);
    }
    const { tools } = await c.client.listTools();
    const server = new Set(tools.map((t) => t.name));
    const used = new Set(files.flatMap((f) => toolNames(fs.readFileSync(f, "utf8"))));
    expect([...used].filter((n) => !server.has(n) && !SCHEDULED.has(n))).toEqual([]);
    for (const n of ["knowledge_status", "knowledge_search", "knowledge_read", "knowledge_evidence"]) expect(used, n).toContain(n);
  });
});

