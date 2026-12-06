import type { Json, JsonObject } from "./loader.js";

/**
 * Converts a Swagger 2.0 document to OpenAPI 3.0 (plan 004 §4.1, D-A6). It covers the parts that
 * Swagger UI servers commonly produce: host, basePath, schemes, definitions, parameters with
 * `in: body` and `formData`, responses, produces/consumes and securityDefinitions. External references
 * must already be inlined. Unknown fields are kept.
 */

const isObj = (v: unknown): v is JsonObject => !!v && typeof v === "object" && !Array.isArray(v);

const SCHEMA_KEYS = ["type", "format", "items", "enum", "default", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "pattern", "minItems", "maxItems", "uniqueItems", "multipleOf"];

function rewriteRef(ref: string, bodyParams: Set<string>): string {
  if (ref.startsWith("#/definitions/")) return `#/components/schemas/${ref.slice("#/definitions/".length)}`;
  if (ref.startsWith("#/parameters/")) {
    const name = ref.slice("#/parameters/".length);
    return bodyParams.has(name) ? `#/components/requestBodies/${name}` : `#/components/parameters/${name}`;
  }
  if (ref.startsWith("#/responses/")) return `#/components/responses/${ref.slice("#/responses/".length)}`;
  return ref;
}

/** Converts a 2.0 schema: refs, `x-nullable`, `type: file`, a string discriminator. */
function schema(node: Json, bodyParams: Set<string>): Json {
  if (Array.isArray(node)) return node.map((n) => schema(n, bodyParams));
  if (!isObj(node)) return node;
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "$ref" && typeof v === "string") out.$ref = rewriteRef(v, bodyParams);
    else if (k === "x-nullable") out.nullable = v;
    else if (k === "discriminator" && typeof v === "string") out.discriminator = { propertyName: v };
    else if (k === "type" && v === "file") {
      out.type = "string";
      out.format = "binary";
    } else if (k === "properties" && isObj(v)) out.properties = Object.fromEntries(Object.entries(v).map(([n, s]) => [n, schema(s, bodyParams)]));
    else if (k === "example" || k === "examples" || k === "enum" || k === "default") out[k] = v;
    else out[k] = schema(v, bodyParams);
  }
  return out;
}

function styleOf(p: JsonObject): JsonObject {
  switch (p.collectionFormat) {
    case "csv":
      return p.in === "query" ? { style: "form", explode: false } : { style: "simple" };
    case "ssv":
      return { style: "spaceDelimited", explode: false };
    case "pipes":
      return { style: "pipeDelimited", explode: false };
    case "multi":
      return { style: "form", explode: true };
    default:
      return {};
  }
}

/** A non-body parameter: its type fields move into `schema`. */
function parameter(p: JsonObject, bodyParams: Set<string>): JsonObject {
  if (typeof p.$ref === "string") return { $ref: rewriteRef(p.$ref, bodyParams) };
  const s: JsonObject = {};
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(p)) {
    if (SCHEMA_KEYS.includes(k)) s[k] = v;
    else if (k === "collectionFormat" || k === "allowEmptyValue") continue;
    else if (k === "x-nullable") s.nullable = v;
    else out[k] = v;
  }
  if (p.allowEmptyValue !== undefined) out.allowEmptyValue = p.allowEmptyValue;
  return { ...out, ...styleOf(p), schema: schema(s, bodyParams) };
}

function mediaTypes(list: Json | undefined, fallback: string[]): string[] {
  return Array.isArray(list) && list.length ? list.filter((x): x is string => typeof x === "string") : fallback;
}

function requestBodyFromBody(p: JsonObject, consumes: string[], bodyParams: Set<string>): JsonObject {
  const content: JsonObject = {};
  for (const m of consumes) content[m] = { schema: schema(p.schema ?? {}, bodyParams) };
  return {
    ...(p.description ? { description: p.description } : {}),
    ...(p.required ? { required: true } : {}),
    content,
    ...(p.name ? { "x-body-name": p.name } : {}),
  };
}

