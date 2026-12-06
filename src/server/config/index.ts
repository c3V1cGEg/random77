import fs from "node:fs";
import path from "node:path";
import { ConfigSchema, type RawConfig } from "./schema.js";

export { ConfigSchema } from "./schema.js";
export type { ConfigInput, RawConfig } from "./schema.js";

export interface ResolvedProfile {
  id: string;
  role?: string;
  dir: string;
  /** The server may reopen this profile's sessions for an interrupted run after a restart. */
  reopenAfterRestart?: boolean;
}

/** Validated configuration with all paths resolved to absolute paths. */
export interface AppConfig extends Omit<RawConfig, "profiles"> {
  baseDir: string;
  configPath?: string;
  profiles: ResolvedProfile[];
  profilesRoot: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Validates an already-parsed config object; relative paths resolve against baseDir. */
export function parseConfig(input: unknown, baseDir: string, configPath?: string): AppConfig {
  const result = ConfigSchema.safeParse(input ?? {});
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`);
    throw new ConfigError(`Invalid configuration${configPath ? ` in ${configPath}` : ""}:\n${lines.join("\n")}`);
  }
  const raw = result.data;
  const abs = (p: string) => path.resolve(baseDir, p);
  const dataDir = abs(raw.dataDir);
  const profilesRoot = raw.browser.profilesRoot ? abs(raw.browser.profilesRoot) : path.join(dataDir, "profiles");
  return {
    ...raw,
    baseDir,
    ...(configPath ? { configPath } : {}),
    dataDir,
    artifactRoot: abs(raw.artifactRoot),
    knowledge: { ...raw.knowledge, ...(raw.knowledge.repoPath ? { repoPath: abs(raw.knowledge.repoPath) } : {}) },
    profilesRoot,
    browser: { ...raw.browser, ...(raw.browser.executablePath ? { executablePath: abs(raw.browser.executablePath) } : {}) },
    policy: {
      ...raw.policy,
      uploadDir: abs(raw.policy.uploadDir),
      ...(raw.policy.downloadDir ? { downloadDir: abs(raw.policy.downloadDir) } : {}),
    },
    // `replay.secretEnv` is an alias of `secretEnv`: both read the merged list.
    secretEnv: [...new Set([...raw.secretEnv, ...raw.replay.secretEnv])],
    replay: { ...raw.replay, secretEnv: [...new Set([...raw.secretEnv, ...raw.replay.secretEnv])] },
    api: { ...raw.api, tls: { ...raw.api.tls, ...(raw.api.tls.caFile ? { caFile: abs(raw.api.tls.caFile) } : {}) } },
    profiles: raw.profiles.map((p) => ({
      id: p.id,
      ...(p.role ? { role: p.role } : {}),
      ...(p.reopenAfterRestart ? { reopenAfterRestart: true } : {}),
      dir: p.dir ? abs(p.dir) : path.join(profilesRoot, p.id),
    })),
  };
}

/**
 * Loads configuration from --config <path>, BROWSER_TESTING_CONFIG, or ./browser-testing.config.json.
 * A missing default file yields defaults; a missing explicitly named file is an error.
 */
export function loadConfig(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): AppConfig {
  const flag = argv.indexOf("--config");
  const explicit = flag >= 0 ? argv[flag + 1] : env.BROWSER_TESTING_CONFIG;
  if (flag >= 0 && !explicit) throw new ConfigError("--config requires a file path");
  const file = path.resolve(cwd, explicit ?? "browser-testing.config.json");
  if (!fs.existsSync(file)) {
    if (explicit) throw new ConfigError(`Configuration file not found: ${file}`);
    return parseConfig({}, cwd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new ConfigError(`Configuration file ${file} is not valid JSON: ${(e as Error).message}`);
  }
  return parseConfig(parsed, path.dirname(file), file);
}
