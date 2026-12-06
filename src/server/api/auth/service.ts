import { isUrlAllowed, redact, safeUrlForLog, truncate } from "../../security/policy.js";
import { MIN_SECRET_LENGTH, registerSecretValue } from "../../security/index.js";
import type { AppConfig } from "../../config/index.js";
import { AuthStore, type Apply, type AuthDefinition } from "./store.js";
import { allowedClaims, jwtClaims, normalizeOrigin, valueForms, type AuthStatus, type Credential, type Vault } from "./vault.js";
import { subjectOf, type CheckTarget } from "./check.js";

/**
 * Auths at run time (plan 004 §6.2, §6.3): definitions from the store, values from the vault, the
 * `env` way, and how a credential goes into a request. No value leaves this module except into the
 * request the server sends.
 */

export class AuthError extends Error {
  constructor(
    message: string,
    readonly code: "UNKNOWN_AUTH" | "AUTH_REQUIRED" | "TOKEN_URL_NOT_ALLOWED" | "TOKEN_REQUEST_FAILED" | "ENV_MISSING" | "PASTE_NOT_ALLOWED" | "BAD_VALUE" | "NO_CHECK_OPERATION" | "CHECK_FAILED",
    readonly hint?: string,
  ) {
    super(message);
  }
}

/** A security scheme of the spec, as far as applying a credential needs it. */
export interface SchemeInfo {
  type?: string;
  scheme?: string;
  in?: string;
  name?: string;
}

export interface Applied {
  headers: Record<string, string>;
  query: Record<string, string>;
  cookies: Record<string, string>;
}

/** How a credential goes into a request: the definition's `apply`, else its scheme, else the kind. */
export function placement(def: AuthDefinition, kind: Credential["kind"], schemes: Record<string, SchemeInfo> = {}): Required<Pick<Apply, "format">> & Apply {
  if (def.apply && (def.apply.header || def.apply.query || def.apply.cookie)) return { format: def.apply.format ?? (def.apply.header?.toLowerCase() === "authorization" ? (kind === "basic" ? "Basic {token}" : "Bearer {token}") : "{token}"), ...def.apply };
  for (const n of def.schemes ?? []) {
    const s = schemes[n];
    if (!s) continue;
    if (s.type === "apiKey" && s.name) return { format: "{token}", ...(s.in === "query" ? { query: s.name } : s.in === "cookie" ? { cookie: s.name } : { header: s.name }) };
    if (s.type === "http" && /^basic$/i.test(s.scheme ?? "")) return { header: "Authorization", format: "Basic {token}" };
    if (s.type === "http" || s.type === "oauth2" || s.type === "openIdConnect") return { header: "Authorization", format: "Bearer {token}" };
  }
  if (kind === "basic") return { header: "Authorization", format: "Basic {token}" };
  if (kind === "apiKey") return { header: "X-API-Key", format: "{token}" };
  if (kind === "cookie") return { cookie: "session", format: "{token}" };
  return { header: "Authorization", format: "Bearer {token}" };
}

export function applyCredential(def: AuthDefinition, cred: Credential, schemes?: Record<string, SchemeInfo>): Applied {
  const p = placement(def, cred.kind, schemes);
  const raw = cred.kind === "basic" ? Buffer.from(`${cred.user ?? ""}:${cred.value}`, "utf8").toString("base64") : cred.value;
  const v = p.format.includes("{token}") ? p.format.split("{token}").join(raw) : raw;
  const out: Applied = { headers: {}, query: {}, cookies: {} };
  if (p.query) out.query[p.query] = v;
  else if (p.cookie) out.cookies[p.cookie] = v;
  else out.headers[p.header ?? "Authorization"] = v;
  return out;
}

/** The header, query or cookie name an auth sets; the agent may not set it without authProbe. */
export function appliedName(def: AuthDefinition, schemes?: Record<string, SchemeInfo>): { header?: string; query?: string; cookie?: string } {
  const p = placement(def, def.env?.kind === "basic" ? "basic" : def.env?.kind === "apiKey" ? "apiKey" : "bearer", schemes);
  return p.query ? { query: p.query } : p.cookie ? { cookie: p.cookie } : { header: p.header ?? "Authorization" };
}

