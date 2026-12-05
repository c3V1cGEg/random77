import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Browser binary for automated tests (decision D6): BT_CHROME_EXECUTABLE, else an already-installed
 * Playwright Chromium in the local cache, else the installed Google Chrome channel. Never downloads.
 */
export function testBrowserOptions(): { executablePath?: string; channel?: string; headless: boolean } {
  const headless = process.env.BT_TEST_HEADLESS === "1" || (!process.env.DISPLAY && process.platform === "linux");
  if (process.env.BT_CHROME_EXECUTABLE) return { executablePath: process.env.BT_CHROME_EXECUTABLE, headless };
  const cache = path.join(os.homedir(), ".cache/ms-playwright");
  if (fs.existsSync(cache)) {
    for (const d of fs.readdirSync(cache).filter((n) => /^chromium-\d+$/.test(n)).sort().reverse()) {
      // Older builds unpack to chrome-linux/, Chrome for Testing builds to chrome-linux64/.
      for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        const exe = path.join(cache, d, sub);
        if (fs.existsSync(exe)) return { executablePath: exe, headless };
      }
    }
  }
  return { channel: "chrome", headless };
}
