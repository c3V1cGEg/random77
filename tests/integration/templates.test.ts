import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { parseConfig } from "../../src/server/config/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";

const DOCS = ["resources/templates/CLAUDE.md", "docs/authentication.md", "docs/execution-workflow.md", "docs/example-prompts.md", "docs/skill-installation.md"];

describe("project templates and docs", () => {
  let app: App;
  let c: TestClient;
  beforeAll(async () => {
    app = await startTestApp();
    c = await connectClient(app, undefined, { run: false });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
  });

  it("example configuration is valid and matches the CLAUDE.md template's roles", () => {
    const file = path.resolve("resources/templates/browser-testing.config.json");
    const cfg = parseConfig(JSON.parse(fs.readFileSync(file, "utf8")), path.dirname(file), file);
    expect(cfg.profiles.map((p) => p.id)).toEqual(["requester", "approver", "admin"]);
    expect(cfg.browser.maxSessions).toBe(3);
    expect(cfg.policy.allowProductionMutations).toBe(false);
    const tpl = fs.readFileSync("resources/templates/CLAUDE.md", "utf8");
    for (const p of cfg.profiles) expect(tpl).toContain(`| ${p.id} | ${p.id} | ${p.role} |`);
  });

  it("CLAUDE.md template covers every Layer 3 topic", () => {
    const tpl = fs.readFileSync("resources/templates/CLAUDE.md", "utf8");
    for (const h of ["Application and environments", "Authentication procedure", "Roles, sessions and profiles", "Business rules", "Test data conventions", "Permitted and prohibited operations", "Evidence and reporting"])
      expect(tpl).toContain(`## ${h}`);
    expect(tpl).toMatch(/Maximum simultaneous sessions/);
    expect(tpl).toMatch(/Allowed domains/);
  });

  it("templates and docs name only tools the server provides, and only existing files", async () => {
    const { tools } = await c.client.listTools();
    const names = new Set(tools.map((t) => t.name));
    for (const doc of DOCS) {
      const text = fs.readFileSync(doc, "utf8");
      for (const m of text.matchAll(/\b(?:browser|test_run|get_testing)_[a-z_]+\b/g)) expect(names.has(m[0]), `${doc}: ${m[0]}`).toBe(true);
      for (const m of text.matchAll(/`((?:docs|resources)\/[\w./-]+\.(?:md|json))`/g)) expect(fs.existsSync(m[1]!), `${doc}: ${m[1]}`).toBe(true);
    }
  });
});
