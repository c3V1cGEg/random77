import { isObject, type Json, type JsonObject } from "./loader.js";
import type { SpecIndex } from "./index.js";

/**
 * Suggested inputs (plan 004 D-A7): valid, boundary and negative values computed from a schema. The
 * server only suggests them. The agent chooses values and sends each one in its own `api_request`;
 * no server loop sends requests.
 */

export type InputKind = "valid" | "boundary" | "invalid";

export interface Suggestion {
  kind: InputKind;
  /** The value to send. Absent when `length` describes a long string instead. */
  value?: Json;
  /** For a string longer than LITERAL_MAX: send this many characters (for example "a" repeated). */
  length?: number;
  note: string;
}

export interface FieldSuggestions {
  /** `query:limit`, `path:id`, `header:X-Trace`, or a body pointer like `body/items/0/qty`. */
  field: string;
  required?: boolean;
  values: Suggestion[];
}

export interface OperationInputs {
  fields: FieldSuggestions[];
  /** Whole-body cases: missing required fields, an empty body, unknown fields. */
  body?: Suggestion[];
}

const LITERAL_MAX = 64;
const MAX_PER_FIELD = 12;
const MAX_FIELDS = 40;
const MAX_DEPTH = 3;

type Deref = (s: Json | undefined) => Json | undefined;

function types(s: JsonObject): string[] {
  const t = s.type;
  if (Array.isArray(t)) return t.filter((x): x is string => typeof x === "string");
  if (typeof t === "string") return [t];
  if (isObject(s.properties)) return ["object"];
  if (s.items !== undefined) return ["array"];
  return [];
}

const num = (v: Json | undefined): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function str(n: number, kind: InputKind, note: string): Suggestion {
  return n > LITERAL_MAX ? { kind, length: n, note } : { kind, value: "a".repeat(n), note };
}

const FORMAT_CASES: Record<string, { valid: string; invalid: string[] }> = {
  email: { valid: "user@example.test", invalid: ["user@", "no-at-sign.example.test"] },
  uuid: { valid: "123e4567-e89b-42d3-a456-426614174000", invalid: ["123e4567-e89b-42d3-a456", "not-a-uuid"] },
  date: { valid: "2026-02-28", invalid: ["2026-02-30", "2026-13-01", "28.02.2026"] },
  "date-time": { valid: "2026-02-28T12:30:00Z", invalid: ["2026-02-28T25:00:00Z", "2026-02-28 12:30", "2026-02-28T12:30:00"] },
  time: { valid: "12:30:00Z", invalid: ["24:00:00Z", "12:60"] },
  uri: { valid: "https://example.test/a", invalid: ["not a uri", "//no-scheme"] },
  url: { valid: "https://example.test/a", invalid: ["not a url"] },
  ipv4: { valid: "192.0.2.1", invalid: ["256.0.0.1", "192.0.2"] },
  ipv6: { valid: "2001:db8::1", invalid: ["2001:db8:::1"] },
  hostname: { valid: "host.example.test", invalid: ["-bad-.example.test"] },
};

function forString(s: JsonObject, out: Suggestion[]): void {
  const min = num(s.minLength);
  const max = num(s.maxLength);
  const fmt = typeof s.format === "string" ? s.format : undefined;
  const fc = fmt ? FORMAT_CASES[fmt] : undefined;
  if (fc) {
    out.push({ kind: "valid", value: fc.valid, note: `valid ${fmt}` });
    for (const v of fc.invalid) out.push({ kind: "invalid", value: v, note: `not a valid ${fmt}` });
  } else if (typeof s.pattern === "string") {
    out.push({ kind: "invalid", value: "!@# <>", note: `may not match pattern ${s.pattern.slice(0, 80)}` });
  }
  if (min !== undefined && min > 0) {
    out.push(str(min, "boundary", `minLength ${min}`));
    out.push(min - 1 === 0 ? { kind: "invalid", value: "", note: `empty, below minLength ${min}` } : str(min - 1, "invalid", `below minLength ${min}`));
  } else if (!fc) {
    out.push({ kind: "boundary", value: "", note: "empty string" });
  }
  if (max !== undefined) {
    out.push(str(max, "boundary", `maxLength ${max}`));
    out.push(str(max + 1, "invalid", `above maxLength ${max}`));
  }
  if (!fc && max === undefined) out.push({ kind: "boundary", length: 10_000, note: "very long string, no maxLength in the spec" });
  if (!fc) out.push({ kind: "boundary", value: "Zoë 名前 ✓", note: "non-ASCII characters" });
  out.push({ kind: "invalid", value: 12345, note: "number instead of string" });
}

