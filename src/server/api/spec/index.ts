import { isObject, resolvePointer, type Json, type JsonObject } from "./loader.js";

/**
 * Operation index and compact views of a spec (plan 004 §4.3). The agent never gets the whole
 * document: it lists operations a page at a time, reads one operation with `$ref` expanded to a
 * small depth, and reads named schemas on their own. Long descriptions and vendor extensions are
 * dropped unless asked for. Spec text is untrusted data.
 */

export const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface OperationInfo {
  /** `operationId`, or `METHOD /path` when the spec has none. */
  id: string;
  operationId?: string;
  method: HttpMethod;
  path: string;
  summary?: string;
  tags: string[];
  /** Names of the security schemes that the operation accepts (any of the alternatives). */
  security: string[];
  /** True when the operation needs authentication. */
  authenticated: boolean;
  deprecated?: boolean;
}

export interface OperationRow {
  id: string;
  method: string;
  path: string;
  summary?: string;
  tags?: string[];
  security?: string[];
  deprecated?: true;
}

export interface ListFilter {
  tag?: string;
  query?: string;
  method?: string;
  offset?: number;
  limit?: number;
}

export interface ViewOptions {
  /** Keep long descriptions and `x-` fields. */
  full?: boolean;
  /** `$ref` expansion depth; default 3. */
  depth?: number;
  /** Largest view in characters; the depth is lowered until it fits. */
  maxChars?: number;
}

const MAX_DESCRIPTION = 300;
const MAX_EXAMPLE = 500;
const DEFAULT_MAX_CHARS = 16_000;

const firstLine = (s: unknown, max = 120): string | undefined => {
  if (typeof s !== "string" || !s.trim()) return undefined;
  const l = s.trim().split(/\r?\n/)[0]!;
  return l.length > max ? `${l.slice(0, max - 1)}…` : l;
};

const refName = (ref: string) => ref.split("/").pop()!.replace(/~1/g, "/").replace(/~0/g, "~");

export class SpecIndex {
  readonly operations: OperationInfo[] = [];
  private readonly byId = new Map<string, OperationInfo>();

  constructor(readonly document: JsonObject) {
    const paths = isObject(document.paths) ? document.paths : {};
    const globalSecurity = Array.isArray(document.security) ? document.security : undefined;
    for (const [p, item0] of Object.entries(paths)) {
      const item = this.deref(item0);
      if (!isObject(item)) continue;
      for (const m of HTTP_METHODS) {
        const op = item[m];
        if (!isObject(op)) continue;
        const sec = Array.isArray(op.security) ? op.security : globalSecurity;
        const names = [...new Set((sec ?? []).flatMap((r) => (isObject(r) ? Object.keys(r) : [])))];
        const authenticated = !!sec && sec.length > 0 && !sec.some((r) => isObject(r) && Object.keys(r).length === 0);
        const operationId = typeof op.operationId === "string" && op.operationId ? op.operationId : undefined;
        let id = operationId ?? `${m.toUpperCase()} ${p}`;
        if (this.byId.has(id)) id = `${m.toUpperCase()} ${p}`;
        const info: OperationInfo = {
          id,
          ...(operationId ? { operationId } : {}),
          method: m,
          path: p,
          ...(firstLine(op.summary) ?? firstLine(op.description) ? { summary: firstLine(op.summary) ?? firstLine(op.description) } : {}),
          tags: Array.isArray(op.tags) ? op.tags.filter((t): t is string => typeof t === "string") : [],
          security: names,
          authenticated,
          ...(op.deprecated === true ? { deprecated: true } : {}),
        };
        this.operations.push(info);
        this.byId.set(id, info);
      }
    }
  }

  /** Resolves a local reference once (no expansion of what is inside). */
  deref(node: Json | undefined): Json | undefined {
    let cur = node;
    for (let i = 0; i < 10 && isObject(cur) && typeof cur.$ref === "string" && cur.$ref.startsWith("#"); i++) cur = resolvePointer(this.document, cur.$ref.slice(1));
    return cur;
  }

  get(id: string): OperationInfo | undefined {
    const hit = this.byId.get(id);
    if (hit) return hit;
    const m = /^([A-Za-z]+)\s+(\S+)$/.exec(id.trim());
    return m ? this.byMethodPath(m[1]!, m[2]!) : undefined;
  }

  byMethodPath(method: string, path: string): OperationInfo | undefined {
    const lm = method.toLowerCase();
    return this.operations.find((o) => o.method === lm && o.path === path) ?? this.match(lm, path);
  }

