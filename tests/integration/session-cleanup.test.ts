import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { BrowserSessionManager } from "../../src/server/browser/index.js";
import { OperationScheduler } from "../../src/server/execution/index.js";
import { testConfig } from "../helpers/config.js";

function chromeProcessesFor(dir: string): number {
  try {
    return execFileSync("pgrep", ["-f", dir], { encoding: "utf8" }).trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

describe("session cleanup and graceful shutdown", () => {
  it("closing one session leaves the other open; shutdown leaves no Chrome processes or locks", async () => {
    const cfg = testConfig({ profiles: [{ id: "a" }, { id: "b" }] });
    const mgr = new BrowserSessionManager(cfg);
    const scheduler = new OperationScheduler();
    await mgr.open("a", "a");
    await mgr.open("b", "b");
    expect(chromeProcessesFor(cfg.profilesRoot)).toBeGreaterThan(0);
    await mgr.close("a");
    expect((await mgr.info("b")).status).toBe("open");
    await mgr.primaryPage("b").goto("about:blank");

    // In-flight operation settles before cleanup; new work is rejected during shutdown.
    const inflight = scheduler.submit({ id: "op_1", kind: "mutation", label: "slow", timeoutMs: 5000, run: async () => { await mgr.primaryPage("b").waitForTimeout(100); return "done"; } });
    await scheduler.shutdown(5000);
    expect((await inflight).status).toBe("ok");
    await mgr.shutdown();

    await new Promise((r) => setTimeout(r, 300));
    expect(chromeProcessesFor(cfg.profilesRoot)).toBe(0);
    for (const p of cfg.profiles) expect(fs.existsSync(mgr.locks.lockFile(p.dir))).toBe(false);
  });
});