/** A shorter pasted value is not a usable credential and could not be scrubbed safely. */
const PASTE_MIN_LENGTH = Math.max(8, MIN_SECRET_LENGTH);

/** The kind of a pasted value: from where the definition applies it. */
function pastedKind(def: AuthDefinition): Credential["kind"] {
  if (def.apply?.cookie) return "cookie";
  if (def.apply?.query || (def.apply?.header && def.apply.header.toLowerCase() !== "authorization")) return "apiKey";
  return "bearer";
}

export interface PasteInput {
  value: string;
  kind?: Credential["kind"];
  /** The user name of basic auth. */
  user?: string;
  /** Seconds; a JWT's `exp` is used when not given. */
  expiresIn?: number;
}

/** The result of the last check request of an auth: shown in the panel as `200 · approver01`. */
export interface CheckResult {
  status: number;
  operation: string;
  subject?: string;
  at: string;
}

/** Refresh this long before expiry. */
const REFRESH_MARGIN_MS = 60_000;

export class AuthService {
  readonly store: AuthStore;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly registered = new Set<string>();
  private readonly checks = new Map<string, CheckResult>();

  constructor(
    private readonly config: () => AppConfig,
    readonly vault: Vault,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly log: (m: string) => void = () => {},
  ) {
    const c = config();
    this.store = new AuthStore(c.dataDir, () => this.config().secretEnv, log);
  }

  definition(origin: string, name: string): AuthDefinition {
    const d = this.store.get(origin, name);
    if (!d) {
      const known = this.store.list(origin).map((x) => x.name);
      throw new AuthError(`no auth ${name} for ${normalizeOrigin(origin)}`, "UNKNOWN_AUTH", known.length ? `Auths for this origin: ${known.join(", ")}.` : "Ask the human to create it with api_auth_request.");
    }
    return d;
  }

  status(origin: string, name: string): AuthStatus {
    return this.vault.status(origin, name);
  }

  /** The panel row of an auth: the definition (it has no values), the state and the last check. */
  row(def: AuthDefinition): Record<string, unknown> {
    const check = this.checks.get(`${def.origin} ${def.name}`);
    return { ...def, ...this.vault.status(def.origin, def.name), ...(check ? { check } : {}) };
  }

  /**
   * The `paste` way (§6.3): the human pastes a value that the server keeps in the vault. The value is
   * never returned or logged; errors do not quote it.
   */
  paste(origin: string, name: string, p: PasteInput): AuthStatus {
    const def = this.definition(origin, name);
    if (def.way === "env") throw new AuthError(`auth ${name} uses the env way; its value comes from the environment`, "PASTE_NOT_ALLOWED");
    const kind = p.kind ?? pastedKind(def);
    let value = p.value.trim();
    if (kind === "bearer") value = value.replace(/^bearer\s+/i, "");
    if (value.length < PASTE_MIN_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) throw new AuthError(`the pasted value is not usable: it must have at least ${PASTE_MIN_LENGTH} characters and no control characters`, "BAD_VALUE");
    if (kind === "basic" && !p.user) throw new AuthError("basic auth needs the user name", "BAD_VALUE");
    this.checks.delete(`${def.origin} ${def.name}`);
    const st = this.vault.put(def.origin, def.name, { kind, value, ...(p.user ? { user: p.user } : {}), ...(p.expiresIn ? { expiresAt: Date.now() + p.expiresIn * 1000 } : {}) });
    this.log(`auth ${def.name} for ${def.origin}: value pasted`);
    return st;
  }

  /** Deletes the value from the vault; the definition stays. */
  forget(origin: string, name: string): AuthStatus {
    const def = this.definition(origin, name);
    this.vault.forget(def.origin, def.name);
    this.checks.delete(`${def.origin} ${def.name}`);
    this.log(`auth ${def.name} for ${def.origin}: value forgotten`);
    return this.vault.status(def.origin, def.name);
  }

