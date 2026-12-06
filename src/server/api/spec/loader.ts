import { parse as parseYaml } from "yaml";
import { isUrlAllowed, safeUrlForLog } from "../../security/policy.js";
import { convertSwagger2 } from "./swagger2.js";

/**
 * Reads OpenAPI 3.0 and 3.1 and Swagger 2.0 documents (plan 004 §4.1). External `$ref` targets are
 * inlined; a remote target must be on an allowed host. References inside the root document stay
 * references, and a reference that would repeat itself (a cycle) is kept as it is. Swagger 2.0 is
 * converted to OpenAPI 3.0 after the references are resolved.
 */

export type SpecFormat = "openapi-3.0" | "openapi-3.1" | "swagger-2.0";

export type SpecErrorCode = "NOT_A_SPEC" | "PARSE_ERROR" | "REF_NOT_ALLOWED" | "REF_NOT_FOUND" | "TOO_LARGE";

export class SpecError extends Error {
  constructor(
    message: string,
    readonly code: SpecErrorCode,
  ) {
    super(message);
    this.name = "SpecError";
  }
}

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };

export interface LoadedSpec {
  /** The document as OpenAPI 3.x, with external references inlined. */
  document: JsonObject;
  /** The document as it was read (before conversion). */
  original: JsonObject;
  format: SpecFormat;
  /** `info.version`, when the document has one. */
  version?: string;
  title?: string;
  warnings: string[];
}

export interface LoadOptions {
  /** Where the document came from: an http(s) URL or a file: URL. Relative references resolve against it. */
  sourceUrl?: string;
  allowedDomains: readonly string[];
  /** Reads another document for an external reference. The URL is absolute and already checked against the policy. */
  fetchText?: (url: string) => Promise<string>;
  /** Largest document read, in characters. */
  maxChars?: number;
  /** Most external documents read for one spec. */
  maxDocuments?: number;
}

const DEFAULT_MAX_CHARS = 20 * 1024 * 1024;

/** Parses JSON or YAML text. YAML aliases are limited, so a small document cannot expand to a huge one. */
export function parseSpecText(text: string, maxChars = DEFAULT_MAX_CHARS): Json {
  if (text.length > maxChars) throw new SpecError(`the document is larger than ${maxChars} characters`, "TOO_LARGE");
  const t = text.replace(/^﻿/, "").trimStart();
  try {
    if (t.startsWith("{") || t.startsWith("[")) return JSON.parse(t) as Json;
    return parseYaml(t, { maxAliasCount: 100, prettyErrors: false }) as Json;
  } catch (e) {
    throw new SpecError(`the document is not valid JSON or YAML: ${(e as Error).message.split("\n")[0]}`, "PARSE_ERROR");
  }
}

export function detectFormat(doc: Json): SpecFormat | undefined {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  if (typeof doc.openapi === "string") {
    if (doc.openapi.startsWith("3.0")) return "openapi-3.0";
    if (doc.openapi.startsWith("3.1")) return "openapi-3.1";
    return undefined;
  }
  if (doc.swagger === "2.0" || doc.swagger === 2) return "swagger-2.0";
  return undefined;
}

export function isObject(v: unknown): v is JsonObject {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Reads a JSON pointer (`/components/schemas/Order`) in a document. */
export function resolvePointer(doc: Json, pointer: string): Json | undefined {
  if (pointer === "" || pointer === "/") return doc;
  if (!pointer.startsWith("/")) return undefined;
  let cur: Json | undefined = doc;
  for (const raw of pointer.slice(1).split("/")) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(cur)) cur = cur[Number(key)];
    else if (isObject(cur)) cur = Object.prototype.hasOwnProperty.call(cur, key) ? cur[key] : undefined;
    else return undefined;
    if (cur === undefined) return undefined;
  }
  return cur;
}

const ROOT = "root:";

