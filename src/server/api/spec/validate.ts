import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { isObject, resolvePointer, type Json, type JsonObject } from "./loader.js";

/**
 * Checks request and response bodies against the schemas of a spec (plan 004 §5.5, D-A1). The
 * whole document is one schema for ajv, so internal `$ref`s resolve as they are. OpenAPI 3.0
 * `nullable` and boolean `exclusiveMinimum`/`exclusiveMaximum` are converted to JSON Schema 2020-12.
 * In a request, a `readOnly` property is not required; in a response, a `writeOnly` property is not required.
 */

export interface Violation {
  /** JSON pointer into the body; "" for the root. */
  path: string;
  message: string;
}

export type SchemaCheck = "valid" | "no-schema" | "undocumented-status" | Violation[];

const MAX_VIOLATIONS = 5;
const SPEC_ID = "https://openapi.invalid/spec.json";
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

type Direction = "request" | "response";

function convert(doc: JsonObject, direction: Direction): JsonObject {
  const is30 = typeof doc.openapi === "string" && doc.openapi.startsWith("3.0");
  const hidden = direction === "request" ? "readOnly" : "writeOnly";
  const walk = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isObject(node)) return node;
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(node)) out[k] = walk(v);
    if (is30) {
      if (out.nullable === true) {
        if (typeof out.type === "string") out.type = [out.type, "null"];
        if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
        delete out.nullable;
      }
      for (const [flag, bound] of [
        ["exclusiveMinimum", "minimum"],
        ["exclusiveMaximum", "maximum"],
      ] as const) {
        if (out[flag] === true && typeof out[bound] === "number") {
          out[flag] = out[bound];
          delete out[bound];
        } else if (out[flag] === false) delete out[flag];
      }
    }
    if (Array.isArray(out.required) && isObject(out.properties)) {
      const props = out.properties;
      out.required = out.required.filter((name) => {
        if (typeof name !== "string") return true;
        let p: Json | undefined = props[name];
        for (let i = 0; i < 10 && isObject(p) && typeof p.$ref === "string" && p.$ref.startsWith("#"); i++) p = resolvePointer(doc, p.$ref.slice(1));
        return !(isObject(p) && p[hidden] === true);
      });
    }
    return out;
  };
  const converted = walk(doc) as JsonObject;
  // The document is a container of schemas, not a schema: keep only what refs point into.
  delete converted.$schema;
  delete converted.$id;
  return converted;
}

