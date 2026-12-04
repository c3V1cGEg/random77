import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "../../src/server/config/index.js";

describe("config", () => {
  it("applies defaults and resolves paths", () => {
    const cfg = parseConfig({}, "/base");
    expect(cfg.server).toEqual({ host: "127.0.0.1", port: 47821 });
    expect(cfg.browser.channel).toBe("chrome");
    expect(cfg.browser.headless).toBe(false);
    expect(cfg.artifactRoot).toBe("/base/test-runs");
    expect(cfg.profiles).toEqual([{ id: "default", dir: "/base/.browser-testing/profiles/default" }]);
    expect(cfg.timeouts.actionMs).toBe(10_000);
  });

  it("accepts a complete valid config", () => {
    const cfg = parseConfig(
      {
        server: { port: 0 },
        profiles: [{ id: "requester", role: "Requester" }, { id: "approver", role: "Approver", dir: "p/appr" }],
        policy: { allowedDomains: ["*.example.test", "localhost:3000"], productionDomains: ["prod.example.test"] },
        browser: { slowMo: 100, maxSessions: 2 },
      },
      "/b",
    );
    expect(cfg.profiles[1]).toEqual({ id: "approver", role: "Approver", dir: "/b/p/appr" });
    expect(cfg.browser.maxSessions).toBe(2);
  });

  it.each([
    [{ server: { host: "0.0.0.0" } }, "server.host"],
    [{ unknownKey: 1 }, "unknownKey"],
    [{ profiles: [{ id: "a" }, { id: "a" }] }, "duplicate profile id"],
    [{ profiles: [{ id: "Bad Id" }] }, "profiles.0.id"],
    [{ policy: { destructiveNamePatterns: ["("] } }, "invalid regular expression"],
    [{ timeouts: { actionMs: 5 } }, "timeouts.actionMs"],
    [{ browser: { channel: "firefox" } }, "browser.channel"],
  ])("rejects invalid config %j", (input, fragment) => {
    expect(() => parseConfig(input, "/b")).toThrow(ConfigError);
    expect(() => parseConfig(input, "/b")).toThrow(fragment);
  });

  it("loads from --config and reports missing or malformed files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "btcfg-"));
    const file = path.join(dir, "c.json");
    fs.writeFileSync(file, JSON.stringify({ artifactRoot: "out" }));
    expect(loadConfig(["--config", file], {}, "/").artifactRoot).toBe(path.join(dir, "out"));
    expect(() => loadConfig(["--config", path.join(dir, "missing.json")], {}, "/")).toThrow("not found");
    fs.writeFileSync(file, "{bad");
    expect(() => loadConfig([], { BROWSER_TESTING_CONFIG: file }, "/")).toThrow("not valid JSON");
    expect(loadConfig([], {}, dir).artifactRoot).toBe(path.join(dir, "test-runs"));
  });
});