function forNumber(s: JsonObject, integer: boolean, out: Suggestion[]): void {
  const step = integer ? 1 : 0.01;
  const min = num(s.minimum);
  const max = num(s.maximum);
  // OpenAPI 3.0 uses a boolean exclusiveMinimum with minimum; 3.1 uses a number.
  const exMin = num(s.exclusiveMinimum) ?? (s.exclusiveMinimum === true ? min : undefined);
  const exMax = num(s.exclusiveMaximum) ?? (s.exclusiveMaximum === true ? max : undefined);
  if (exMin !== undefined) {
    out.push({ kind: "boundary", value: exMin + step, note: `just above exclusiveMinimum ${exMin}` });
    out.push({ kind: "invalid", value: exMin, note: `equal to exclusiveMinimum ${exMin}` });
  } else if (min !== undefined) {
    out.push({ kind: "boundary", value: min, note: `minimum ${min}` });
    out.push({ kind: "invalid", value: min - step, note: `below minimum ${min}` });
  }
  if (exMax !== undefined) {
    out.push({ kind: "boundary", value: exMax - step, note: `just below exclusiveMaximum ${exMax}` });
    out.push({ kind: "invalid", value: exMax, note: `equal to exclusiveMaximum ${exMax}` });
  } else if (max !== undefined) {
    out.push({ kind: "boundary", value: max, note: `maximum ${max}` });
    out.push({ kind: "invalid", value: max + step, note: `above maximum ${max}` });
  }
  const lo = exMin ?? min;
  if (lo === undefined || lo < 0) out.push({ kind: "boundary", value: 0, note: "zero" });
  if (lo === undefined) out.push({ kind: "boundary", value: -1, note: "negative, no minimum in the spec" });
  if (max === undefined && exMax === undefined) out.push({ kind: "boundary", value: integer ? 2147483648 : 1e308, note: integer ? "above 32-bit integer range" : "very large number" });
  const mult = num(s.multipleOf);
  if (mult !== undefined && mult > 0) out.push({ kind: "invalid", value: (lo ?? 0) + mult / 2 + (integer ? 0.5 : 0), note: `not a multiple of ${mult}` });
  if (integer) out.push({ kind: "invalid", value: 1.5, note: "decimal for an integer" });
  out.push({ kind: "invalid", value: "abc", note: "string instead of number" });
}

function forArray(s: JsonObject, deref: Deref, out: Suggestion[]): void {
  const item = sample(deref(s.items), deref);
  const min = num(s.minItems);
  const max = num(s.maxItems);
  const arr = (n: number): Json => Array.from({ length: n }, () => item);
  if (min !== undefined && min > 0) {
    out.push({ kind: "boundary", value: arr(min), note: `minItems ${min}` });
    out.push({ kind: "invalid", value: arr(min - 1), note: `below minItems ${min}` });
  } else out.push({ kind: "boundary", value: [], note: "empty array" });
  if (max !== undefined && max <= 50) {
    out.push({ kind: "boundary", value: arr(max), note: `maxItems ${max}` });
    out.push({ kind: "invalid", value: arr(max + 1), note: `above maxItems ${max}` });
  } else if (max !== undefined) out.push({ kind: "invalid", length: max + 1, note: `above maxItems ${max}: send ${max + 1} items` });
  if (s.uniqueItems === true && item !== null) out.push({ kind: "invalid", value: [item, item], note: "duplicate items with uniqueItems" });
  out.push({ kind: "invalid", value: item, note: "single value instead of array" });
}

