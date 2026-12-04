import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export class ProfileLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileLockError";
  }
}

interface LockInfo {
  pid: number;
  host: string;
  sessionId: string;
  at: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Prevents two browser contexts from using the same persistent profile (§4, §8): an in-process
 * registry plus an exclusive on-disk lock file next to the profile directory. Stale locks from a
 * crashed process on this host are recovered automatically.
 */
export class ProfileLocks {
  private held = new Map<string, { sessionId: string; file: string }>();

  lockFile(profileDir: string): string {
    return `${path.resolve(profileDir)}.lock`;
  }

  holder(profileId: string): string | undefined {
    return this.held.get(profileId)?.sessionId;
  }

  acquire(profileId: string, profileDir: string, sessionId: string): void {
    const inProc = this.held.get(profileId);
    if (inProc) throw new ProfileLockError(`profile '${profileId}' is already in use by session '${inProc.sessionId}'`);
    const file = this.lockFile(profileDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const info: LockInfo = { pid: process.pid, host: os.hostname(), sessionId, at: new Date().toISOString() };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(file, JSON.stringify(info), { flag: "wx", mode: 0o600 });
        this.held.set(profileId, { sessionId, file });
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        let existing: LockInfo | undefined;
        try {
          existing = JSON.parse(fs.readFileSync(file, "utf8")) as LockInfo;
        } catch {
          existing = undefined;
        }
        const stale = !existing || (existing.host === os.hostname() && !pidAlive(existing.pid));
        if (!stale) throw new ProfileLockError(`profile '${profileId}' is locked by another process (pid ${existing!.pid}, session '${existing!.sessionId}')`);
        fs.rmSync(file, { force: true });
      }
    }
    throw new ProfileLockError(`could not acquire lock for profile '${profileId}'`);
  }

  release(profileId: string): void {
    const h = this.held.get(profileId);
    if (!h) return;
    this.held.delete(profileId);
    try {
      const cur = JSON.parse(fs.readFileSync(h.file, "utf8")) as LockInfo;
      if (cur.pid === process.pid) fs.rmSync(h.file, { force: true });
    } catch {
      /* already gone */
    }
  }

  releaseAll(): void {
    for (const id of [...this.held.keys()]) this.release(id);
  }
}
