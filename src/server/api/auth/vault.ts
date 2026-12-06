import { MIN_SECRET_LENGTH, registerSecretValue } from "../../security/index.js";

/**
 * The credential vault (plan 004 §6.1, §6.6, §6.7, D-A3). Values exist only in this process: they are
 * never written to disk and never returned to the agent. Each value is registered for scrubbing with
 * its base64, base64url and URL-encoded forms, so a filter defect cannot pass it on. After a restart
 * the vault is empty and every auth is `missing`.
 */

export type AuthState = "missing" | "acquiring" | "valid" | "expired" | "failed";

export interface Credential {
  kind: "bearer" | "apiKey" | "basic" | "cookie";
  /** The token, API key, password or cookie value. */
  value: string;
  /** The user name of basic auth. */
  user?: string;
  /** Epoch ms; from the JWT `exp` when not given. */
  expiresAt?: number;
  refreshToken?: string;
  scope?: string;
  /** A run-scoped credential is removed when that run stops. */
  runId?: string;
}

/** The claims that may be shown: subject and roles (§6.4, 6). */
export const ALLOWED_CLAIMS = ["sub", "preferred_username", "email", "roles", "groups", "scope"] as const;

export interface AuthStatus {
  state: AuthState;
  expiresAt?: string;
  scope?: string;
  claims?: Record<string, unknown>;
  error?: string;
}

/** The claims of a JWT, without checking the signature; undefined when it is not a JWT. */
export function jwtClaims(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const c = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return c && typeof c === "object" && !Array.isArray(c) ? c : undefined;
  } catch {
    return undefined;
  }
}

export function allowedClaims(claims: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!claims) return undefined;
  const out: Record<string, unknown> = {};
  for (const k of ALLOWED_CLAIMS) if (claims[k] !== undefined) out[k] = claims[k];
  return Object.keys(out).length ? out : undefined;
}

/** The value and the forms it takes in headers, URLs and bodies. */
export function valueForms(value: string): string[] {
  const b = Buffer.from(value, "utf8");
  return [...new Set([value, b.toString("base64"), b.toString("base64").replace(/=+$/, ""), b.toString("base64url"), encodeURIComponent(value)])].filter((f) => f.length >= MIN_SECRET_LENGTH);
}

export class VaultError extends Error {}

interface Entry {
  cred: Credential;
  release: () => void;
}

const key = (origin: string, name: string) => `${normalizeOrigin(origin)} ${name}`;

export function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin.toLowerCase();
  } catch {
    throw new VaultError(`not an origin: ${origin.slice(0, 100)}`);
  }
}

function register(values: (string | undefined)[]): () => void {
  const releases = values.flatMap((v) => (v ? valueForms(v).map((f) => registerSecretValue(f)) : []));
  return () => releases.forEach((r) => r());
}

export class Vault {
  private readonly creds = new Map<string, Entry>();
  private readonly states = new Map<string, { state: "acquiring" | "failed"; error?: string }>();
  private readonly sealed = new Map<string, Map<string, Entry>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Stores a credential; a value it replaces is released. */
  put(origin: string, name: string, cred: Credential): AuthStatus {
    if (cred.value.length < MIN_SECRET_LENGTH) throw new VaultError(`a credential shorter than ${MIN_SECRET_LENGTH} characters cannot be protected`);
    const k = key(origin, name);
    const expiresAt = cred.expiresAt ?? expOf(cred.value);
    const basic = cred.kind === "basic" && cred.user !== undefined ? `${cred.user}:${cred.value}` : undefined;
    const release = register([cred.value, cred.refreshToken, basic]);
    this.creds.get(k)?.release();
    this.creds.set(k, { cred: { ...cred, ...(expiresAt ? { expiresAt } : {}) }, release });
    this.states.delete(k);
    return this.status(origin, name);
  }

  /** `acquiring` while a way runs, `failed` after a failed sign-in or check; `failed` drops the value. */
  mark(origin: string, name: string, state: "acquiring" | "failed", error?: string): void {
    const k = key(origin, name);
    if (state === "failed") this.drop(k);
    this.states.set(k, { state, ...(error ? { error } : {}) });
  }

  /** The credential to apply; undefined when missing, failed or expired. Server use only. */
  credential(origin: string, name: string): Credential | undefined {
    const e = this.creds.get(key(origin, name));
    return e && !this.expired(e.cred) ? e.cred : undefined;
  }

  /** What may be shown: state, expiry, scope and the allowed claims. Never a value. */
  status(origin: string, name: string): AuthStatus {
    const k = key(origin, name);
    const s = this.states.get(k);
    const e = this.creds.get(k);
    if (!e) return s ? { state: s.state, ...(s.error ? { error: s.error } : {}) } : { state: "missing" };
    const c = e.cred;
    return {
      state: s?.state ?? (this.expired(c) ? "expired" : "valid"),
      ...(c.expiresAt ? { expiresAt: new Date(c.expiresAt).toISOString() } : {}),
      ...(c.scope ? { scope: c.scope } : {}),
      ...(allowedClaims(jwtClaims(c.value)) ? { claims: allowedClaims(jwtClaims(c.value)) } : {}),
    };
  }

  /** Milliseconds until expiry; undefined when the credential has none. */
  expiresIn(origin: string, name: string): number | undefined {
    const e = this.creds.get(key(origin, name));
    return e?.cred.expiresAt === undefined ? undefined : e.cred.expiresAt - this.now();
  }

  /** Deletes the value; the definition stays in the auth store. */
  forget(origin: string, name: string): boolean {
    const k = key(origin, name);
    this.states.delete(k);
    return this.drop(k);
  }

  /** A sensitive captured value (§6.7): the agent sees the name only. */
  seal(runId: string, name: string, value: string): { name: string; sealed: true } {
    if (value.length < MIN_SECRET_LENGTH) throw new VaultError(`a sealed value shorter than ${MIN_SECRET_LENGTH} characters cannot be protected`);
    const vars = this.sealed.get(runId) ?? new Map<string, Entry>();
    vars.get(name)?.release();
    vars.set(name, { cred: { kind: "bearer", value, runId }, release: register([value]) });
    this.sealed.set(runId, vars);
    return { name, sealed: true };
  }

  sealedValue(runId: string, name: string): string | undefined {
    return this.sealed.get(runId)?.get(name)?.cred.value;
  }

  isSealed(runId: string, name: string): boolean {
    return !!this.sealed.get(runId)?.has(name);
  }

  sealedNames(runId: string): string[] {
    return [...(this.sealed.get(runId)?.keys() ?? [])];
  }

  /** At stop (§5.6): the run's sealed variables and run-scoped credentials go. */
  endRun(runId: string): void {
    for (const e of this.sealed.get(runId)?.values() ?? []) e.release();
    this.sealed.delete(runId);
    for (const [k, e] of this.creds) if (e.cred.runId === runId) this.drop(k);
  }

  /** At shutdown, and for tests. */
  clear(): void {
    for (const k of [...this.creds.keys()]) this.drop(k);
    for (const r of [...this.sealed.keys()]) this.endRun(r);
    this.states.clear();
  }

  private expired(c: Credential): boolean {
    return c.expiresAt !== undefined && c.expiresAt <= this.now();
  }

  private drop(k: string): boolean {
    const e = this.creds.get(k);
    if (!e) return false;
    e.release();
    this.creds.delete(k);
    return true;
  }
}

function expOf(token: string): number | undefined {
  const exp = jwtClaims(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : undefined;
}