/** One valid value for a schema, for array items and body examples. */
export function sample(s0: Json | undefined, deref: Deref, depth = 0): Json {
  const s = deref(s0);
  if (!isObject(s)) return null;
  if (s.example !== undefined) return s.example;
  if (Array.isArray(s.examples) && s.examples.length) return s.examples[0]!;
  if (s.default !== undefined) return s.default;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0]!;
  if (s.const !== undefined) return s.const;
  const alt = (Array.isArray(s.allOf) ? s.allOf : Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : [])[0];
  if (alt !== undefined) return sample(alt, deref, depth);
  const t = types(s).find((x) => x !== "null");
  if (t === "string") {
    const fc = typeof s.format === "string" ? FORMAT_CASES[s.format] : undefined;
    return fc ? fc.valid : "a".repeat(Math.min(LITERAL_MAX, Math.max(1, num(s.minLength) ?? 1)));
  }
  if (t === "integer" || t === "number") return num(s.minimum) ?? (num(s.exclusiveMinimum) !== undefined ? num(s.exclusiveMinimum)! + 1 : 1);
  if (t === "boolean") return true;
  if (t === "array") return depth >= MAX_DEPTH ? [] : [sample(s.items, deref, depth + 1)];
  if (t === "object" && isObject(s.properties)) {
    if (depth >= MAX_DEPTH) return {};
    const req = Array.isArray(s.required) ? s.required : [];
    const o: JsonObject = {};
    for (const [k, v] of Object.entries(s.properties)) if (req.includes(k)) o[k] = sample(v, deref, depth + 1);
    return o;
  }
  return null;
}

/** Suggestions for one schema. */
export function suggestForSchema(s0: Json | undefined, deref: Deref = (s) => s): Suggestion[] {
  const s = deref(s0);
  if (!isObject(s)) return [];
  const out: Suggestion[] = [];
  const ts = types(s);
  const nullable = s.nullable === true || ts.includes("null");
  if (Array.isArray(s.enum) && s.enum.length) {
    for (const v of s.enum.slice(0, 5)) out.push({ kind: "valid", value: v, note: "enum value" });
    const first = s.enum.find((v) => typeof v === "string");
    if (typeof first === "string") {
      out.push({ kind: "invalid", value: first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase(), note: "enum value in other case" });
      out.push({ kind: "invalid", value: "NOT_IN_ENUM", note: "not an enum value" });
    } else out.push({ kind: "invalid", value: "NOT_IN_ENUM", note: "not an enum value" });
  } else if (ts.includes("string")) forString(s, out);
  else if (ts.includes("integer")) forNumber(s, true, out);
  else if (ts.includes("number")) forNumber(s, false, out);
  else if (ts.includes("boolean")) {
    out.push({ kind: "valid", value: true, note: "true" }, { kind: "valid", value: false, note: "false" });
    out.push({ kind: "invalid", value: "yes", note: "string instead of boolean" });
  } else if (ts.includes("array")) forArray(s, deref, out);
  else if (ts.includes("object")) out.push({ kind: "invalid", value: "x", note: "string instead of object" });
  if (s.readOnly === true) out.push({ kind: "invalid", value: sample(s, deref), note: "readOnly field sent in a request" });
  out.push(nullable ? { kind: "valid", value: null, note: "null (nullable)" } : { kind: "invalid", value: null, note: "null, not nullable" });
  return out.slice(0, MAX_PER_FIELD);
}

