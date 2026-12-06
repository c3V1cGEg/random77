import { isObject, resolvePointer, type Json, type JsonObject } from "./loader.js";
import { SpecIndex, type OperationInfo } from "./index.js";

/**
 * Spec diff for regression (plan 004 §9, §12): the operations that were added, removed or changed
 * between two revisions of a spec, in compact form. Operations are matched by method and path, with
 * path parameter names ignored (`/orders/{id}` and `/orders/{orderId}` are the same operation).
 * A change is one short line with a pointer, for example `request body /properties/qty/maximum: 100 → 50`.
 */

export interface OperationRef {
  id: string;
  method: string;
  path: string;
}

export interface ChangedOperation extends OperationRef {
  changes: string[];
  /** Changes not listed because of the limit. */
  more?: number;
  /** True when a change can break an existing client (removed or newly required input, removed response, narrower limits). */
  breaking?: boolean;
  /** The ID and path in the old revision, when they changed (a renamed operationId or path parameter). */
  previous?: { id: string; path: string };
}

export interface SpecDiff {
  added: OperationRef[];
  removed: OperationRef[];
  changed: ChangedOperation[];
  /** `info.version` before and after. */
  versions?: { from?: string; to?: string };
}

const MAX_CHANGES = 10;
const MAX_VALUE = 60;

