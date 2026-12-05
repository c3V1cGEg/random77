import { z } from "zod";

const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "localhost"] as const;
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "use lowercase letters, digits, '-' or '_' (max 32 chars)");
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
        /** How long a replay waits for a human (paused run, reconciliation) before it ends. */
        humanWaitMs: z.number().int().min(100).max(7 * 86_400_000).default(86_400_000),
      })
      .strict()
      .prefault({}),
    replay: z
      .object({
        /** Environment variables a replay may read for `{ "secret": NAME }` values (RD7). */
        secretEnv: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "expected an environment variable name")).max(50).default([]),
        /** Domain of generated email addresses. Use a reserved test domain or one the application under test accepts. */
        emailDomain: domain.default("example.test"),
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
        toolsets: z.array(z.enum(["all", "replay", "diagnostics", "input", "windows", "skill", "knowledge"])).default([]),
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
