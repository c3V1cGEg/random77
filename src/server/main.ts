#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, ConfigError } from "./config/index.js";
import { App, defaultDirs } from "./app.js";
import { loadApproved } from "./knowledge/approved.js";
import { describeKnowledgeStatus } from "./knowledge/status.js";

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
  try {
    await app.start();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE" || code === "EACCES") {
      process.stderr.write(
        code === "EADDRINUSE"
          ? `port ${config.server.port} on ${config.server.host} is already in use: is the application already running? Otherwise set server.port in the configuration (and the URL in .mcp.json).\n`
          : `not allowed to listen on ${config.server.host}:${config.server.port}; choose a port above 1024 in server.port.\n`,
      );
      await app.shutdown().catch(() => {});
      process.exit(2);
    }
    throw e;
  }
  // Concise startup output; diagnostics go to STDERR (§9).
  const configLine = config.configPath
    ? `Configuration:       ${config.configPath}`
    : `Configuration:       none found (no browser-testing.config.json in ${config.baseDir}); using defaults`;
  const knowledge = await loadApproved(config.knowledge).then((k) => describeKnowledgeStatus(k.status), (e: unknown) => `error (${(e as Error).message})`);
  process.stdout.write(
    `${configLine}\nAllowed domains:     ${config.policy.allowedDomains.join(", ")}\nKnowledge base:      ${knowledge}\nBrowser testing UI:  ${app.url}\nMCP endpoint:        ${app.mcpUrl}\nPress Ctrl+C to shut down (closes all browser sessions).\n`,
  );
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
