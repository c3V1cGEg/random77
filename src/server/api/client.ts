import fs from "node:fs";
import tls from "node:tls";
import type { APIRequestContext, APIResponse } from "playwright";
import { request as pwRequest } from "playwright";
import type { AppConfig } from "../config/index.js";
import { isDestructiveName, isProductionUrl, isUrlAllowed, safeUrlForLog } from "../security/policy.js";

/**
 * Sends one HTTP request for API testing (plan 004 §5): the URL policy on every redirect hop, the
 * production and destructive rules, the token request rule, TLS options, a timeout, the response
 * size limit, a rate limit per run, and network error codes. One call is one request; redirects are
 * part of it. An HTTP status is not an error.
 */

export type ApiClientErrorCode = "POLICY" | "PRODUCTION" | "DESTRUCTIVE" | "RATE_LIMIT" | "TOO_MANY_REDIRECTS" | "BAD_REQUEST" | "TIMEOUT" | "NETWORK" | "TLS" | "DNS" | "REFUSED";

export class ApiClientError extends Error {
  constructor(
    message: string,
    readonly code: ApiClientErrorCode,
    /** True when the request may have reached the server (its effect is unknown). */
    readonly sent = false,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
  /** A refusal before anything was sent, by a rule of the server. */
  get blocked(): boolean {
    return this.code === "POLICY" || this.code === "PRODUCTION" || this.code === "DESTRUCTIVE" || this.code === "RATE_LIMIT";
  }
}

export type ApiBody =
  | { json: unknown }
  | { form: Record<string, string | number | boolean> }
  | { multipart: Record<string, string | number | boolean | { name: string; mimeType: string; buffer: Buffer }> }
  | { text: string; contentType?: string };

export interface ApiRequestInput {
  method: string;
  /** Absolute URL, with the query. */
  url: string;
  headers?: Record<string, string>;
  body?: ApiBody;
  /** "token": a server-side request to an identity provider; allowed by `api.tokenUrls` as well. */
  purpose?: "api" | "token";
  /** operationId or path, checked against `policy.destructiveNamePatterns` on production hosts. */
  operationName?: string;
  runId?: string;
  timeoutMs?: number;
  /** A request context to send with (a signed-in browser session); default: the client's own. */
  context?: APIRequestContext;
}

export interface ApiRedirect {
  status: number;
  /** Safe for logs. */
  url: string;
}

export interface ApiResponseData {
  status: number;
  statusText: string;
  /** Lower-case names; repeated headers joined with ", " (set-cookie with "\n"). */
  headers: Record<string, string>;
  body: Buffer;
  /** The body was larger than `api.maxResponseBytes`; only the first part (or nothing) was read. */
  truncated: boolean;
  /** Size from Content-Length, or the bytes read. */
  bytes: number;
  url: string;
  redirects: ApiRedirect[];
  ms: number;
  requestBytes: number;
}

export const isMutationMethod = (method: string) => !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());

/** Builds a URL from a base URL, a path template, path parameters and a query. Path values are encoded. */
export function buildUrl(baseUrl: string, pathTemplate: string, pathParams: Record<string, string | number | boolean> = {}, query: Record<string, unknown> = {}): string {
  const missing: string[] = [];
  const p = pathTemplate.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    const v = pathParams[name];
    if (v === undefined) {
      missing.push(name);
      return "";
    }
    return encodeURIComponent(String(v));
  });
  if (missing.length) throw new ApiClientError(`missing path parameter(s): ${missing.join(", ")}`, "BAD_REQUEST");
  const base = baseUrl.replace(/\/+$/, "");
  const u = new URL(/^https?:\/\//i.test(p) ? p : base + (p.startsWith("/") ? p : `/${p}`));
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const x of v) u.searchParams.append(k, String(x));
    else u.searchParams.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  return u.toString();
}

/** True when a token request may go to this URL: an allowed domain, or a prefix in `api.tokenUrls`. */
export function isTokenUrlAllowed(url: string, allowedDomains: readonly string[], tokenUrls: readonly string[]): boolean {
  if (url !== "about:blank" && isUrlAllowed(url, allowedDomains)) return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return tokenUrls.some((raw) => {
    let p: URL;
    try {
      p = new URL(raw);
    } catch {
      return false;
    }
    // Same origin, and the path starts with the prefix path at a segment boundary.
    if (p.origin !== u.origin) return false;
    const base = p.pathname.replace(/\/+$/, "");
    return u.pathname === base || u.pathname.startsWith(`${base}/`);
  });
}