export async function loadSpec(text: string, opts: LoadOptions): Promise<LoadedSpec> {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const parsed = parseSpecText(text, maxChars);
  const format = detectFormat(parsed);
  if (!format || !isObject(parsed)) throw new SpecError("the document is not an OpenAPI 3.0, 3.1 or Swagger 2.0 document (no 'openapi' or 'swagger' field)", "NOT_A_SPEC");
  const warnings: string[] = [];
  const docs = new Map<string, Json>([[ROOT, parsed]]);
  const maxDocuments = opts.maxDocuments ?? 50;

  const baseOf = (docKey: string) => (docKey === ROOT ? opts.sourceUrl : docKey);

  const absolute = (ref: string, docKey: string): { doc: string; pointer: string } => {
    const hash = ref.indexOf("#");
    const target = hash < 0 ? ref : ref.slice(0, hash);
    const pointer = hash < 0 ? "" : ref.slice(hash + 1);
    if (!target) return { doc: docKey, pointer };
    const base = baseOf(docKey);
    let url: URL;
    try {
      url = base ? new URL(target, base) : new URL(target);
    } catch {
      throw new SpecError(`the reference ${ref} cannot be resolved without a source URL`, "REF_NOT_FOUND");
    }
    url.hash = "";
    const s = url.toString();
    if (opts.sourceUrl && s === new URL(opts.sourceUrl).toString()) return { doc: ROOT, pointer };
    return { doc: s, pointer };
  };

  const load = async (docKey: string): Promise<Json> => {
    const have = docs.get(docKey);
    if (have !== undefined) return have;
    const u = new URL(docKey);
    if (u.protocol === "http:" || u.protocol === "https:") {
      if (!isUrlAllowed(docKey, opts.allowedDomains))
        throw new SpecError(`the reference to ${safeUrlForLog(docKey)} is refused: the host is not in policy.allowedDomains`, "REF_NOT_ALLOWED");
    } else if (u.protocol !== "file:") throw new SpecError(`the reference to ${safeUrlForLog(docKey)} is refused: only http(s) and files are read`, "REF_NOT_ALLOWED");
    if (opts.sourceUrl && u.protocol === "file:" && !opts.sourceUrl.startsWith("file:"))
      throw new SpecError("a spec from a URL cannot refer to a local file", "REF_NOT_ALLOWED");
    if (!opts.fetchText) throw new SpecError(`the external reference ${safeUrlForLog(docKey)} cannot be read here`, "REF_NOT_FOUND");
    if (docs.size > maxDocuments) throw new SpecError(`the spec refers to more than ${maxDocuments} documents`, "TOO_LARGE");
    let body: string;
    try {
      body = await opts.fetchText(docKey);
    } catch (e) {
      if (e instanceof SpecError) throw e;
      throw new SpecError(`the referenced document ${safeUrlForLog(docKey)} cannot be read: ${(e as Error).message}`, "REF_NOT_FOUND");
    }
    const d = parseSpecText(body, maxChars);
    docs.set(docKey, d);
    return d;
  };

  /**
   * Walks a value of document `docKey`. A reference inside the root document to the root document
   * stays as it is. Any other reference is replaced by its (walked) target. `stack` holds the
   * references being inlined, to keep cycles as references.
   */
  const walk = async (node: Json, docKey: string, stack: string[]): Promise<Json> => {
    if (Array.isArray(node)) {
      const out: Json[] = [];
      for (const v of node) out.push(await walk(v, docKey, stack));
      return out;
    }
    if (!isObject(node)) return node;
    if (typeof node.$ref === "string") {
      const ref = node.$ref;
      const abs = absolute(ref, docKey);
      if (abs.doc === ROOT && docKey === ROOT) {
        if (resolvePointer(parsed, abs.pointer) === undefined) warnings.push(`unresolved reference ${ref}`);
        return node;
      }
      const key = `${abs.doc}#${abs.pointer}`;
      if (stack.includes(key)) {
        warnings.push(`cyclic reference kept: ${abs.doc === ROOT ? "" : safeUrlForLog(abs.doc)}#${abs.pointer}`);
        return abs.doc === ROOT ? { $ref: `#${abs.pointer}` } : node;
      }
      const d = await load(abs.doc);
      const target = resolvePointer(d, abs.pointer);
      if (target === undefined) throw new SpecError(`the reference ${ref} points to nothing`, "REF_NOT_FOUND");
      // A target in the root document stays a reference from the root's point of view.
      if (abs.doc === ROOT) return { $ref: `#${abs.pointer}` };
      return walk(target, abs.doc, [...stack, key]);
    }
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(node)) out[k] = await walk(v, docKey, stack);
    return out;
  };

  const resolved = (await walk(parsed, ROOT, [])) as JsonObject;
  const document = format === "swagger-2.0" ? convertSwagger2(resolved, warnings) : resolved;
  const info = isObject(document.info) ? document.info : {};
  return {
    document,
    original: parsed,
    format,
    ...(typeof info.version === "string" && info.version.trim() ? { version: info.version.trim() } : {}),
    ...(typeof info.title === "string" ? { title: info.title } : {}),
    warnings: [...new Set(warnings)],
  };
}
