import { scrubSecrets } from "./secrets.js";
import fs from "node:fs";
import path from "node:path";

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyError";
  }
}

function hostMatches(pattern: string, host: string, port: string): boolean {
  const [patHost, patPort] = pattern.toLowerCase().split(":") as [string, string | undefined];
  if (patPort !== undefined && patPort !== port) return false;
  if (patHost.startsWith("*.")) {
    const suffix = patHost.slice(1); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === patHost;
}

function parseHttpUrl(raw: string): URL | undefined {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u : undefined;
  } catch {
    return undefined;
  }
}

function urlPort(u: URL): string {
  return u.port || (u.protocol === "https:" ? "443" : "80");
}

/** True when the URL is http(s) and its host matches an allowed domain pattern. about:blank is always allowed. */
export function isUrlAllowed(raw: string, allowedDomains: readonly string[]): boolean {
  if (raw === "about:blank") return true;
  const u = parseHttpUrl(raw);
  if (!u) return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return allowedDomains.some((d) => hostMatches(d, host, urlPort(u)));
}

export function assertUrlAllowed(raw: string, allowedDomains: readonly string[]): void {
  if (isUrlAllowed(raw, allowedDomains)) return;
  const u = parseHttpUrl(raw);
  const host = u ? ` (host "${u.hostname}" matches no entry; entries match exactly, "*.example.com" matches subdomains)` : "";
  throw new PolicyError(`URL not allowed by policy.allowedDomains: ${safeUrlForLog(raw)}${host}`);
}

export function isProductionUrl(raw: string, productionDomains: readonly string[]): boolean {
  const u = parseHttpUrl(raw);
  if (!u) return false;
  return productionDomains.some((d) => hostMatches(d, u.hostname.toLowerCase(), urlPort(u)));
}

/** Strips query and fragment, which may contain tokens. */
export function safeUrlForLog(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? "?…" : ""}`;
  } catch {
    return redact(raw.slice(0, 200));
  }
}

export function isDestructiveName(name: string | undefined, patterns: readonly string[]): boolean {
  if (!name) return false;
  return patterns.some((p) => new RegExp(p, "i").test(name));
}

/**
 * Resolves a relative path inside root. Rejects absolute paths, traversal and symlink escapes.
 * When mustExist is false the parent directory must still resolve inside root.
 */
export function confinePath(root: string, requested: string, opts: { mustExist?: boolean } = {}): string {
  if (!requested || path.isAbsolute(requested) || /^[a-zA-Z]:/.test(requested)) throw new PolicyError("absolute paths are not allowed");
  if (requested.split(/[\\/]/).includes("..")) throw new PolicyError("path traversal is not allowed");
  const rootReal = fs.realpathSync(root);
  const candidate = path.resolve(rootReal, requested);
  const inside = (p: string) => p === rootReal || p.startsWith(rootReal + path.sep);
  if (!inside(candidate)) throw new PolicyError("path escapes the approved directory");
  if (fs.existsSync(candidate)) {
    const real = fs.realpathSync(candidate);
    if (!inside(real)) throw new PolicyError("symbolic link escapes the approved directory");
    return real;
  }
  if (opts.mustExist !== false) throw new PolicyError(`file not found in approved directory: ${requested}`);
  const parentReal = fs.realpathSync(path.dirname(candidate));
  if (!inside(parentReal)) throw new PolicyError("symbolic link escapes the approved directory");
  return path.join(parentReal, path.basename(candidate));
}

const REDACTIONS: [RegExp, string][] = [
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "[REDACTED_JWT]"],
  [/\b(github_pat|ghp|gho|ghs|xox[abp]|sk|pk|AKIA)[_-]?[A-Za-z0-9_]{12,}/g, "[REDACTED_KEY]"],
  [/((?:pass(?:word)?|pwd|secret|token|api[_-]?key|access[_-]?key|session(?:id)?|auth(?:orization)?|cookie|set-cookie|sid|jwt|code)\s*["']?\s*[:=]\s*["']?)([^\s"'&;,}]+)/gi, "$1[REDACTED]"],
];

/** Best-effort redaction of credentials and tokens from free text before persistence or display. */
export function redact(text: string): string {
  let out = scrubSecrets(text);
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}