function classifyNetworkError(e: unknown, timeoutMs: number): ApiClientError {
  const msg = (e as Error)?.message ?? String(e);
  if (/timeout|timed out|ETIMEDOUT/i.test(msg)) return new ApiClientError(`no response within ${timeoutMs} ms`, "TIMEOUT", true);
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg)) return new ApiClientError("the host name could not be resolved", "DNS");
  if (/ECONNREFUSED/i.test(msg)) return new ApiClientError("the connection was refused", "REFUSED");
  if (/certificate|SSL|TLS|self[- ]signed|CERT_|ERR_TLS|UNABLE_TO_VERIFY/i.test(msg)) return new ApiClientError(`TLS error: ${msg.split("\n")[0]!.slice(0, 200)}`, "TLS");
  // A reset or a hang-up after the request was written: the server may have acted on it.
  const sent = /ECONNRESET|socket hang up|EPIPE/i.test(msg);
  return new ApiClientError(`network error: ${msg.split("\n")[0]!.slice(0, 200)}`, "NETWORK", sent);
}

function headersOf(res: APIResponse): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { name, value } of res.headersArray()) {
    const k = name.toLowerCase();
    out[k] = out[k] === undefined ? value : `${out[k]}${k === "set-cookie" ? "\n" : ", "}${value}`;
  }
  return out;
}

function bodyBytes(body: ApiBody | undefined): number {
  if (!body) return 0;
  if ("json" in body) return Buffer.byteLength(JSON.stringify(body.json) ?? "");
  if ("text" in body) return Buffer.byteLength(body.text);
  if ("form" in body) return Buffer.byteLength(new URLSearchParams(Object.entries(body.form).map(([k, v]) => [k, String(v)])).toString());
  return Object.values(body.multipart).reduce<number>((n, v) => n + (typeof v === "object" ? v.buffer.length : String(v).length), 0);
}

/** "purgeOrders", "purge_orders", "/orders/purge" → words, so `\bpurge\b` matches identifiers too. */
const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\-/.{}]+/g, " ");

const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization"];

export class ApiClient {
  private own?: Promise<APIRequestContext>;
  private readonly recent = new Map<string, number[]>();
  private caLoaded = false;

  constructor(private readonly config: () => AppConfig) {}

  private context(): Promise<APIRequestContext> {
    this.loadCa();
    // No stored data; cookies a response sets stay in this context only.
    this.own ??= pwRequest.newContext({ ignoreHTTPSErrors: false });
    return this.own;
  }

  /** Adds `api.tls.caFile` to the trusted CAs once (test environments). */
  private loadCa(): void {
    const file = this.config().api.tls.caFile;
    if (!file || this.caLoaded) return;
    this.caLoaded = true;
    const pem = fs.readFileSync(file, "utf8");
    tls.setDefaultCACertificates([...tls.getCACertificates("default"), ...tls.getCACertificates("extra"), pem]);
  }

  async dispose(): Promise<void> {
    const c = this.own;
    this.own = undefined;
    if (c) await (await c).dispose().catch(() => {});
  }

  forgetRun(runId: string): void {
    this.recent.delete(runId);
  }

  /** Counts a request against `api.maxRequestsPerMinute` of the run; throws RATE_LIMIT when over it. */
  private takeRate(runId: string | undefined): void {
    if (!runId) return;
    const now = Date.now();
    const list = (this.recent.get(runId) ?? []).filter((t) => t > now - 60_000);
    const max = this.config().api.maxRequestsPerMinute;
    if (list.length >= max) {
      this.recent.set(runId, list);
      const wait = Math.ceil((list[0]! + 60_000 - now) / 1000);
      throw new ApiClientError(`more than ${max} API requests in a minute for this run; wait ${wait} s`, "RATE_LIMIT");
    }
    list.push(now);
    this.recent.set(runId, list);
  }

