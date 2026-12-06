import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { redact } from "../../security/policy.js";
import { normalizeOrigin } from "./vault.js";

/**
 * Auth definitions (plan 004 §6.2): `<dataDir>/api-auths.json`, by API origin, with no values. A
 * definition with a field that `redact()` changes is refused, so a pasted credential cannot end up
 * on disk; the `env` way names variables from `secretEnv` only.
 */

const envName = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "expected an environment variable name");
const short = z.string().min(1).max(200);
const headerName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/, "expected a header name");

export const ApplySchema = z
  .object({
    header: headerName.optional(),
    query: z.string().min(1).max(100).optional(),
    cookie: z.string().min(1).max(100).optional(),
    /** `Bearer {token}`; `{token}` is the value. */
    format: z.string().max(100).optional(),
  })
  .strict()
  .refine((a) => [a.header, a.query, a.cookie].filter(Boolean).length <= 1, "give one of header, query or cookie");
export type Apply = z.infer<typeof ApplySchema>;

export const EnvWaySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("apiKey"), var: envName }).strict(),
  z.object({ kind: z.literal("bearer"), var: envName }).strict(),
  z.object({ kind: z.literal("basic"), user: short, var: envName }).strict(),
  z
    .object({
      kind: z.literal("clientCredentials"),
      clientId: short,
      var: envName.describe("the client secret"),
      tokenUrl: z.string().url().max(2000),
      scopes: z.array(z.string().min(1).max(200)).max(50).optional(),
      audience: short.optional(),
    })
    .strict(),
]);
export type EnvWay = z.infer<typeof EnvWaySchema>;

export const AUTH_WAYS = ["app-sign-in", "spec-oauth", "swagger", "paste", "env"] as const;

export const AuthDefinitionSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/, "expected a name such as approver"),
    role: short.optional(),
    origin: z.string().url().max(500),
    way: z.enum(AUTH_WAYS),
    schemes: z.array(short).max(20).optional(),
    env: EnvWaySchema.optional(),
    /** Not secret OAuth fields for spec-oauth (§6.3); the flow comes with phase 3. */
    oauth: z.record(z.string(), z.union([z.string().max(2000), z.array(z.string().max(200)).max(50)])).optional(),
    apply: ApplySchema.optional(),
    check: z.object({ specId: short, operationId: short }).strict().optional(),
    /** Time of the last change; set by the store. */
    updatedAt: z.string().optional(),
  })
  .strict()
  .refine((d) => d.way !== "env" || d.env, { message: "the env way needs env", path: ["env"] });
export type AuthDefinition = z.infer<typeof AuthDefinitionSchema>;

export class AuthStoreError extends Error {
  constructor(
    message: string,
    readonly code: "INVALID_AUTH" | "CREDENTIAL_IN_DEFINITION" | "ENV_NOT_ALLOWED" | "UNKNOWN_AUTH",
  ) {
    super(message);
  }
}

/** Paths of string fields that `redact()` changes: they look like a credential. */
/** Field names that hold a credential, whatever the value looks like. */
const CREDENTIAL_NAME = /secret|passw(or)?d|^(access|refresh|id)?_?token$|api_?key|cookie|credential/i;

export function credentialLikeFields(value: unknown, at = ""): string[] {
  if (typeof value === "string") return redact(value) !== value ? [at || "value"] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => credentialLikeFields(v, `${at}[${i}]`));
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([k, v]) => {
      const p = at ? `${at}.${k}` : k;
      return typeof v === "string" && v && CREDENTIAL_NAME.test(k) ? [p] : credentialLikeFields(v, p);
    });
  return [];
}

export class AuthStore {
  private readonly file: string;
  private defs: AuthDefinition[];

  constructor(
    dataDir: string,
    private readonly secretEnv: () => readonly string[],
    private readonly log: (m: string) => void = () => {},
  ) {
    this.file = path.join(dataDir, "api-auths.json");
    this.defs = this.read();
  }

  list(origin?: string): AuthDefinition[] {
    const o = origin ? normalizeOrigin(origin) : undefined;
    return this.defs.filter((d) => !o || d.origin === o).map((d) => structuredClone(d));
  }

  get(origin: string, name: string): AuthDefinition | undefined {
    const o = normalizeOrigin(origin);
    const d = this.defs.find((x) => x.origin === o && x.name === name);
    return d && structuredClone(d);
  }

  /** Validates and saves a definition; one with the same origin and name is replaced. */
  put(input: unknown): AuthDefinition {
    const r = AuthDefinitionSchema.safeParse(input);
    if (!r.success) throw new AuthStoreError(r.error.issues.map((i) => `${i.path.join(".") || "definition"}: ${i.message}`).join("; "), "INVALID_AUTH");
    const def: AuthDefinition = { ...r.data, origin: normalizeOrigin(r.data.origin), updatedAt: new Date().toISOString() };
    const bad = credentialLikeFields({ ...def, updatedAt: undefined });
    if (bad.length) throw new AuthStoreError(`a definition holds no credential; these fields look like one: ${bad.join(", ")}. Use the paste or env way for values.`, "CREDENTIAL_IN_DEFINITION");
    if (def.env && !this.secretEnv().includes(def.env.var)) throw new AuthStoreError(`${def.env.var} is not in secretEnv; the server reads only the variables listed there`, "ENV_NOT_ALLOWED");
    this.defs = [...this.defs.filter((d) => !(d.origin === def.origin && d.name === def.name)), def];
    this.write();
    return structuredClone(def);
  }

  delete(origin: string, name: string): boolean {
    const o = normalizeOrigin(origin);
    const n = this.defs.length;
    this.defs = this.defs.filter((d) => !(d.origin === o && d.name === name));
    if (this.defs.length === n) return false;
    this.write();
    return true;
  }

  private read(): AuthDefinition[] {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log(`api-auths.json not read: ${(e as Error).message}`);
      return [];
    }
    const list = Array.isArray((raw as { auths?: unknown })?.auths) ? (raw as { auths: unknown[] }).auths : [];
    const out: AuthDefinition[] = [];
    for (const d of list) {
      const r = AuthDefinitionSchema.safeParse(d);
      if (r.success && !credentialLikeFields(r.data).length) out.push({ ...r.data, origin: normalizeOrigin(r.data.origin) });
      else this.log("api-auths.json: an invalid definition was skipped");
    }
    return out;
  }

  private write(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, auths: this.defs }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
