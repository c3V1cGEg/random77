import { z } from "zod";
import { redact } from "../security/policy.js";

const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "localhost"] as const;
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "use lowercase letters, digits, '-' or '_' (max 32 chars)");
const envName = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "expected an environment variable name");
const tokenUrl = z
  .string()
  .regex(/^https?:\/\/[^\s?#]+$/i, "expected an http(s) URL prefix without query or fragment")
  .refine((v) => {
    try {
      new URL(v);
      return true;
    } catch {
      return false;
    }
  }, "expected an http(s) URL prefix");
const domain = z
  .string()
  .min(1)
  .regex(/^(\*\.)?[a-z0-9.-]+(:\d+)?$/i, "domain must be a host name, optionally prefixed with '*.' and suffixed with ':port'");

export const ProfileConfigSchema = z
  .object({
    id,
    role: z.string().min(1).max(64).optional(),
    dir: z.string().min(1).optional(),
    /** Authorizes the server to reopen this profile's sessions when an interrupted run is attached after a restart. */
    reopenAfterRestart: z.boolean().optional(),
  })
  .strict();

export const ConfigSchema = z
  .object({
    server: z
      .object({
        host: z.enum(LOOPBACK_HOSTS).default("127.0.0.1"),
        port: z.number().int().min(0).max(65535).default(47821),
      })
      .strict()
      .default({ host: "127.0.0.1", port: 47821 }),
    dataDir: z.string().min(1).default(".browser-testing"),
    artifactRoot: z.string().min(1).default("test-runs"),
    browser: z
      .object({
        channel: z.literal("chrome").default("chrome"),
        executablePath: z.string().min(1).optional(),
        headless: z.boolean().default(false),
        slowMo: z.number().int().min(0).max(5000).default(0),
        maxSessions: z.number().int().min(1).max(16).default(4),
        profilesRoot: z.string().min(1).optional(),
        autoFocusOnSwitch: z.boolean().default(false),
        /** Use the platform's native window activation (Windows, macOS) in browser_focus. */
        nativeWindowFocus: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    profiles: z.array(ProfileConfigSchema).default([{ id: "default" }]),
    policy: z
      .object({
        allowedDomains: z.array(domain).default(["localhost", "127.0.0.1"]),
        productionDomains: z.array(domain).default([]),
        allowProductionMutations: z.boolean().default(false),
        destructiveNamePatterns: z.array(z.string().min(1)).default(["\\bdelete\\b", "\\bremove\\b", "\\bpurge\\b", "\\bdestroy\\b"]),
        uploadDir: z.string().min(1).default("test-data/uploads"),
        downloadDir: z.string().min(1).optional(),
      })
      .strict()
      .prefault({}),
    timeouts: z
      .object({
        actionMs: z.number().int().min(100).max(120_000).default(10_000),
        navigationMs: z.number().int().min(100).max(300_000).default(30_000),
        operationMs: z.number().int().min(100).max(600_000).default(60_000),
        waitForResumeMaxMs: z.number().int().min(100).max(600_000).default(25_000),
        attachmentLeaseMs: z.number().int().min(1000).max(3_600_000).default(300_000),
        /** One API request, including its redirects (plan 004 §5.4). */
        apiRequestMs: z.number().int().min(100).max(600_000).default(30_000),
        /** How long a replay waits for a human (paused run, reconciliation) before it ends. */
        humanWaitMs: z.number().int().min(100).max(7 * 86_400_000).default(86_400_000),
      })
      .strict()
      .prefault({}),
    replay: z
      .object({
        /** Environment variables a replay may read for `{ "secret": NAME }` values (RD7). */
        /** Alias of the top-level `secretEnv`; both lists are merged. */
        secretEnv: z.array(envName).max(50).default([]),
        /** Domain of generated email addresses. Use a reserved test domain or one the application under test accepts. */
        emailDomain: domain.default("example.test"),
      })
      .strict()
      .prefault({}),
    /**
     * Environment variables the server may read for `{ "secret": NAME }` values in replays and API
     * requests, and for API auths of the `env` way. Environment variables are fixed when the server
     * starts, so this list is configuration; values are never stored.
     */
    secretEnv: z.array(envName).max(50).default([]),
    /** API testing (plan 004). Specs and auths are not configured: they are found and created at run time. */
    api: z
      .object({
        /** Revisions kept per spec in the local spec store; revisions in use by a run are always kept. */
        specRetention: z.number().int().min(1).max(1000).default(20),
        /**
         * URL prefixes the server may send token requests to (OpenID discovery, code exchange, refresh,
         * client credentials) when the identity provider is not in policy.allowedDomains. Not used for API requests.
         */
        tokenUrls: z.array(tokenUrl).max(50).default([]),
        maxRedirects: z.number().int().min(0).max(10).default(3),
        maxResponseBytes: z.number().int().min(1024).max(100 * 1024 * 1024).default(5 * 1024 * 1024),
        maxRequestsPerMinute: z.number().int().min(1).max(10_000).default(120),
        /** Response headers returned to the agent in addition to the built-in allow-list. */
        returnHeaders: z.array(z.string().regex(/^[A-Za-z0-9-]{1,64}$/, "expected a header name")).max(50).default([]),
        /** Field names treated as sensitive in addition to the built-in names. */
        sensitiveFields: z.array(z.string().min(1).max(64)).max(100).default([]),
        silentSignInMs: z.number().int().min(0).max(60_000).default(5_000),
        signInTimeoutMs: z.number().int().min(10_000).max(3_600_000).default(600_000),
        tls: z
          .object({
            /** A CA certificate file trusted for API requests, for test environments. */
            caFile: z.string().min(1).optional(),
            /** Hosts whose certificates are not checked. Named hosts only; a warning is shown. */
            insecureHosts: z.array(domain).max(20).default([]),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    mcp: z
      .object({
        /**
         * Optional tool groups listed to every agent from the start. The default lists only the core; an
         * agent enables a group with tools_enable. Use "all" for a client that does not refresh its tool
         * list on notifications/tools/list_changed.
         */
        toolsets: z.array(z.enum(["all", "replay", "diagnostics", "input", "windows", "skill", "knowledge", "api"])).default([]),
      })
      .strict()
      .prefault({}),
    knowledge: z
      .object({
        /** The user's clone of the knowledge repository (docs/knowledge-decisions.md KD1). Never created by the server. */
        repoPath: z.string().min(1).optional(),
        remote: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, "expected a remote name").default("origin"),
        /** The protected default branch; detected from <remote>/HEAD when not set. */
        defaultBranch: z.string().regex(/^[A-Za-z0-9._/-]{1,100}$/, "expected a branch name").optional(),
        /** The application ID under applications/ in the knowledge repository. */
        application: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "expected a lower-case application ID").optional(),
      })
      .strict()
      .prefault({}),
    snapshot: z
      .object({ maxChars: z.number().int().min(500).max(200_000).default(6_000) })
      .strict()
      .prefault({}),
    evidence: z
      .object({
        traces: z.boolean().default(false),
        video: z.boolean().default(false),
        maxLogEntries: z.number().int().min(1).max(1000).default(50),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    // A configuration file names secrets; it never holds them.
    const walk = (v: unknown, at: (string | number)[]) => {
      if (typeof v === "string") {
        if (redact(v) !== v) ctx.addIssue({ code: "custom", path: at, message: "looks like a credential value; name an environment variable in secretEnv instead" });
      } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...at, i]));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (k !== "destructiveNamePatterns") walk(x, [...at, k]);
    };
    walk(cfg, []);
    const seen = new Set<string>();
    cfg.profiles.forEach((p, i) => {
      if (seen.has(p.id)) ctx.addIssue({ code: "custom", path: ["profiles", i, "id"], message: `duplicate profile id '${p.id}'` });
      seen.add(p.id);
    });
    for (const [i, p] of cfg.policy.destructiveNamePatterns.entries()) {
      try {
        new RegExp(p, "i");
      } catch {
        ctx.addIssue({ code: "custom", path: ["policy", "destructiveNamePatterns", i], message: "invalid regular expression" });
      }
    }
  });

export type ConfigInput = z.input<typeof ConfigSchema>;
export type RawConfig = z.output<typeof ConfigSchema>;