  /** Checks a URL for a hop of this request; throws a refusal. */
  checkUrl(url: string, input: Pick<ApiRequestInput, "method" | "purpose" | "operationName">): void {
    const cfg = this.config();
    const { allowedDomains, productionDomains, allowProductionMutations, destructiveNamePatterns } = cfg.policy;
    if (!/^https?:\/\//i.test(url)) throw new ApiClientError(`only http and https URLs are allowed: ${safeUrlForLog(url)}`, "POLICY");
    if (input.purpose === "token") {
      if (!isTokenUrlAllowed(url, allowedDomains, cfg.api.tokenUrls)) throw new ApiClientError(`token URL not allowed by policy.allowedDomains or api.tokenUrls: ${safeUrlForLog(url)}`, "POLICY");
    } else if (!isUrlAllowed(url, allowedDomains)) {
      const tokenOnly = isTokenUrlAllowed(url, [], cfg.api.tokenUrls);
      throw new ApiClientError(`URL not allowed by policy.allowedDomains: ${safeUrlForLog(url)}${tokenOnly ? " (api.tokenUrls allows token requests only)" : ""}`, "POLICY");
    }
    if (input.purpose !== "token" && isProductionUrl(url, productionDomains)) {
      const method = input.method.toUpperCase();
      const name = input.operationName ?? new URL(url).pathname;
      if (method === "DELETE" || isDestructiveName(name, destructiveNamePatterns) || isDestructiveName(words(name), destructiveNamePatterns)) throw new ApiClientError(`a destructive request is never sent to a production host: ${method} ${safeUrlForLog(url)}`, "DESTRUCTIVE");
      if (isMutationMethod(method) && !allowProductionMutations) throw new ApiClientError(`a ${method} request to a production host needs policy.allowProductionMutations`, "PRODUCTION");
    }
  }

  async send(input: ApiRequestInput): Promise<ApiResponseData> {
    const cfg = this.config();
    const timeoutMs = input.timeoutMs ?? cfg.timeouts.apiRequestMs;
    let method = input.method.toUpperCase();
    if (!/^[A-Z]{3,10}$/.test(method)) throw new ApiClientError(`invalid method ${input.method}`, "BAD_REQUEST");
    this.checkUrl(input.url, { ...input, method });
    this.takeRate(input.runId);
    const ctx = input.context ?? (await this.context());
    const insecure = cfg.api.tls.insecureHosts;
    let url = input.url;
    let body = input.body;
    let headers: Record<string, string> = { ...(input.headers ?? {}) };
    const redirects: ApiRedirect[] = [];
    const started = Date.now();
    const deadline = started + timeoutMs;
    for (let hop = 0; ; hop++) {
      const host = new URL(url).hostname.toLowerCase();
      const left = deadline - Date.now();
      if (left <= 0) throw new ApiClientError(`no response within ${timeoutMs} ms`, "TIMEOUT", true);
      let res: APIResponse;
      try {
        res = await ctx.fetch(url, {
          method,
          headers: body && "json" in body ? { "content-type": "application/json", ...headers } : body && "text" in body && body.contentType ? { "content-type": body.contentType, ...headers } : headers,
          ...(body ? ("json" in body ? { data: JSON.stringify(body.json) } : "text" in body ? { data: body.text } : "form" in body ? { form: body.form } : { multipart: body.multipart }) : {}),
          maxRedirects: 0,
          maxRetries: 0,
          failOnStatusCode: false,
          timeout: left,
          ignoreHTTPSErrors: insecure.some((h) => h.toLowerCase() === host),
        });
      } catch (e) {
        throw classifyNetworkError(e, timeoutMs);
      }
      const hdrs = headersOf(res);
      const loc = hdrs["location"];
      if (res.status() >= 300 && res.status() < 400 && res.status() !== 304 && loc) {
        await res.dispose().catch(() => {});
        if (hop >= cfg.api.maxRedirects) throw new ApiClientError(`more than ${cfg.api.maxRedirects} redirects`, "TOO_MANY_REDIRECTS", true);
        const next = new URL(loc, url).toString();
        redirects.push({ status: res.status(), url: safeUrlForLog(next) });
        // 303, and 301/302 after a POST, continue as GET without a body.
        if (res.status() === 303 || ((res.status() === 301 || res.status() === 302) && method === "POST")) {
          method = method === "HEAD" ? "HEAD" : "GET";
          body = undefined;
        }
        // Credentials never follow a redirect to another origin.
        if (new URL(next).origin !== new URL(url).origin) headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !CREDENTIAL_HEADERS.includes(k.toLowerCase())));
        try {
          this.checkUrl(next, { ...input, method });
        } catch (e) {
          // The first hop was sent: a refused redirect target is a refusal after a sent request.
          throw new ApiClientError((e as Error).message, (e as ApiClientError).code ?? "POLICY", true);
        }
        url = next;
        continue;
      }
      const max = cfg.api.maxResponseBytes;
      const declared = Number(hdrs["content-length"]);
      let buf: Buffer;
      let truncated = false;
      let bytes: number;
      if (Number.isFinite(declared) && declared > max) {
        buf = Buffer.alloc(0);
        truncated = true;
        bytes = declared;
      } else {
        try {
          buf = method === "HEAD" ? Buffer.alloc(0) : await res.body();
        } catch (e) {
          throw classifyNetworkError(e, timeoutMs);
        }
        bytes = buf.length;
        if (buf.length > max) {
          buf = buf.subarray(0, max);
          truncated = true;
        }
      }
      await res.dispose().catch(() => {});
      return { status: res.status(), statusText: res.statusText(), headers: hdrs, body: buf, truncated, bytes, url, redirects, ms: Date.now() - started, requestBytes: bodyBytes(input.body) };
    }
  }
}
