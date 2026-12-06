import { z } from "zod";
import { redact, truncate } from "../security/policy.js";
import { getPath, isSensitiveField, pathSegments } from "./response.js";
import type { SchemaCheck } from "./spec/validate.js";

/**
 * Checks on an HTTP response (plan 004 §5.5, §6.6). They run on the server, on the response before
 * the egress filter, so the agent can check a sensitive value without seeing it: for a sensitive
 * field only "passed" or "failed" is returned.
 */

/** One flat object for all kinds (a smaller tool schema); `parseCheck` checks the fields of each kind. */
export const CheckSchema = z
  .object({
    check: z.enum(["status", "schema", "header", "exists", "not-exists", "equals", "contains", "matches", "length", "time"]),
    path: z.string().max(300).optional().describe("JSON pointer or items[0].sku"),
    name: z.string().min(1).max(100).optional().describe("header name"),
    expected: z.unknown().optional(),
    op: z.enum(["equals", "contains", "exists", "not-exists", "eq", "gt", "gte", "lt", "lte"]).optional(),
    format: z.enum(["jwt", "uuid", "email", "date-time", "date", "uri"]).optional(),
    pattern: z.string().max(300).optional(),
  })
  .strict();
export type CheckInputArg = z.infer<typeof CheckSchema>;

const status = z.union([z.number().int().min(100).max(599), z.string().regex(/^[1-5]xx$/i), z.array(z.number().int().min(100).max(599)).min(1).max(10)]);
const p = z.string().max(300);
const KINDS = z.discriminatedUnion("check", [
  z.object({ check: z.literal("status"), expected: status }),
  z.object({ check: z.literal("schema") }),
  z.object({ check: z.literal("header"), name: z.string().min(1).max(100), expected: z.string().max(500).optional(), op: z.enum(["equals", "contains", "exists", "not-exists"]).optional() }),
  z.object({ check: z.literal("exists"), path: p }),
  z.object({ check: z.literal("not-exists"), path: p }),
  z.object({ check: z.literal("equals"), path: p, expected: z.unknown() }),
  z.object({ check: z.literal("contains"), path: p, expected: z.unknown() }),
  z.object({ check: z.literal("matches"), path: p, format: z.enum(["jwt", "uuid", "email", "date-time", "date", "uri"]).optional(), pattern: z.string().max(300).optional() }),
  z.object({ check: z.literal("length"), path: p, op: z.enum(["eq", "gt", "gte", "lt", "lte"]), expected: z.number().int().min(0) }),
  z.object({ check: z.literal("time"), expected: z.number().int().min(1) }),
]);
export type Check = z.infer<typeof KINDS>;

/** Checks the fields of one check; the message names what is missing or wrong. */
export function parseCheck(c: CheckInputArg): { ok: true; check: Check } | { ok: false; error: string } {
  const r = KINDS.safeParse(c);
  if (r.success) return { ok: true, check: r.data };
  return { ok: false, error: `check ${c.check}: ${r.error.issues.map((i) => `${i.path.join(".") || "value"} ${i.message}`).join("; ")}` };
}


export interface CheckResult {
  check: string;
  path?: string;
  passed: boolean;
  expected?: unknown;
  actual?: unknown;
  /** The value is sensitive: only the outcome is given. */
  sensitive?: true;
  error?: string;
}

export interface CheckInput {
  status: number;
  /** Lower-case names, before the filter. */
  headers: Record<string, string>;
  /** The parsed JSON body, before the filter; undefined when not JSON. */
  body: unknown;
  text?: string;
  schema: SchemaCheck;
  ms: number;
  sensitiveFields?: readonly string[];
}

const FORMATS: Record<string, RegExp> = {
  jwt: /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  "date-time": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i,
  date: /^\d{4}-\d{2}-\d{2}$/,
  uri: /^[a-z][a-z0-9+.-]*:\S+$/i,
};

const CREDENTIAL_HEADERS = new Set(["set-cookie", "authorization", "www-authenticate", "cookie", "proxy-authorization"]);

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => deepEqual(x, (b as unknown[])[i]));
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

const shown = (v: unknown) => {
  if (typeof v === "string") return truncate(redact(v), 200);
  if (v === undefined) return "(missing)";
  const s = JSON.stringify(v);
  return s.length > 200 ? truncate(redact(s), 200) : v;
};

