import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ProfileLocks, ProfileLockError } from "../../src/server/browser/profileLock.js";

describe("ProfileLocks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "btlock-"));
  const prof = path.join(dir, "profiles", "a");

  it("rejects a second in-process holder and releases cleanly", () => {
    const l = new ProfileLocks();
    l.acquire("a", prof, "s1");
    expect(() => l.acquire("a", prof, "s2")).toThrow(ProfileLockError);
    expect(fs.existsSync(l.lockFile(prof))).toBe(true);
    l.release("a");
    expect(fs.existsSync(l.lockFile(prof))).toBe(false);
    l.acquire("a", prof, "s2");
    expect(l.holder("a")).toBe("s2");
    l.releaseAll();
  });

  it("rejects a lock held by another live process", () => {
    const l = new ProfileLocks();
    fs.writeFileSync(l.lockFile(prof), JSON.stringify({ pid: process.ppid, host: os.hostname(), sessionId: "other", at: "" }));
    expect(() => l.acquire("a", prof, "s1")).toThrow(/another process/);
    fs.rmSync(l.lockFile(prof));
  });

  it("recovers a stale lock left by a dead process", () => {
    const l = new ProfileLocks();
    fs.writeFileSync(l.lockFile(prof), JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), sessionId: "dead", at: "" }));
    l.acquire("a", prof, "s1");
    expect(JSON.parse(fs.readFileSync(l.lockFile(prof), "utf8")).pid).toBe(process.pid);
    l.release("a");
  });
});
