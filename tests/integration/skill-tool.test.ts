import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "../../src/server/app.js";
import { DEFAULT_MAX_BUNDLE_BYTES, parseBundle } from "../../src/server/skill/bundle.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";

const ROOT = path.resolve("resources/skills/browser-testing");

describe("get_testing_skill", () => {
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

  it("version mode is a cheap check", async () => {
    const v = await c.call("get_testing_skill", { mode: "version" });
    expect(v).toMatchObject({ status: "OK", skill: "browser-testing", version: "1.3.0", files: 21 });
    expect(v.bundleId).toMatch(/^browser-testing@1\.3\.0\+[0-9a-f]{12}$/);
  });

  it("serves the knowledge-extraction skill on request", async () => {
    const v = await c.call("get_testing_skill", { mode: "version", skill: "knowledge-extraction" });
    expect(v).toMatchObject({ status: "OK", skill: "knowledge-extraction", version: "1.0.0", files: 3 });
    const r = await c.client.callTool({ name: "get_testing_skill", arguments: { skill: "knowledge-extraction" } });
    const parsed = parseBundle((r.content as { text: string }[])[0]!.text);
    expect(parsed.bundleId).toBe(v.bundleId);
    for (const f of parsed.files) expect(f.bytes.equals(fs.readFileSync(path.join("resources/skills/knowledge-extraction", f.path))), f.path).toBe(true);
    expect((await c.client.callTool({ name: "get_testing_skill", arguments: { skill: "other" } })).isError).toBe(true);
  });

  it("bundle mode returns raw Markdown that round-trips byte-exact over MCP", async () => {
    const r = await c.client.callTool({ name: "get_testing_skill", arguments: {} });
    expect(r.isError).toBeFalsy();
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    expect(text.startsWith("# Browser-testing skill bundle\n")).toBe(true);
    const bytes = Buffer.byteLength(text, "utf8");
    // Well below Claude Code's default MCP output limit (25 000 tokens ≈ 4 bytes per token).
    expect(bytes).toBeLessThan(DEFAULT_MAX_BUNDLE_BYTES);
    const parsed = parseBundle(text);
    const v = await c.call("get_testing_skill", { mode: "version" });
    expect(parsed.bundleId).toBe(v.bundleId);
    for (const f of parsed.files) expect(f.bytes.equals(fs.readFileSync(path.join(ROOT, f.path))), f.path).toBe(true);
    const { tools } = await c.client.listTools();
    expect(tools.find((t) => t.name === "get_testing_skill")!.annotations).toMatchObject({ readOnlyHint: true });
  });

  it("fails explicitly instead of sending a truncated bundle", async () => {
    const small = new App({ ...app.opts, config: testConfig(), maxSkillBundleBytes: 5_000 });
    await small.start();
    try {
      const d = await connectClient(small, { run: false });
      const r = await d.client.callTool({ name: "get_testing_skill", arguments: { mode: "bundle" } });
      expect(r.isError).toBe(true);
      expect(JSON.parse((r.content as { text: string }[])[0]!.text)).toMatchObject({ status: "ERROR", code: "BUNDLE_TOO_LARGE" });
      await d.close();
    } finally {
      await small.shutdown();
    }
  });
});
