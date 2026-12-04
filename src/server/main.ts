#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, ConfigError } from "./config/index.js";
import { App, defaultDirs } from "./app.js";

export const APP_NAME = "browser-testing-mcp";
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`${e.message}\n`);
      process.exit(2);
    }
    throw e;
  }
  const app = new App({ config, ...defaultDirs(PACKAGE_ROOT) });
  await app.start();
  // Concise startup output; diagnostics go to STDERR (§9).
  process.stdout.write(`Browser testing UI:  ${app.url}\nMCP endpoint:        ${app.mcpUrl}\nMCP token file:      ${app.mcpTokenFile}\nPress Ctrl+C to shut down (closes all browser sessions).\n`);
  let signals = 0;
  const stop = (sig: string) => {
    if (++signals > 1) process.exit(1);
    app.log(`${sig} received: shutting down`);
    void app.shutdown().then(() => process.exit(0));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e: unknown) => {
    process.stderr.write(`fatal: ${(e as Error).stack ?? String(e)}\n`);
    process.exit(1);
  });
}