  /** Finds the operation whose path template matches a concrete path (`/orders/42` → `/orders/{id}`). */
  match(method: string, concretePath: string): OperationInfo | undefined {
    const lm = method.toLowerCase();
    const p = concretePath.split("?")[0]!;
    const candidates = this.operations.filter((o) => o.method === lm && templateRegex(o.path).test(p));
    // The most specific template (fewest parameters) wins.
    return candidates.sort((a, b) => (a.path.match(/\{/g)?.length ?? 0) - (b.path.match(/\{/g)?.length ?? 0))[0];
  }

  tags(): string[] {
    return [...new Set(this.operations.flatMap((o) => o.tags))].sort();
  }

  list(f: ListFilter = {}): { total: number; offset: number; rows: OperationRow[]; next?: number } {
    const q = f.query?.toLowerCase();
    const method = f.method?.toLowerCase();
    const hits = this.operations.filter(
      (o) =>
        (!f.tag || o.tags.includes(f.tag)) &&
        (!method || o.method === method) &&
        (!q || o.path.toLowerCase().includes(q) || o.id.toLowerCase().includes(q) || (o.summary ?? "").toLowerCase().includes(q)),
    );
    const offset = Math.max(0, f.offset ?? 0);
    const limit = Math.min(200, Math.max(1, f.limit ?? 50));
    const rows = hits.slice(offset, offset + limit).map((o) => ({
      id: o.id,
      method: o.method.toUpperCase(),
      path: o.path,
      ...(o.summary ? { summary: o.summary } : {}),
      ...(o.tags.length ? { tags: o.tags } : {}),
      ...(o.security.length ? { security: o.security } : {}),
      ...(o.deprecated ? { deprecated: true as const } : {}),
    }));
    return { total: hits.length, offset, rows, ...(offset + limit < hits.length ? { next: offset + limit } : {}) };
  }

  /** One operation in compact form. */
  operation(id: string, opts: ViewOptions = {}): JsonObject | undefined {
    const info = this.get(id);
    if (!info) return undefined;
    const item = this.deref((this.document.paths as JsonObject)[info.path]) as JsonObject;
    const op = item[info.method] as JsonObject;
    const build = (depth: number): JsonObject => {
      const c = new Compactor(this.document, depth, !!opts.full);
      const params = mergeParameters(this, item.parameters, op.parameters).map((p) => {
        const s = this.deref(p) as JsonObject;
        return {
          name: s.name ?? "",
          in: s.in ?? "",
          ...(s.required ? { required: true } : {}),
          ...(s.deprecated ? { deprecated: true } : {}),
          ...(c.description(s.description) ? { description: c.description(s.description)! } : {}),
          ...(s.style ? { style: s.style } : {}),
          ...(s.explode !== undefined ? { explode: s.explode } : {}),
          schema: c.schema(s.schema ?? (isObject(s.content) ? Object.values(s.content).map((x) => (isObject(x) ? x.schema : undefined))[0] : undefined) ?? {}, 0),
        } as JsonObject;
      });
      const out: JsonObject = {
        id: info.id,
        method: info.method.toUpperCase(),
        path: info.path,
        ...(info.summary ? { summary: info.summary } : {}),
        ...(c.description(op.description) ? { description: c.description(op.description)! } : {}),
        ...(info.tags.length ? { tags: info.tags } : {}),
        ...(info.deprecated ? { deprecated: true } : {}),
        security: (Array.isArray(op.security) ? op.security : Array.isArray(this.document.security) ? this.document.security : []) as Json,
      };
      if (params.length) out.parameters = params;
      const rb = this.deref(op.requestBody);
      if (isObject(rb)) out.requestBody = { ...(rb.required ? { required: true } : {}), ...(c.description(rb.description) ? { description: c.description(rb.description)! } : {}), content: c.content(rb.content) };
      const responses: JsonObject = {};
      for (const [code, r0] of Object.entries(isObject(op.responses) ? op.responses : {})) {
        const r = this.deref(r0);
        if (!isObject(r)) continue;
        responses[code] = {
          ...(c.description(r.description) ? { description: c.description(r.description)! } : {}),
          ...(isObject(r.content) ? { content: c.content(r.content) } : {}),
          ...(isObject(r.headers) ? { headers: Object.keys(r.headers) } : {}),
        };
      }
      out.responses = responses;
      if (opts.full) for (const [k, v] of Object.entries(op)) if (k.startsWith("x-")) out[k] = v;
      return out;
    };
    return fit(build, opts);
  }

  /** One named component schema. */
  schema(name: string, opts: ViewOptions = {}): Json | undefined {
    const schemas = isObject(this.document.components) && isObject(this.document.components.schemas) ? this.document.components.schemas : {};
    if (!Object.prototype.hasOwnProperty.call(schemas, name)) return undefined;
    return fit((depth) => new Compactor(this.document, depth, !!opts.full).schema(schemas[name]!, 0, [`#/components/schemas/${name}`]) as JsonObject, opts);
  }

  schemaNames(): string[] {
    const schemas = isObject(this.document.components) && isObject(this.document.components.schemas) ? this.document.components.schemas : {};
    return Object.keys(schemas).sort();
  }

  securitySchemes(): JsonObject {
    return isObject(this.document.components) && isObject(this.document.components.securitySchemes) ? this.document.components.securitySchemes : {};
  }
}

function mergeParameters(idx: SpecIndex, shared: Json | undefined, own: Json | undefined): Json[] {
  const a = Array.isArray(shared) ? shared : [];
  const b = Array.isArray(own) ? own : [];
  const key = (p: Json) => {
    const d = idx.deref(p);
    return isObject(d) ? `${String(d.in)}:${String(d.name)}` : "";
  };
  const ownKeys = new Set(b.map(key));
  return [...a.filter((p) => !ownKeys.has(key(p))), ...b];
}

export function templateRegex(template: string): RegExp {
  const esc = template.split(/(\{[^}]+\})/).map((part) => (part.startsWith("{") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  return new RegExp(`^${esc.join("")}/?$`);
}

function fit(build: (depth: number) => JsonObject, opts: ViewOptions): JsonObject {
  const max = opts.maxChars ?? DEFAULT_MAX_CHARS;
  for (let d = opts.depth ?? 3; d >= 0; d--) {
    const v = build(d);
    if (JSON.stringify(v).length <= max) return d < (opts.depth ?? 3) ? { ...v, note: `references expanded to depth ${d} to fit; read named schemas with api_schema` } : v;
  }
  const v = build(0);
  const text = JSON.stringify(v);
  return { truncated: true, note: "the view is too large; read the named schemas with api_schema", preview: text.slice(0, max) };
}

class Compactor {
  constructor(
    private readonly doc: JsonObject,
    private readonly depth: number,
    private readonly full: boolean,
  ) {}

  description(d: Json | undefined): string | undefined {
    if (typeof d !== "string" || !d.trim()) return undefined;
    if (!this.full && d.length > MAX_DESCRIPTION) return undefined;
    return d.trim();
  }

  content(c: Json | undefined): JsonObject {
    const out: JsonObject = {};
    if (!isObject(c)) return out;
    for (const [mime, m] of Object.entries(c)) {
      if (!isObject(m)) continue;
      out[mime] = {
        ...(m.schema !== undefined ? { schema: this.schema(m.schema, 0) } : {}),
        ...(m.example !== undefined ? { example: this.example(m.example) } : {}),
        ...(isObject(m.examples) ? { examples: Object.fromEntries(Object.entries(m.examples).slice(0, 3).map(([k, e]) => [k, this.example(isObject(e) && "value" in e ? e.value : e)])) } : {}),
      };
    }
    return out;
  }

  example(e: Json): Json {
    const t = JSON.stringify(e);
    return t.length <= MAX_EXAMPLE ? e : `${t.slice(0, MAX_EXAMPLE - 1)}…`;
  }

  schema(node: Json, level: number, stack: string[] = []): Json {
    if (Array.isArray(node)) return node.map((n) => this.schema(n, level, stack));
    if (!isObject(node)) return node;
    if (typeof node.$ref === "string") {
      const ref = node.$ref;
      const name = refName(ref);
      if (stack.includes(ref)) return { ref: name, cyclic: true };
      if (level >= this.depth || !ref.startsWith("#")) return { ref: name };
      const target = resolvePointer(this.doc, ref.slice(1));
      if (target === undefined) return { ref: name, unresolved: true };
      return this.schema(target, level + 1, [...stack, ref]);
    }
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(node)) {
      if (!this.full && k.startsWith("x-")) continue;
      if (k === "description" || k === "title") {
        const d = this.description(v);
        if (d) out[k] = d;
      } else if (k === "example" || k === "default") out[k] = this.example(v);
      else if (k === "examples") out[k] = Array.isArray(v) ? v.slice(0, 3).map((x) => this.example(x)) : this.example(v);
      else if (k === "enum" || k === "required" || k === "type" || k === "const") out[k] = v;
      else if (k === "properties" && isObject(v)) out[k] = Object.fromEntries(Object.entries(v).map(([n, s]) => [n, this.schema(s, level, stack)]));
      else out[k] = this.schema(v, level, stack);
    }
    return out;
  }
}