function bodyFields(schema: Json | undefined, deref: Deref, prefix: string, depth: number, fields: FieldSuggestions[]): void {
  const s = deref(schema);
  if (!isObject(s) || fields.length >= MAX_FIELDS) return;
  const all = Array.isArray(s.allOf) ? s.allOf.map((x) => deref(x)).filter(isObject) : [];
  const props: JsonObject = Object.assign({}, ...all.map((x) => (isObject(x.properties) ? x.properties : {})), isObject(s.properties) ? s.properties : {});
  const req = new Set([...(Array.isArray(s.required) ? s.required : []), ...all.flatMap((x) => (Array.isArray(x.required) ? x.required : []))]);
  for (const [k, v] of Object.entries(props)) {
    if (fields.length >= MAX_FIELDS) return;
    const p = `${prefix}/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`;
    const d = deref(v);
    fields.push({ field: p, ...(req.has(k) ? { required: true } : {}), values: suggestForSchema(d, deref) });
    if (depth + 1 >= MAX_DEPTH || !isObject(d)) continue;
    if (isObject(d.properties) || Array.isArray(d.allOf)) bodyFields(d, deref, p, depth + 1, fields);
    else if (types(d).includes("array")) {
      const it = deref(d.items);
      if (isObject(it) && (isObject(it.properties) || Array.isArray(it.allOf))) bodyFields(it, deref, `${p}/0`, depth + 1, fields);
    }
  }
}

function jsonSchemaOf(content: Json | undefined, deref: Deref): Json | undefined {
  const c = deref(content);
  if (!isObject(c)) return undefined;
  const key = Object.keys(c).find((k) => /json/i.test(k)) ?? Object.keys(c)[0];
  const media = key ? deref(c[key]) : undefined;
  return isObject(media) ? media.schema : undefined;
}

/** Suggestions for every parameter and body field of an operation; undefined for an unknown operation. */
export function suggestInputs(idx: SpecIndex, id: string): OperationInputs | undefined {
  const info = idx.get(id);
  if (!info) return undefined;
  const deref: Deref = (s) => idx.deref(s);
  const item = deref((idx.document.paths as JsonObject)[info.path]) as JsonObject;
  const op = item[info.method] as JsonObject;
  const fields: FieldSuggestions[] = [];
  const params = [...(Array.isArray(item.parameters) ? item.parameters : []), ...(Array.isArray(op.parameters) ? op.parameters : [])].map(deref).filter(isObject);
  const seen = new Set<string>();
  for (const p of params.reverse()) {
    const key = `${String(p.in)}:${String(p.name)}`;
    if (seen.has(key) || p.in === "cookie") continue;
    seen.add(key);
    const schema = p.schema ?? jsonSchemaOf(p.content, deref);
    const values = suggestForSchema(schema, deref);
    if (p.required === true && p.in !== "path") values.push({ kind: "invalid", note: "omit the required parameter" });
    if (p.in === "path") values.push({ kind: "invalid", value: "does-not-exist-0", note: "unknown id (expect 404)" });
    fields.push({ field: key, ...(p.required === true ? { required: true } : {}), values: values.slice(0, MAX_PER_FIELD) });
  }
  fields.reverse();
  const rb = deref(op.requestBody);
  let body: Suggestion[] | undefined;
  if (isObject(rb)) {
    const schema = jsonSchemaOf(rb.content, deref);
    bodyFields(schema, deref, "body", 0, fields);
    const s = deref(schema);
    const valid = sample(schema, deref);
    body = [{ kind: "valid", value: valid, note: "required fields only" }];
    if (isObject(s) && isObject(valid)) {
      for (const k of Object.keys(valid).slice(0, 5)) {
        const { [k]: _gone, ...rest } = valid;
        body.push({ kind: "invalid", value: rest, note: `required field ${k} missing` });
      }
      body.push({ kind: "boundary", value: { ...valid, unexpectedField: "x" }, note: s.additionalProperties === false ? "unknown field (additionalProperties false)" : "unknown field" });
    }
    if (rb.required === true) body.push({ kind: "invalid", value: {}, note: "empty object" });
    body.push({ kind: "invalid", value: "{not json", note: "malformed JSON (send as raw text)" });
  }
  return { fields: fields.slice(0, MAX_FIELDS), ...(body ? { body } : {}) };
}