function requestBodyFromForm(params: JsonObject[], consumes: string[], bodyParams: Set<string>): JsonObject {
  const properties: JsonObject = {};
  const required: string[] = [];
  let file = false;
  for (const p of params) {
    const name = String(p.name);
    const s: JsonObject = {};
    for (const k of SCHEMA_KEYS) if (p[k] !== undefined) s[k] = p[k] as Json;
    if (p.description) s.description = p.description;
    if (p.type === "file") file = true;
    properties[name] = schema(s, bodyParams);
    if (p.required) required.push(name);
  }
  const forms = consumes.filter((m) => m === "multipart/form-data" || m === "application/x-www-form-urlencoded");
  const types = forms.length ? forms : [file ? "multipart/form-data" : "application/x-www-form-urlencoded"];
  const content: JsonObject = {};
  for (const m of types) content[m] = { schema: { type: "object", properties, ...(required.length ? { required } : {}) } };
  return { content, ...(required.length ? { required: true } : {}) };
}

function response(r: Json, produces: string[], bodyParams: Set<string>): Json {
  if (!isObj(r)) return r;
  if (typeof r.$ref === "string") return { $ref: rewriteRef(r.$ref, bodyParams) };
  const out: JsonObject = { description: typeof r.description === "string" ? r.description : "" };
  if (r.schema !== undefined) {
    const content: JsonObject = {};
    for (const m of produces) content[m] = { schema: schema(r.schema, bodyParams) };
    out.content = content;
  }
  if (isObj(r.headers))
    out.headers = Object.fromEntries(
      Object.entries(r.headers).map(([n, h]) => {
        const hs: JsonObject = {};
        const ho: JsonObject = {};
        if (isObj(h)) for (const [k, v] of Object.entries(h)) (SCHEMA_KEYS.includes(k) ? hs : ho)[k] = v;
        return [n, { ...ho, schema: hs }];
      }),
    );
  if (isObj(r.examples)) {
    const content = isObj(out.content) ? out.content : {};
    for (const [m, ex] of Object.entries(r.examples)) content[m] = { ...(isObj(content[m]) ? content[m] : {}), example: ex };
    out.content = content;
  }
  for (const [k, v] of Object.entries(r)) if (k.startsWith("x-")) out[k] = v;
  return out;
}

function securityScheme(s: Json): Json {
  if (!isObj(s)) return s;
  const desc: JsonObject = s.description ? { description: s.description } : {};
  if (s.type === "basic") return { type: "http", scheme: "basic", ...desc };
  if (s.type === "apiKey") return { type: "apiKey", name: s.name ?? "", in: s.in ?? "header", ...desc };
  if (s.type === "oauth2") {
    const scopes = isObj(s.scopes) ? s.scopes : {};
    const flows: JsonObject = {};
    if (s.flow === "implicit") flows.implicit = { authorizationUrl: s.authorizationUrl ?? "", scopes };
    else if (s.flow === "password") flows.password = { tokenUrl: s.tokenUrl ?? "", scopes };
    else if (s.flow === "application") flows.clientCredentials = { tokenUrl: s.tokenUrl ?? "", scopes };
    else if (s.flow === "accessCode") flows.authorizationCode = { authorizationUrl: s.authorizationUrl ?? "", tokenUrl: s.tokenUrl ?? "", scopes };
    return { type: "oauth2", flows, ...desc };
  }
  return s;
}

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch"];