const pointerOf = (segments: string[]) => `#${segments.map((s) => `/${encodeURIComponent(s.replace(/~/g, "~0").replace(/\//g, "~1"))}`).join("")}`;

const isJsonMedia = (m: string) => /^application\/(.+\+)?json$/i.test(m) || m === "*/*" || /^application\/\*$/i.test(m);

/** Picks the media type entry of a content map for a content type. */
export function pickMedia(content: JsonObject, contentType: string | undefined): string | undefined {
  const keys = Object.keys(content);
  if (!keys.length) return undefined;
  const ct = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  const lower = new Map(keys.map((k) => [k.toLowerCase(), k]));
  if (ct && lower.has(ct)) return lower.get(ct);
  if (ct) {
    const wildcard = `${ct.split("/")[0]}/*`;
    if (lower.has(wildcard)) return lower.get(wildcard);
    if (/json/.test(ct)) {
      const j = keys.find((k) => /json/i.test(k));
      if (j) return j;
    }
  }
  if (lower.has("*/*")) return lower.get("*/*");
  return ct ? undefined : keys.find(isJsonMedia) ?? keys[0];
}

/** The response object key for a status: the exact code, then `2XX`, then `default`. */
export function responseKey(responses: JsonObject, status: number): string | undefined {
  const exact = String(status);
  if (exact in responses) return exact;
  const range = Object.keys(responses).find((k) => k.toUpperCase() === `${Math.floor(status / 100)}XX`);
  if (range) return range;
  return "default" in responses ? "default" : undefined;
}

export class SpecValidator {
  private readonly ajv = new Map<Direction, Ajv2020>();
  private readonly compiled = new Map<string, ValidateFunction | null>();

  constructor(readonly document: JsonObject) {}

  private instance(direction: Direction): Ajv2020 {
    let a = this.ajv.get(direction);
    if (!a) {
      a = new Ajv2020({ strict: false, allErrors: true, validateSchema: false, logger: false, unicodeRegExp: false });
      addFormats(a);
      for (const f of ["int32", "int64", "float", "double", "byte", "binary", "password"]) a.addFormat(f, true);
      a.addSchema(convert(this.document, direction) as object, SPEC_ID);
      this.ajv.set(direction, a);
    }
    return a;
  }

  private validator(direction: Direction, segments: string[]): ValidateFunction | null {
    const key = `${direction}${pointerOf(segments)}`;
    if (this.compiled.has(key)) return this.compiled.get(key)!;
    let fn: ValidateFunction | null = null;
    try {
      fn = this.instance(direction).compile({ $ref: `${SPEC_ID}${pointerOf(segments)}` });
    } catch {
      fn = null;
    }
    this.compiled.set(key, fn);
    return fn;
  }

  private run(direction: Direction, segments: string[], value: unknown): SchemaCheck {
    const fn = this.validator(direction, segments);
    if (!fn) return "no-schema";
    if (fn(value)) return "valid";
    return (fn.errors ?? []).slice(0, MAX_VIOLATIONS).map((e) => {
      const extra = e.keyword === "additionalProperties" ? ` (${String((e.params as { additionalProperty?: string }).additionalProperty)})` : e.keyword === "enum" ? `: ${JSON.stringify((e.params as { allowedValues?: unknown }).allowedValues).slice(0, 120)}` : "";
      return { path: e.instancePath, message: `${e.message ?? e.keyword}${extra}` };
    });
  }

  private operation(path: string, method: string): { segments: string[]; op: JsonObject } | undefined {
    const segs = ["paths", path];
    let item: Json | undefined = isObject(this.document.paths) ? this.document.paths[path] : undefined;
    // A $ref path item: follow it, and validate through the target.
    if (isObject(item) && typeof item.$ref === "string" && item.$ref.startsWith("#/")) {
      segs.splice(0, segs.length, ...item.$ref.slice(2).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~")));
      item = resolvePointer(this.document, item.$ref.slice(1));
    }
    const op = isObject(item) ? item[method.toLowerCase()] : undefined;
    return isObject(op) ? { segments: [...segs, method.toLowerCase()], op } : undefined;
  }

  private follow(segments: string[], node: Json | undefined): { segments: string[]; node: Json | undefined } {
    let segs = segments;
    let cur = node;
    for (let i = 0; i < 10 && isObject(cur) && typeof cur.$ref === "string" && cur.$ref.startsWith("#/"); i++) {
      segs = cur.$ref.slice(2).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
      cur = resolvePointer(this.document, cur.$ref.slice(1));
    }
    return { segments: segs, node: cur };
  }

  /** The media types the operation's request body documents. */
  requestMediaTypes(path: string, method: string): string[] {
    const o = this.operation(path, method);
    const rb = o ? this.follow([...o.segments, "requestBody"], o.op.requestBody).node : undefined;
    return isObject(rb) && isObject(rb.content) ? Object.keys(rb.content) : [];
  }

  /** The documented request body schema for a content type (not dereferenced). */
  requestSchema(path: string, method: string, contentType: string): Json | undefined {
    const o = this.operation(path, method);
    const rb = o ? this.follow([...o.segments, "requestBody"], o.op.requestBody).node : undefined;
    if (!isObject(rb) || !isObject(rb.content)) return undefined;
    const media = pickMedia(rb.content, contentType);
    const e = media ? rb.content[media] : undefined;
    return isObject(e) ? e.schema : undefined;
  }

  /** The documented response schema for a status and content type (not dereferenced). */
  responseSchema(path: string, method: string, status: number, contentType: string | undefined): Json | undefined {
    const o = this.operation(path, method);
    const responses = o ? this.follow([...o.segments, "responses"], o.op.responses).node : undefined;
    if (!isObject(responses)) return undefined;
    const key = responseKey(responses, status);
    const res = key ? this.follow([], responses[key]).node : undefined;
    if (!isObject(res) || !isObject(res.content)) return undefined;
    const media = pickMedia(res.content, contentType);
    const e = media ? res.content[media] : undefined;
    return isObject(e) ? e.schema : undefined;
  }

  /** Checks a JSON request body against the documented request body schema. */
  checkRequest(path: string, method: string, contentType: string, body: unknown): SchemaCheck {
    const o = this.operation(path, method);
    if (!o) return "no-schema";
    const rb = this.follow([...o.segments, "requestBody"], o.op.requestBody);
    if (!isObject(rb.node) || !isObject(rb.node.content)) return "no-schema";
    const media = pickMedia(rb.node.content, contentType);
    if (!media || !isObject(rb.node.content[media]) || rb.node.content[media].schema === undefined) return "no-schema";
    return this.run("request", [...rb.segments, "content", media, "schema"], body);
  }

  /** Checks a response against the documented response for its status. `body` is undefined when it is not JSON. */
  checkResponse(path: string, method: string, status: number, contentType: string | undefined, body: unknown, empty: boolean): SchemaCheck {
    const o = this.operation(path, method);
    if (!o) return "no-schema";
    const responses = this.follow([...o.segments, "responses"], o.op.responses);
    if (!isObject(responses.node)) return "no-schema";
    const key = responseKey(responses.node, status);
    if (!key) return "undocumented-status";
    const res = this.follow([...responses.segments, key], responses.node[key]);
    if (!isObject(res.node)) return "no-schema";
    const content = isObject(res.node.content) ? res.node.content : undefined;
    if (!content || !Object.keys(content).length) return empty ? "valid" : "no-schema";
    const media = pickMedia(content, contentType);
    if (!media) return [{ path: "", message: `content type ${contentType ?? "(none)"} is not documented for ${key}; documented: ${Object.keys(content).slice(0, 5).join(", ")}` }];
    const entry = content[media];
    if (!isObject(entry) || entry.schema === undefined || body === undefined) return "no-schema";
    return this.run("response", [...res.segments, "content", media, "schema"], body);
  }
}
