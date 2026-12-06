import type { ApiService } from "../service.js";
import { baseUrlFor } from "../service.js";
import { isObject, type Json } from "../spec/loader.js";
import type { SpecIndex } from "../spec/index.js";
import type { SchemeInfo } from "./service.js";
import type { AuthDefinition } from "./store.js";
import { normalizeOrigin } from "./vault.js";

/**
 * The check request of an auth (plan 004 §6.3): one `GET` to the auth's check operation, by default a
 * `GET` operation of a spec for the auth's origin that needs authentication and has no required
 * parameters (for example `/me`).
 */

export interface CheckTarget {
  url: string;
  /** operationId or `GET /path`. */
  operation: string;
  schemes: Record<string, SchemeInfo>;
}

/** True when the operation has a path template or a required parameter. */
function needsParameters(idx: SpecIndex, path: string, method: string): boolean {
  if (path.includes("{")) return true;
  const item = idx.deref(isObject(idx.document.paths) ? (idx.document.paths as Record<string, Json>)[path] : undefined);
  if (!isObject(item)) return true;
  const op = item[method];
  const params = [...(Array.isArray(item.parameters) ? item.parameters : []), ...(isObject(op) && Array.isArray(op.parameters) ? op.parameters : [])];
  if (params.some((p) => { const d = idx.deref(p); return isObject(d) && d.required === true; })) return true;
  return isObject(op) && isObject(idx.deref(op.requestBody)) && (idx.deref(op.requestBody) as Record<string, Json>).required === true;
}

/** The check operation of an auth, or undefined when no spec of its origin has one. */
export function findCheckTarget(api: ApiService, def: AuthDefinition, allowedDomains: readonly string[]): CheckTarget | undefined {
  const origin = normalizeOrigin(def.origin);
  const ids = def.check ? [def.check.specId] : api.store.list().map((m) => m.id);
  for (const id of ids) {
    const s = api.resolve(id);
    if (!s) continue;
    const base = baseUrlFor(s.document, s.revision.sourceUrl ?? s.meta.sourceUrl, allowedDomains);
    let baseOrigin: string;
    try {
      baseOrigin = normalizeOrigin(new URL(base ?? "").origin);
    } catch {
      continue;
    }
    if (baseOrigin !== origin) continue;
    const idx = api.indexOf(s);
    const candidates = def.check
      ? idx.operations.filter((o) => o.id === def.check!.operationId || o.operationId === def.check!.operationId)
      : idx.operations.filter((o) => o.method === "get" && o.authenticated && !o.deprecated && !needsParameters(idx, o.path, o.method));
    const mine = candidates.find((o) => def.schemes?.some((n) => o.security.includes(n))) ?? candidates[0];
    if (!mine || mine.method !== "get") continue;
    return { url: `${base!.replace(/\/+$/, "")}${mine.path}`, operation: mine.operationId ?? `GET ${mine.path}`, schemes: idx.securitySchemes() as Record<string, SchemeInfo> };
  }
  return undefined;
}

const SUBJECT_FIELDS = ["preferred_username", "username", "email", "sub"] as const;

/** The subject for the panel: from the allowed claims, else from the allowed fields of a JSON body. */
export function subjectOf(claims: Record<string, unknown> | undefined, body: string): string | undefined {
  for (const f of SUBJECT_FIELDS) if (typeof claims?.[f] === "string") return claims[f] as string;
  try {
    const j = JSON.parse(body) as unknown;
    if (isObject(j as Json)) for (const f of SUBJECT_FIELDS) if (typeof (j as Record<string, unknown>)[f] === "string") return ((j as Record<string, unknown>)[f] as string).slice(0, 100);
  } catch {
    /* not JSON */
  }
  return undefined;
}