export function runCheck(c: Check, r: CheckInput): CheckResult {
  switch (c.check) {
    case "status": {
      const e = c.expected;
      const passed = typeof e === "number" ? r.status === e : Array.isArray(e) ? e.includes(r.status) : String(r.status)[0] === e[0];
      return { check: "status", passed, expected: e, ...(passed ? {} : { actual: r.status }) };
    }
    case "schema": {
      const passed = r.schema === "valid";
      return { check: "schema", passed, ...(passed ? {} : { actual: r.schema }) };
    }
    case "time": {
      const passed = r.ms <= c.expected;
      return { check: "time", passed, expected: c.expected, ...(passed ? {} : { actual: r.ms }) };
    }
    case "header": {
      const name = c.name.toLowerCase();
      const v = r.headers[name];
      const op = c.op ?? (c.expected === undefined ? "exists" : "equals");
      const passed = op === "exists" ? v !== undefined : op === "not-exists" ? v === undefined : v !== undefined && (op === "equals" ? v === c.expected : v.includes(c.expected ?? ""));
      const secret = CREDENTIAL_HEADERS.has(name);
      return { check: "header", path: name, passed, ...(c.expected !== undefined && !secret ? { expected: c.expected } : {}), ...(passed || secret || op === "exists" ? {} : { actual: v === undefined ? "(missing)" : truncate(redact(v), 200) }), ...(secret ? { sensitive: true as const } : {}) };
    }
    default: {
      if (r.body === undefined) return { check: c.check, path: c.path, passed: false, error: "the response body is not JSON" };
      const got = getPath(r.body, c.path);
      const sensitive = pathSegments(c.path).some((s) => isSensitiveField(s, r.sensitiveFields));
      let passed: boolean;
      switch (c.check) {
        case "exists":
          passed = got.found;
          break;
        case "not-exists":
          passed = !got.found;
          break;
        case "equals":
          passed = got.found && deepEqual(got.value, c.expected);
          break;
        case "contains":
          passed = got.found && (typeof got.value === "string" ? typeof c.expected === "string" && got.value.includes(c.expected) : Array.isArray(got.value) ? got.value.some((x) => deepEqual(x, c.expected) || (isPlainObject(x) && isPlainObject(c.expected) && subset(c.expected, x))) : isPlainObject(got.value) && isPlainObject(c.expected) && subset(c.expected, got.value));
          break;
        case "matches": {
          if (!c.format && !c.pattern) return { check: "matches", path: c.path, passed: false, error: "give format or pattern" };
          let re: RegExp;
          try {
            re = c.format ? FORMATS[c.format]! : new RegExp(c.pattern!);
          } catch {
            return { check: "matches", path: c.path, passed: false, error: "invalid regular expression" };
          }
          passed = got.found && typeof got.value === "string" && re.test(got.value);
          break;
        }
        case "length": {
          const v = got.value;
          const n = typeof v === "string" || Array.isArray(v) ? v.length : v && typeof v === "object" ? Object.keys(v).length : undefined;
          passed = n !== undefined && (c.op === "eq" ? n === c.expected : c.op === "gt" ? n > c.expected : c.op === "gte" ? n >= c.expected : c.op === "lt" ? n < c.expected : n <= c.expected);
          if (!passed && !sensitive) return { check: "length", path: c.path, passed, expected: `${c.op} ${c.expected}`, actual: n ?? "(no length)" };
          return { check: "length", path: c.path, passed, expected: `${c.op} ${c.expected}`, ...(sensitive ? { sensitive: true as const } : {}) };
        }
      }
      const expected = c.check === "matches" ? (c.format ?? c.pattern) : "expected" in c ? c.expected : undefined;
      return {
        check: c.check,
        path: c.path,
        passed,
        ...(expected !== undefined && !sensitive ? { expected: shown(expected) } : {}),
        ...(passed || sensitive || c.check === "exists" ? {} : { actual: got.found ? shown(got.value) : "(missing)" }),
        ...(sensitive ? { sensitive: true as const } : {}),
      };
    }
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const subset = (part: Record<string, unknown>, whole: Record<string, unknown>) => Object.entries(part).every(([k, v]) => deepEqual(whole[k], v));

export function describeCheck(c: Check): string {
  switch (c.check) {
    case "status":
      return `status ${Array.isArray(c.expected) ? c.expected.join("|") : c.expected}`;
    case "schema":
      return "schema";
    case "time":
      return `time <= ${c.expected} ms`;
    case "header":
      return `header ${c.name} ${c.op ?? (c.expected === undefined ? "exists" : "equals")}`;
    default:
      return `${c.path} ${c.check}`;
  }
}
