import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig, type AppConfig, type ConfigInput } from "../../src/server/config/index.js";
import { testBrowserOptions } from "./browser.js";

/** Isolated test configuration in a fresh temp directory using the test browser binary. */
export function testConfig(overrides: ConfigInput = {}): AppConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-"));
  const b = testBrowserOptions();
  return parseConfig(
    {
      server: { port: 0 },
      ...overrides,
      browser: { headless: b.headless, ...(b.executablePath ? { executablePath: b.executablePath } : {}), ...overrides.browser },
      policy: { allowedDomains: ["127.0.0.1", "localhost"], ...overrides.policy },
      timeouts: { actionMs: 5000, navigationMs: 10000, ...overrides.timeouts },
    },
    dir,
  );
}
