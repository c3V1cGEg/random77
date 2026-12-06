import { redact, truncate } from "../security/policy.js";
import { isObject, resolvePointer, type Json, type JsonObject } from "./spec/loader.js";
import { valueForms } from "./auth/vault.js";
import { filterHeaders, isJsonContentType, isSensitiveField, isTextContentType, type FilteredHeaders } from "./response.js";

/**
 * The egress filter (plan 004 §6.6). Every response goes through it before anything is stored or
 * returned: (1) the header allow-list, (2) body fields by schema mark and by name, and the whole body
 * of a token endpoint, (3) every string through `redact()`, which also removes the registered vault
 * values, (4) non-JSON bodies redacted and shortened, binary bodies as type and size. The final check
 * in `toCallResult()` comes after it.
 */

export const REDACTED = "[REDACTED]";
export const TOKEN_ENDPOINT_BODY = { credentials: REDACTED } as const;

export interface FilterOptions {
  /** `api.sensitiveFields`. */
  sensitiveFields?: readonly string[];
  /** `api.returnHeaders`. */
  returnHeaders?: readonly string[];
  /** The spec document and the schema of this body, for `format: password`, `writeOnly`, `x-sensitive`. */
  schema?: { document: JsonObject; node: Json | undefined };
  /** The response is from the token endpoint of an auth: the whole body is a credential. */
  tokenEndpoint?: boolean;
  /**
   * Sensitive values the agent sent in this request (§6.5): removed, with their encoded forms, from
   * this response only. They are not registered for the process, so a short test value such as
   * `1234` does not damage other text.
   */
  scrub?: readonly string[];
}

/** Replaces the given values and their base64 and URL-encoded forms; values shorter than 3 characters are left. */
export function localScrubber(values: readonly string[] = []): (s: string) => string {
  const forms = [...new Set(values.filter((v) => v.length >= 3).flatMap((v) => [v, ...valueForms(v)]))].sort((a, b) => b.length - a.length);
  if (!forms.length) return (s) => s;
  return (s) => {
    let out = s;
    for (const f of forms) if (out.includes(f)) out = out.split(f).join(REDACTED);
    return out;
  };
}

const deref = (doc: JsonObject, node: Json | undefined): Json | undefined => {
  let cur = node;
  for (let i = 0; i < 10 && isObject(cur) && typeof cur.$ref === "string" && cur.$ref.startsWith("#"); i++) cur = resolvePointer(doc, cur.$ref.slice(1));
  return cur;
};

const marked = (s: JsonObject) => s.format === "password" || s.writeOnly === true || s["x-sensitive"] === true;

/** The schemas that apply to a value: the node, and its allOf, oneOf and anyOf parts. */
function parts(doc: JsonObject, node: Json | undefined, depth = 0): JsonObject[] {
  const s = deref(doc, node);
  if (!isObject(s) || depth > 8) return [];
  const out = [s];
  for (const k of ["allOf", "oneOf", "anyOf"] as const) {
    const list = s[k];
    if (Array.isArray(list)) for (const x of list) out.push(...parts(doc, x, depth + 1));
  }
  return out;
}

/** JSON pointers of the values in `value` that the schema marks sensitive. */
export function schemaSensitivePaths(doc: JsonObject, schema: Json | undefined, value: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (node: Json | undefined, v: unknown, at: string, depth: number) => {
    if (depth > 32) return;
    const ps = parts(doc, node);
    if (!ps.length) return;
    if (ps.some(marked)) {
      out.add(at);
      return;
    }
    if (Array.isArray(v)) {
      const items = ps.map((p) => p.items).filter((x) => x !== undefined) as Json[];
      v.forEach((x, i) => items.forEach((it) => walk(it, x, `${at}/${i}`, depth + 1)));
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        const key = `${at}/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`;
        let found = false;
        for (const p of ps) {
          if (isObject(p.properties) && p.properties[k] !== undefined) {
            found = true;
            walk(p.properties[k], x, key, depth + 1);
          }
        }
        if (!found) for (const p of ps) if (isObject(p.additionalProperties)) walk(p.additionalProperties, x, key, depth + 1);
      }
    }
  };
  walk(schema, value, "", 0);
  return out;
}

/**
 * A JSON body with sensitive fields replaced and every string redacted. `removed` collects the
 * pointers of the replaced fields (names for the agent's `credentials` list).
 */
export function filterJson(value: unknown, opts: FilterOptions = {}, removed?: Set<string>): unknown {
  if (opts.tokenEndpoint) {
    removed?.add("(token endpoint)");
    return { ...TOKEN_ENDPOINT_BODY };
  }
  const marks = opts.schema ? schemaSensitivePaths(opts.schema.document, opts.schema.node, value) : new Set<string>();
  const extra = opts.sensitiveFields ?? [];
  const scrub = localScrubber(opts.scrub);
  const walk = (v: unknown, at: string, name: string | undefined): unknown => {
    if (at && (marks.has(at) || (name !== undefined && isSensitiveField(name, extra))) && v !== null && v !== undefined && v !== "") {
      removed?.add(at.slice(1).replace(/\//g, "."));
      return REDACTED;
    }
    if (typeof v === "string") return redact(scrub(v));
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${at}/${i}`, undefined));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, `${at}/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`, k);
      return out;
    }
    return v;
  };
  return walk(value, "", undefined);
}

export type FilteredBody = { kind: "json"; value: unknown } | { kind: "text"; value: string } | { kind: "binary"; value: string } | { kind: "empty" };

/** Any body: JSON by field, text redacted and shortened, binary as type and size. */
export function filterBody(body: Buffer, contentType: string | undefined, opts: FilterOptions & { maxText?: number } = {}, removed?: Set<string>): FilteredBody {
  if (!body.length) return { kind: "empty" };
  if (opts.tokenEndpoint) return { kind: "json", value: filterJson(undefined, opts, removed) };
  const text = body.toString("utf8");
  if (isJsonContentType(contentType) || (!contentType && /^\s*[[{]/.test(text))) {
    try {
      return { kind: "json", value: filterJson(JSON.parse(text), opts, removed) };
    } catch {
      /* not JSON after all */
    }
  }
  if (isTextContentType(contentType) || isJsonContentType(contentType) || (!contentType && !/[\u0000-\u0008]/.test(text))) return { kind: "text", value: truncate(redact(localScrubber(opts.scrub)(text)), opts.maxText ?? 1000) };
  return { kind: "binary", value: `[${contentType ?? "binary"} ${body.length} bytes]` };
}

/** Headers by the allow-list (§6.6, 1). */
export function filterResponseHeaders(headers: Record<string, string>, opts: FilterOptions = {}): FilteredHeaders {
  return filterHeaders(headers, opts.returnHeaders ?? []);
}

/** Whether a URL is a token endpoint: the same URL without query and fragment. */
export function isTokenEndpoint(url: string, tokenUrls: readonly string[]): boolean {
  const strip = (u: string) => {
    try {
      const x = new URL(u);
      return `${x.origin}${x.pathname}`.replace(/\/+$/, "");
    } catch {
      return u;
    }
  };
  const s = strip(url);
  return tokenUrls.some((t) => strip(t) === s);
}
