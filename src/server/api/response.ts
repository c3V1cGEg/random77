import { redact, safeUrlForLog, truncate } from "../security/policy.js";

/**
 * The compact response the agent gets (plan 004 §5.5, §6.6): allow-listed headers, credential
 * header names only, a summarized or selected body. Values pass through `redact()`, and fields with
 * sensitive names are replaced; the full filter with schema marks and the vault comes with the
 * credential boundary.
 */

const ALLOWED_HEADERS = new Set(["content-type", "content-length", "location", "etag", "last-modified", "cache-control", "retry-after", "allow", "link", "x-request-id", "x-correlation-id"]);
const CREDENTIAL_HEADERS = new Set(["set-cookie", "authorization", "www-authenticate", "cookie", "proxy-authorization", "proxy-authenticate", "authentication-info", "proxy-authentication-info"]);

export const SENSITIVE_FIELDS = ["access_token", "refresh_token", "id_token", "token", "session", "sessionid", "cookie", "code", "password", "passwd", "secret", "client_secret", "api_key", "apikey", "private_key", "authorization"];

/** `accessToken`, `Access-Token` and `access token` become `access_token`. */
const norm = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[-\s.]/g, "_");
/** Without separators, so `session_id` matches `sessionid` and `api_key` matches `apikey`. */
const compact = (k: string) => k.replace(/_/g, "");

/** Too generic to match as a suffix: `error_code`, `next_page_token` are not credentials. */
const EXACT_ONLY = new Set(["code", "token", "session", "cookie"]);

/** A sensitive name, or one that ends with one: `x_api_key`, `user_password`, `oauth_client_secret`. */
export function isSensitiveField(name: string, extra: readonly string[] = []): boolean {
  const n = norm(name);
  const c = compact(n);
  return SENSITIVE_FIELDS.some((f) => n === f || c === compact(f) || (!EXACT_ONLY.has(f) && n.endsWith(`_${f}`))) || extra.some((e) => compact(norm(e)) === c);
}

export interface FilteredHeaders {
  headers: Record<string, string>;
  /** Credential headers removed, with a count: "set-cookie (2)". */
  credentials: string[];
  /** Other headers, by name only. */
  other: string[];
}

export function filterHeaders(headers: Record<string, string>, returnHeaders: readonly string[] = []): FilteredHeaders {
  const extra = new Set(returnHeaders.map((h) => h.toLowerCase()));
  const out: FilteredHeaders = { headers: {}, credentials: [], other: [] };
  for (const [k0, v] of Object.entries(headers)) {
    const k = k0.toLowerCase();
    if (CREDENTIAL_HEADERS.has(k) || k.startsWith("proxy-")) {
      const n = k === "set-cookie" ? v.split("\n").length : 1;
      out.credentials.push(n > 1 ? `${k} (${n})` : k);
      continue;
    }
    if (ALLOWED_HEADERS.has(k) || k.startsWith("ratelimit-") || k.startsWith("x-ratelimit-") || extra.has(k)) {
      out.headers[k] = k === "location" ? safeLocation(v) : k === "link" ? v.replace(/<([^>]*)>/g, (_m, u: string) => `<${safeLocation(u)}>`) : truncate(redact(v), 300);
    } else out.other.push(k);
  }
  return out;
}

/** A Location value without its query values; a relative value stays relative. */
function safeLocation(v: string): string {
  if (/^https?:\/\//i.test(v)) return safeUrlForLog(v);
  const [p, q] = v.split("?");
  return q ? `${p}?…` : v;
}

/** Replaces sensitive fields and redacts every string. `removed` collects the field names. */
export function redactBody(value: unknown, extra: readonly string[] = [], removed?: Set<string>): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactBody(v, extra, removed));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveField(k, extra) && v !== null && v !== undefined && v !== "") {
        out[k] = "[REDACTED]";
        removed?.add(k);
      } else out[k] = redactBody(v, extra, removed);
    }
    return out;
  }
  return value;
}

/** Objects and arrays deeper than `depth` levels, and arrays longer than `maxItems`, are summarized. */
export function summarizeBody(value: unknown, depth = 2, maxItems = 10, maxString = 300): unknown {
  const walk = (v: unknown, level: number): unknown => {
    if (typeof v === "string") return truncate(v, maxString);
    if (Array.isArray(v)) {
      if (level >= depth) return `[${v.length} items]`;
      const items = v.slice(0, maxItems).map((x) => walk(x, level + 1));
      return v.length > maxItems ? [...items, `… ${v.length - maxItems} more`] : items;
    }
    if (v && typeof v === "object") {
      const keys = Object.keys(v);
      if (level >= depth) return `{${keys.length} fields}`;
      const out: Record<string, unknown> = {};
      for (const k of keys.slice(0, 50)) out[k] = walk((v as Record<string, unknown>)[k], level + 1);
      if (keys.length > 50) out["…"] = `${keys.length - 50} more fields`;
      return out;
    }
    return v;
  };
  return walk(value, 0);
}

/** Splits a JSON pointer (`/items/0/sku`) or a simple path (`items[0].sku`, `items.0.sku`) into segments. */
export function pathSegments(p: string): string[] {
  if (p === "" || p === "/") return [];
  if (p.startsWith("/")) return p.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  return p
    .replace(/\[(\d+|"[^"]*"|'[^']*')\]/g, (_m, k: string) => `.${k.replace(/^["']|["']$/g, "")}`)
    .split(".")
    .filter((s) => s !== "");
}

export function getPath(value: unknown, p: string): { found: boolean; value?: unknown } {
  let cur: unknown = value;
  for (const s of pathSegments(p)) {
    if (Array.isArray(cur)) {
      const i = s === "-1" ? cur.length - 1 : Number(s);
      if (!/^-?\d+$/.test(s) || i < 0 || i >= cur.length) return { found: false };
      cur = cur[i];
    } else if (cur && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, s)) cur = (cur as Record<string, unknown>)[s];
    else return { found: false };
  }
  return { found: true, value: cur };
}

/** The parts of a body named by `select`; each part is summarized one level deeper than the whole body. */
export function selectBody(value: unknown, paths: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of paths) {
    const r = getPath(value, p);
    out[p] = r.found ? summarizeBody(r.value, 3, 20) : "(not found)";
  }
  return out;
}

export function isJsonContentType(ct: string | undefined): boolean {
  return !!ct && /^application\/(.+\+)?json\b|^text\/json\b/i.test(ct.split(";")[0]!.trim());
}

export function isTextContentType(ct: string | undefined): boolean {
  return !!ct && /^text\/|^application\/(.+\+)?(xml|x-www-form-urlencoded|javascript|yaml|x-yaml)\b/i.test(ct.split(";")[0]!.trim());
}