const keyOf = (o: OperationInfo) => `${o.method} ${o.path.replace(/\{[^}]+\}/g, "{}")}`;
const ref = (o: OperationInfo): OperationRef => ({ id: o.id, method: o.method.toUpperCase(), path: o.path });
const esc = (k: string) => k.replace(/~/g, "~0").replace(/\//g, "~1");

function show(v: Json | undefined): string {
  if (v === undefined) return "none";
  const s = JSON.stringify(v);
  return s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE - 1)}…` : s;
}

/** The node with local `$ref`s expanded; a cycle is kept as `{ $ref }`. Descriptions and examples are dropped. */
function resolve(doc: JsonObject, node: Json | undefined, stack: string[] = []): Json | undefined {
  if (Array.isArray(node)) return node.map((x) => resolve(doc, x, stack) ?? null);
  if (!isObject(node)) return node;
  if (typeof node.$ref === "string" && node.$ref.startsWith("#")) {
    if (stack.includes(node.$ref) || stack.length > 20) return { $ref: node.$ref.split("/").pop()! };
    return resolve(doc, resolvePointer(doc, node.$ref.slice(1)), [...stack, node.$ref]);
  }
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "description" || k === "summary" || k === "example" || k === "examples" || k === "externalDocs" || k.startsWith("x-")) continue;
    out[k] = resolve(doc, v, stack) ?? null;
  }
  return out;
}

/** Narrower when the new value refuses input the old one accepted. */
function narrower(key: string, before: Json | undefined, after: Json | undefined): boolean {
  if (/^(minimum|minLength|minItems|minProperties|exclusiveMinimum)$/.test(key)) return typeof after === "number" && (typeof before !== "number" || after > before);
  if (/^(maximum|maxLength|maxItems|maxProperties|exclusiveMaximum)$/.test(key)) return typeof after === "number" && (typeof before !== "number" || after < before);
  if (key === "pattern" || key === "format" || key === "type" || key === "const") return before !== undefined || after !== undefined;
  return false;
}

/** Changes between two resolved schemas, as pointer lines. `input` marks request schemas, where narrowing breaks clients. */
function diffSchema(a: Json | undefined, b: Json | undefined, at: string, input: boolean, out: { lines: string[]; breaking: boolean }): void {
  if (JSON.stringify(a) === JSON.stringify(b)) return;
  if (!isObject(a) || !isObject(b)) {
    out.lines.push(`${at}: ${show(a)} → ${show(b)}`);
    if (input || a !== undefined) out.breaking = true;
    return;
  }
  const pa = isObject(a.properties) ? a.properties : {};
  const pb = isObject(b.properties) ? b.properties : {};
  const strs = (v: Json | undefined): Set<string> => new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const ra = strs(a.required);
  const rb = strs(b.required);
  for (const k of Object.keys(pa)) {
    if (!(k in pb)) {
      out.lines.push(`${at}/properties/${esc(k)}: removed`);
      if (!input) out.breaking = true;
    }
  }
  for (const k of Object.keys(pb)) {
    if (!(k in pa)) {
      out.lines.push(`${at}/properties/${esc(k)}: added${rb.has(k) ? " (required)" : ""}`);
      if (input && rb.has(k)) out.breaking = true;
    } else diffSchema(pa[k], pb[k], `${at}/properties/${esc(k)}`, input, out);
  }
  for (const k of rb) if (!ra.has(k) && k in pa) {
    out.lines.push(`${at}/required: ${k} now required`);
    if (input) out.breaking = true;
  }
  for (const k of ra) if (!rb.has(k) && k in pb) {
    out.lines.push(`${at}/required: ${k} no longer required`);
    if (!input) out.breaking = true;
  }
  if (Array.isArray(a.enum) || Array.isArray(b.enum)) {
    const ea = (Array.isArray(a.enum) ? a.enum : []).map((x) => JSON.stringify(x));
    const eb = (Array.isArray(b.enum) ? b.enum : []).map((x) => JSON.stringify(x));
    const gone = ea.filter((x) => !eb.includes(x));
    const added = eb.filter((x) => !ea.includes(x));
    if (gone.length) out.lines.push(`${at}/enum: removed ${gone.join(", ").slice(0, MAX_VALUE)}`);
    if (added.length) out.lines.push(`${at}/enum: added ${added.join(", ").slice(0, MAX_VALUE)}`);
    if ((input && gone.length) || (!input && added.length) || (!Array.isArray(a.enum) && input)) out.breaking = true;
  }
  if (a.items !== undefined || b.items !== undefined) diffSchema(a.items, b.items, `${at}/items`, input, out);
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (k === "properties" || k === "required" || k === "enum" || k === "items") continue;
    if (JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
    if (isObject(a[k]) && isObject(b[k]) && /^(additionalProperties|not)$/.test(k)) {
      diffSchema(a[k], b[k], `${at}/${k}`, input, out);
      continue;
    }
    const xa = a[k];
    const xb = b[k];
    if (/^(allOf|oneOf|anyOf)$/.test(k) && Array.isArray(xa) && Array.isArray(xb) && xa.length === xb.length) {
      xa.forEach((x, i) => diffSchema(x, xb[i], `${at}/${k}/${i}`, input, out));
      continue;
    }
    out.lines.push(`${at}/${k}: ${show(a[k])} → ${show(b[k])}`);
    if (input ? narrower(k, a[k], b[k]) || (k === "nullable" && a[k] === true) : narrower(k, b[k], a[k]) || (k === "nullable" && b[k] === true)) out.breaking = true;
  }
}

interface OpParts {
  params: Map<string, JsonObject>;
  body?: JsonObject;
  responses: Map<string, JsonObject>;
  security: Json | undefined;
  deprecated: boolean;
  operationId?: string;
}

function parts(idx: SpecIndex, info: OperationInfo): OpParts {
  const doc = idx.document;
  const item = idx.deref((doc.paths as JsonObject)[info.path]) as JsonObject;
  const op = item[info.method] as JsonObject;
  const params = new Map<string, JsonObject>();
  const all = [...(Array.isArray(item.parameters) ? item.parameters : []), ...(Array.isArray(op.parameters) ? op.parameters : [])];
  for (const p0 of all) {
    const p = resolve(doc, p0);
    if (!isObject(p)) continue;
    // Path parameters match by position, so a renamed one is not a change.
    const name = p.in === "path" ? `{${([...(info.path.match(/\{[^}]+\}/g) ?? [])] as string[]).indexOf(`{${String(p.name)}}`)}}` : String(p.name);
    const { name: _n, ...rest } = p;
    params.set(`${String(p.in)}:${p.in === "path" ? name : String(p.name).toLowerCase()}`, p.in === "path" ? rest : p);
  }
  const rb = resolve(doc, op.requestBody);
  const responses = new Map<string, JsonObject>();
  for (const [code, r] of Object.entries(isObject(op.responses) ? op.responses : {})) {
    const rr = resolve(doc, r);
    if (isObject(rr)) responses.set(code, rr);
  }
  return {
    params,
    ...(isObject(rb) ? { body: rb } : {}),
    responses,
    security: resolve(doc, Array.isArray(op.security) ? op.security : doc.security),
    deprecated: op.deprecated === true,
    ...(typeof op.operationId === "string" ? { operationId: op.operationId } : {}),
  };
}

function schemasByMedia(content: Json | undefined): Map<string, Json | undefined> {
  const m = new Map<string, Json | undefined>();
  if (isObject(content)) for (const [k, v] of Object.entries(content)) m.set(k, isObject(v) ? v.schema : undefined);
  return m;
}

function diffContent(a: Json | undefined, b: Json | undefined, label: string, input: boolean, out: { lines: string[]; breaking: boolean }): void {
  const ma = schemasByMedia(a);
  const mb = schemasByMedia(b);
  for (const k of ma.keys()) if (!mb.has(k)) {
    out.lines.push(`${label} ${k}: removed`);
    out.breaking = true;
  }
  for (const k of mb.keys()) if (!ma.has(k)) out.lines.push(`${label} ${k}: added`);
  const single = ma.size === 1 && mb.size === 1;
  for (const [k, s] of ma) if (mb.has(k)) diffSchema(s, mb.get(k), single ? label : `${label} ${k}`, input, out);
}

function diffOperation(a: OpParts, b: OpParts): { lines: string[]; breaking: boolean } {
  const out = { lines: [] as string[], breaking: false };
  if (a.operationId !== b.operationId) out.lines.push(`operationId: ${show(a.operationId)} → ${show(b.operationId)}`);
  if (a.deprecated !== b.deprecated) out.lines.push(b.deprecated ? "deprecated" : "no longer deprecated");
  for (const [k, p] of a.params) {
    const q = b.params.get(k);
    if (!q) {
      out.lines.push(`parameter ${k}: removed`);
      continue;
    }
    if (p.required !== true && q.required === true) {
      out.lines.push(`parameter ${k}: now required`);
      out.breaking = true;
    } else if (p.required === true && q.required !== true) out.lines.push(`parameter ${k}: no longer required`);
    diffSchema(p.schema, q.schema, `parameter ${k}`, true, out);
    for (const f of ["style", "explode", "deprecated"]) if (JSON.stringify(p[f]) !== JSON.stringify(q[f])) out.lines.push(`parameter ${k} ${f}: ${show(p[f])} → ${show(q[f])}`);
  }
  for (const [k, q] of b.params) {
    if (a.params.has(k)) continue;
    out.lines.push(`parameter ${k}: added${q.required === true ? " (required)" : ""}`);
    if (q.required === true) out.breaking = true;
  }
  if (!a.body && b.body) {
    out.lines.push(`request body: added${b.body.required === true ? " (required)" : ""}`);
    if (b.body.required === true) out.breaking = true;
  } else if (a.body && !b.body) {
    out.lines.push("request body: removed");
    out.breaking = true;
  } else if (a.body && b.body) {
    if (a.body.required !== true && b.body.required === true) {
      out.lines.push("request body: now required");
      out.breaking = true;
    }
    diffContent(a.body.content, b.body.content, "request body", true, out);
  }
  for (const [code, r] of a.responses) {
    const s = b.responses.get(code);
    if (!s) {
      out.lines.push(`response ${code}: removed`);
      if (/^2/.test(code)) out.breaking = true;
      continue;
    }
    diffContent(r.content, s.content, `response ${code}`, false, out);
    const ha = Object.keys(isObject(r.headers) ? r.headers : {});
    const hb = Object.keys(isObject(s.headers) ? s.headers : {});
    for (const h of ha) if (!hb.includes(h)) out.lines.push(`response ${code} header ${h}: removed`);
    for (const h of hb) if (!ha.includes(h)) out.lines.push(`response ${code} header ${h}: added`);
  }
  for (const code of b.responses.keys()) if (!a.responses.has(code)) out.lines.push(`response ${code}: added`);
  if (JSON.stringify(a.security) !== JSON.stringify(b.security)) {
    out.lines.push(`security: ${show(a.security)} → ${show(b.security)}`);
    out.breaking = true;
  }
  return out;
}

/** Added, removed and changed operations from `from` to `to`. */
export function diffSpecs(from: JsonObject, to: JsonObject): SpecDiff {
  const ia = new SpecIndex(from);
  const ib = new SpecIndex(to);
  const ma = new Map(ia.operations.map((o) => [keyOf(o), o]));
  const mb = new Map(ib.operations.map((o) => [keyOf(o), o]));
  const added = ib.operations.filter((o) => !ma.has(keyOf(o))).map(ref);
  const removed = ia.operations.filter((o) => !mb.has(keyOf(o))).map(ref);
  const changed: ChangedOperation[] = [];
  for (const [k, oa] of ma) {
    const ob = mb.get(k);
    if (!ob) continue;
    const d = diffOperation(parts(ia, oa), parts(ib, ob));
    if (!d.lines.length) continue;
    changed.push({ ...ref(ob), ...(oa.id !== ob.id || oa.path !== ob.path ? { previous: { id: oa.id, path: oa.path } } : {}), changes: d.lines.slice(0, MAX_CHANGES), ...(d.lines.length > MAX_CHANGES ? { more: d.lines.length - MAX_CHANGES } : {}), ...(d.breaking ? { breaking: true } : {}) });
  }
  const va = isObject(from.info) && typeof from.info.version === "string" ? from.info.version : undefined;
  const vb = isObject(to.info) && typeof to.info.version === "string" ? to.info.version : undefined;
  return { added, removed, changed, ...(va || vb ? { versions: { ...(va ? { from: va } : {}), ...(vb ? { to: vb } : {}) } } : {}) };
}

/** The part of a diff that touches the named operations (by ID or `METHOD /path`), for a replay preflight. */
export function diffFor(diff: SpecDiff, operations: string[]): { removed: OperationRef[]; changed: ChangedOperation[] } {
  const wanted = new Set(operations.map((o) => o.trim()));
  const hit = (r: OperationRef) => wanted.has(r.id) || wanted.has(`${r.method} ${r.path}`);
  const was = (c: ChangedOperation) => !!c.previous && (wanted.has(c.previous.id) || wanted.has(`${c.method} ${c.previous.path}`));
  return { removed: diff.removed.filter(hit), changed: diff.changed.filter((c) => hit(c) || was(c)) };
}