export function convertSwagger2(doc: JsonObject, warnings: string[]): JsonObject {
  const consumesTop = mediaTypes(doc.consumes, ["application/json"]);
  const producesTop = mediaTypes(doc.produces, ["application/json"]);
  const paramDefs = isObj(doc.parameters) ? doc.parameters : {};
  const bodyParams = new Set(Object.entries(paramDefs).filter(([, p]) => isObj(p) && (p.in === "body" || p.in === "formData")).map(([n]) => n));

  const out: JsonObject = { openapi: "3.0.3", info: doc.info ?? { title: "", version: "" } };
  // Servers: scheme + host + basePath. Without a host, a relative server resolves against the spec URL.
  const basePath = typeof doc.basePath === "string" ? doc.basePath : "";
  if (typeof doc.host === "string" && doc.host) {
    const schemes = mediaTypes(doc.schemes, ["https"]);
    out.servers = schemes.map((s) => ({ url: `${s}://${doc.host}${basePath}` }));
  } else out.servers = [{ url: basePath || "/" }];
  for (const k of ["tags", "externalDocs", "security"]) if (doc[k] !== undefined) out[k] = doc[k] as Json;
  for (const [k, v] of Object.entries(doc)) if (k.startsWith("x-")) out[k] = v;

  const components: JsonObject = {};
  if (isObj(doc.definitions)) components.schemas = Object.fromEntries(Object.entries(doc.definitions).map(([n, s]) => [n, schema(s, bodyParams)]));
  const parameters: JsonObject = {};
  const requestBodies: JsonObject = {};
  for (const [n, p] of Object.entries(paramDefs)) {
    if (!isObj(p)) continue;
    if (p.in === "body") requestBodies[n] = requestBodyFromBody(p, consumesTop, bodyParams);
    else if (p.in === "formData") requestBodies[n] = requestBodyFromForm([p], consumesTop, bodyParams);
    else parameters[n] = parameter(p, bodyParams);
  }
  if (Object.keys(parameters).length) components.parameters = parameters;
  if (Object.keys(requestBodies).length) components.requestBodies = requestBodies;
  if (isObj(doc.responses)) components.responses = Object.fromEntries(Object.entries(doc.responses).map(([n, r]) => [n, response(r, producesTop, bodyParams)]));
  if (isObj(doc.securityDefinitions)) components.securitySchemes = Object.fromEntries(Object.entries(doc.securityDefinitions).map(([n, s]) => [n, securityScheme(s)]));
  if (Object.keys(components).length) out.components = components;

  const paths: JsonObject = {};
  for (const [p, item] of Object.entries(isObj(doc.paths) ? doc.paths : {})) {
    if (!isObj(item)) continue;
    const shared = Array.isArray(item.parameters) ? item.parameters.filter(isObj) : [];
    const newItem: JsonObject = {};
    for (const [k, v] of Object.entries(item)) if (k.startsWith("x-") || k === "summary" || k === "description") newItem[k] = v;
    const sharedPlain = shared.filter((x) => x.in !== "body" && x.in !== "formData");
    if (sharedPlain.length) newItem.parameters = sharedPlain.map((x) => parameter(x, bodyParams));
    for (const m of METHODS) {
      const op = item[m];
      if (!isObj(op)) continue;
      const consumes = mediaTypes(op.consumes, consumesTop);
      const produces = mediaTypes(op.produces, producesTop);
      const own = Array.isArray(op.parameters) ? op.parameters.filter(isObj) : [];
      // Operation parameters override path-level ones with the same name and location.
      const all = [...shared.filter((s) => !own.some((o) => o.name === s.name && o.in === s.in)), ...own];
      const newOp: JsonObject = {};
      for (const [k, v] of Object.entries(op)) if (!["parameters", "responses", "consumes", "produces", "schemes"].includes(k)) newOp[k] = v;
      const plain = own.filter((x) => x.in !== "body" && x.in !== "formData");
      if (plain.length) newOp.parameters = plain.map((x) => parameter(x, bodyParams));
      const body = all.find((x) => x.in === "body");
      const form = all.filter((x) => x.in === "formData");
      const refBody = own.find((x) => typeof x.$ref === "string" && bodyParams.has(String(x.$ref).replace("#/parameters/", "")));
      if (body) newOp.requestBody = requestBodyFromBody(body, consumes, bodyParams);
      else if (form.length) newOp.requestBody = requestBodyFromForm(form, consumes, bodyParams);
      else if (refBody) newOp.requestBody = { $ref: rewriteRef(String(refBody.$ref), bodyParams) };
      if (refBody && Array.isArray(newOp.parameters)) newOp.parameters = newOp.parameters.filter((x) => !(isObj(x) && x.$ref === rewriteRef(String(refBody.$ref), bodyParams)));
      const responses: JsonObject = {};
      for (const [code, r] of Object.entries(isObj(op.responses) ? op.responses : {})) responses[code] = response(r, produces, bodyParams);
      newOp.responses = responses;
      newItem[m] = newOp;
    }
    paths[p] = newItem;
  }
  out.paths = paths;
  warnings.push("converted from Swagger 2.0 to OpenAPI 3.0");
  return out;
}