  /**
   * Sends the check request with the auth's credential (§6.3). A 401 or 403 makes the auth `failed`.
   * The response body is used only for the subject from its allowed fields.
   */
  async test(origin: string, name: string, target: CheckTarget | undefined, send: (url: string, headers: Record<string, string>) => Promise<{ status: number; body: string }>): Promise<CheckResult> {
    const { def, cred } = await this.credential(origin, name);
    if (!target) throw new AuthError(`no check operation for auth ${name}`, "NO_CHECK_OPERATION", "Give the auth a check operation: a GET that needs authentication and has no required parameters.");
    const applied = applyCredential(def, cred, target.schemes);
    const u = new URL(target.url);
    for (const [k, v] of Object.entries(applied.query)) u.searchParams.set(k, v);
    const headers = { ...applied.headers };
    const cookies = Object.entries(applied.cookies).map(([k, v]) => `${k}=${v}`);
    if (cookies.length) headers.Cookie = cookies.join("; ");
    let res: { status: number; body: string };
    try {
      res = await send(u.toString(), headers);
    } catch (e) {
      throw new AuthError(`check request of auth ${name} failed: ${truncate(redact((e as Error).message), 200)}`, "CHECK_FAILED");
    }
    const subject = res.status < 300 ? subjectOf(allowedClaims(jwtClaims(cred.value)), res.body) : undefined;
    const result: CheckResult = { status: res.status, operation: target.operation, ...(subject && redact(subject) === subject ? { subject } : {}), at: new Date().toISOString() };
    this.checks.set(`${def.origin} ${def.name}`, result);
    if (res.status === 401 || res.status === 403) this.vault.mark(def.origin, def.name, "failed", `check answered ${res.status}`);
    this.log(`auth ${def.name} for ${def.origin}: check ${target.operation} answered ${res.status}`);
    return result;
  }

  /** The run's auths: one row per definition of the origins, with state and allowed claims. */
  statusOf(origins: readonly string[]): Record<string, unknown>[] {
    const seen = new Set<string>();
    const out: Record<string, unknown>[] = [];
    for (const o of origins) {
      let origin: string;
      try {
        origin = normalizeOrigin(o);
      } catch {
        continue;
      }
      if (seen.has(origin)) continue;
      seen.add(origin);
      for (const d of this.store.list(origin)) out.push({ name: d.name, origin, ...(d.role ? { role: d.role } : {}), way: d.way, ...(d.schemes?.length ? { schemes: d.schemes } : {}), ...this.vault.status(origin, d.name) });
    }
    return out;
  }

  /** The token endpoints of all auths: their responses are credentials as a whole (§6.6, 2). */
  tokenUrls(): string[] {
    return this.store.list().flatMap((d) => [d.env?.kind === "clientCredentials" ? d.env.tokenUrl : undefined, typeof d.oauth?.tokenUrl === "string" ? d.oauth.tokenUrl : undefined].filter((x): x is string => !!x));
  }

  /** Names of the origin's auths that satisfy one of the security schemes. */
  satisfying(origin: string, security: readonly string[]): string[] {
    if (!security.length) return [];
    return this.store
      .list(origin)
      .filter((d) => d.schemes?.some((s) => security.includes(s)))
      .map((d) => d.name);
  }

  /**
   * A usable credential: the vault's, refreshed or acquired with the `env` way when needed. Other
   * ways need the human: `AUTH_REQUIRED`.
   */
  async credential(origin: string, name: string): Promise<{ def: AuthDefinition; cred: Credential }> {
    const def = this.definition(origin, name);
    const left = this.vault.expiresIn(origin, name);
    let cred = this.vault.credential(origin, name);
    if (def.way === "env" && (!cred || (left !== undefined && left < REFRESH_MARGIN_MS))) {
      await this.acquireOnce(def);
      cred = this.vault.credential(origin, name);
    }
    if (!cred) {
      const st = this.vault.status(origin, name).state;
      throw new AuthError(`auth ${name} is ${st}`, "AUTH_REQUIRED", "Ask the human to authenticate it with api_auth_request; do not try to get the credential yourself.");
    }
    return { def, cred };
  }

