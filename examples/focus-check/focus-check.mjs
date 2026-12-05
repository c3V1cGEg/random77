#!/usr/bin/env node
// Manual verification of native window focus on an ordinary Windows or macOS computer.
//
//   npm run build
//   node examples/focus-check/focus-check.mjs            # asks after each step what you see
//   node examples/focus-check/focus-check.mjs --auto     # no questions (smoke test)
//
// Opens two visible Chrome sessions with separate temporary profiles, then runs the focus steps
// below through the server's own session manager and adapter. After each step it records what the
// adapter reported and, unless --auto, whether the right window really came to the front.
// Results are written to focus-check-<platform>-<time>.json in the current directory.
// Environment: BT_CHROME=<path> to use a Chrome binary instead of the installed Chrome channel.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { parseConfig } = await import(path.join(root, "dist/server/config/index.js"));
const { BrowserSessionManager } = await import(path.join(root, "dist/server/browser/index.js"));

const auto = process.argv.includes("--auto");
const rl = auto ? undefined : readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = async (q) => (auto ? "skipped" : ((await rl.question(`${q} [y/n/text] `)).trim() || "no answer"));
const pause = async (q) => (auto ? undefined : rl.question(`${q} Press Enter when done. `));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-focus-"));
const config = parseConfig(
  {
    browser: { headless: false, ...(process.env.BT_CHROME ? { executablePath: process.env.BT_CHROME } : {}) },
    profiles: [{ id: "alpha" }, { id: "beta" }],
  },
  dir,
);
const mgr = new BrowserSessionManager(config, { log: (m) => console.error(`[server] ${m}`) });
const page = (name, color) => `data:text/html,<title>Focus check ${name}</title><body style="background:${color};font:48px sans-serif"><h1>${name.toUpperCase()}</h1>`;
const results = [];

async function step(name, sessionId, question) {
  const t0 = Date.now();
  const r = await mgr.focus(sessionId);
  const ms = Date.now() - t0;
  console.log(`\n${name}: page ${r.page}, window ${r.native.state}${r.native.detail ? ` (${r.native.detail})` : ""}, ${ms} ms`);
  const seen = await ask(question);
  results.push({ step: name, sessionId, page: r.page, window: r.native.state, detail: r.native.detail, ms, seen });
}

try {
  await mgr.open("alpha", "alpha", page("alpha", "%23cde"));
  await mgr.open("beta", "beta", page("beta", "%23fdc"));
  await step("focus alpha", "alpha", "Is the blue ALPHA window in front?");
  await step("focus beta", "beta", "Is the orange BETA window in front?");

  await pause("Click another application (e.g. this terminal) so that no Chrome window is in front.");
  await step("from another application", "alpha", "Did ALPHA come to the front (or did its taskbar/Dock icon flash)?");

  await pause("Minimize the BETA window.");
  await step("minimized window", "beta", "Was BETA restored and brought to the front?");

  // Same page title in both sessions: identity must come from the profile, not the title.
  for (const id of ["alpha", "beta"]) await mgr.primaryPage(id).evaluate(() => (document.title = "Same title"));
  await step("identical titles", "alpha", "Is ALPHA (blue) in front, not BETA?");

  // A popup window in alpha: the primary page's window must be chosen.
  await mgr.primaryPage("alpha").evaluate(() => window.open("about:blank", "_blank", "popup,width=400,height=300"));
  await new Promise((r) => setTimeout(r, 1500));
  await step("session with a popup window", "alpha", "Is the main ALPHA window (not the small popup) in front?");
} finally {
  const out = path.resolve(`focus-check-${process.platform}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const env = { platform: process.platform, release: os.release(), arch: process.arch, node: process.version, adapter: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "none" };
  fs.writeFileSync(out, JSON.stringify({ env, results }, null, 2));
  console.log(`\nResults written to ${out}`);
  rl?.close();
  await mgr.shutdown();
  fs.rmSync(dir, { recursive: true, force: true });
}
