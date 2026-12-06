import fs from "node:fs";
import path from "node:path";
import { redact } from "../security/policy.js";
import { isJsonContentType, isSensitiveField, isTextContentType, redactBody } from "./response.js";

/**
 * The evidence file of one API request (plan 004 §8.2, §8.3): the request and the response as the
 * console shows them. Every header and body is there, but credentials are masked: credential headers,
 * header names that name a credential, sensitive body fields and query values, and values that
 * `redact()` recognizes. The agent can read run files through the UI API, so nothing here is in clear.
 */

export const MASK = "••••";
const CREDENTIAL_HEADER = /token|key|secret|auth|session|cookie|csrf/i;
const MAX_TEXT = 256 * 1024;

/** Masks credential headers; keeps the auth scheme and the cookie names. */
export function maskHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase();
    if (name === "set-cookie" || name === "cookie")
      out[k] = v
        .split(name === "cookie" ? /;\s*/ : /\n/)
        .map((c) => `${c.split("=")[0]!.trim()}=${MASK}`)
        .join(name === "cookie" ? "; " : "\n");
    else if (/authorization|authenticat/.test(name)) out[k] = /^\s*(\S+)\s+\S/.test(v) ? `${v.trim().split(/\s+/)[0]} ${MASK}` : MASK;
    else if (CREDENTIAL_HEADER.test(name)) out[k] = MASK;
    else out[k] = redact(v);
  }
  return out;
}

/** The URL with its query; values of sensitive query names are masked, the others pass `redact()`. */
export function maskUrl(raw: string, extra: readonly string[] = []): string {
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
    }
    const parts: string[] = [];
    for (const [k, v] of u.searchParams) parts.push(`${encodeURIComponent(k)}=${isSensitiveField(k, extra) || CREDENTIAL_HEADER.test(k) ? MASK : encodeURIComponent(redact(v))}`);
    return `${u.origin}${u.pathname}${parts.length ? `?${parts.join("&")}` : ""}`;
  } catch {
    return redact(raw.slice(0, 2000));
  }
}

/** A body for the evidence: JSON redacted by field, text redacted, binary as its size. */
export function evidenceBody(body: Buffer | string | unknown, contentType: string | undefined, extra: readonly string[] = []): unknown {
  if (body === undefined || body === null) return undefined;
  if (!Buffer.isBuffer(body) && typeof body !== "string") return redactBody(body, extra);
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  if (!buf.length) return undefined;
  const text = buf.toString("utf8");
  if (isJsonContentType(contentType) || (!contentType && /^\s*[[{]/.test(text))) {
    try {
      return redactBody(JSON.parse(text), extra);
    } catch {
      /* not JSON after all: kept as text */
    }
  }
  if (isTextContentType(contentType) || isJsonContentType(contentType) || (!contentType && !/[\u0000-\u0008]/.test(text))) {
    const t = redact(text);
    return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}… (${buf.length} bytes)` : t;
  }
  return `[${contentType ?? "binary"} ${buf.length} bytes]`;
}

export interface ApiEvidence {
  request: { method: string; url: string; headers: Record<string, string>; body?: unknown; bytes: number };
  response: { status: number; statusText: string; headers: Record<string, string>; body?: unknown; bytes: number; truncated?: boolean; url: string };
  redirects: { status: number; url: string }[];
  timing: { start: string; ms: number };
  spec?: { id: string; revision: string; operationId?: string };
}

/** Writes `api/<seq>-<name>.json` in the run folder; returns the path relative to it. */
export function writeApiEvidence(runDir: string, seq: number, name: string, evidence: ApiEvidence): string {
  const dir = path.join(runDir, "api");
  fs.mkdirSync(dir, { recursive: true });
  const safe = name.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "request";
  const rel = path.posix.join("api", `${String(seq).padStart(4, "0")}-${safe}.json`);
  fs.writeFileSync(path.join(runDir, rel), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  return rel;
}