  /** Runs the env way once at a time per auth. */
  private acquireOnce(def: AuthDefinition): Promise<void> {
    const k = `${def.origin} ${def.name}`;
    let p = this.pending.get(k);
    if (!p) {
      p = this.acquireEnv(def).finally(() => this.pending.delete(k));
      this.pending.set(k, p);
    }
    return p;
  }

  async acquireEnv(def: AuthDefinition): Promise<void> {
    const e = def.env;
    if (!e) throw new AuthError(`auth ${def.name} has no env settings`, "AUTH_REQUIRED");
    const c = this.config();
    if (!c.secretEnv.includes(e.var)) throw new AuthError(`${e.var} is not in secretEnv`, "ENV_MISSING", "The human can add it to secretEnv in the configuration.");
    const value = this.env[e.var];
    if (!value) {
      this.vault.mark(def.origin, def.name, "failed", `${e.var} is not set`);
      throw new AuthError(`the environment variable ${e.var} of auth ${def.name} is not set`, "ENV_MISSING", "The human must set it before the server starts.");
    }
    if (e.kind === "apiKey" || e.kind === "bearer") {
      this.vault.put(def.origin, def.name, { kind: e.kind, value });
      return;
    }
    if (e.kind === "basic") {
      this.vault.put(def.origin, def.name, { kind: "basic", user: e.user, value });
      return;
    }
    // The client secret stays scrubbed for the life of the process, like a replay secret.
    if (!this.registered.has(value) && value.length >= MIN_SECRET_LENGTH) {
      this.registered.add(value);
      for (const f of valueForms(value)) registerSecretValue(f);
    }
    // Client credentials: the token request goes only to an allowed token URL.
    if (!tokenUrlAllowed(e.tokenUrl, c)) {
      this.vault.mark(def.origin, def.name, "failed", "token URL not allowed");
      throw new AuthError(`token URL not allowed: ${safeUrlForLog(e.tokenUrl)}`, "TOKEN_URL_NOT_ALLOWED", "The human can add it to api.tokenUrls or policy.allowedDomains.");
    }
    this.vault.mark(def.origin, def.name, "acquiring");
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: e.clientId, client_secret: value });
    if (e.scopes?.length) form.set("scope", e.scopes.join(" "));
    if (e.audience) form.set("audience", e.audience);
    let res: Response;
    try {
      res = await fetch(e.tokenUrl, { method: "POST", body: form, headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(c.timeouts.apiRequestMs) });
    } catch (err) {
      this.vault.mark(def.origin, def.name, "failed", "token request failed");
      throw new AuthError(`token request of auth ${def.name} failed: ${truncate(redact((err as Error).message), 200)}`, "TOKEN_REQUEST_FAILED");
    }
    const text = await res.text().catch(() => "");
    let body: { access_token?: unknown; expires_in?: unknown; scope?: unknown; refresh_token?: unknown } = {};
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    if (!res.ok || typeof body.access_token !== "string") {
      // The body of a token endpoint is never shown: it may hold a credential.
      this.vault.mark(def.origin, def.name, "failed", `token endpoint answered ${res.status}`);
      throw new AuthError(`token request of auth ${def.name}: HTTP ${res.status}${res.ok ? " without access_token" : ""}`, "TOKEN_REQUEST_FAILED", "Ask the human to check the client settings.");
    }
    const expiresIn = typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in);
    this.vault.put(def.origin, def.name, {
      kind: "bearer",
      value: body.access_token,
      ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
      ...(typeof body.scope === "string" ? { scope: body.scope } : e.scopes?.length ? { scope: e.scopes.join(" ") } : {}),
      ...(typeof body.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}),
    });
    this.log(`auth ${def.name} for ${def.origin}: token acquired with client credentials`);
  }
}

/** A token URL must be in policy.allowedDomains or start with an `api.tokenUrls` prefix. */
export function tokenUrlAllowed(url: string, c: AppConfig): boolean {
  return isUrlAllowed(url, c.policy.allowedDomains) || c.api.tokenUrls.some((p) => url === p || url.startsWith(p.endsWith("/") ? p : `${p}/`) || url.startsWith(`${p}?`));
}
