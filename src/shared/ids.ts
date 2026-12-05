import { z } from "zod";

/** Short, stable, prefixed identifiers. Prefixes keep ID kinds visually distinct in compact responses. */
export const ID_PREFIX = {
  suite: "s",
  scenario: "sc",
  run: "r",
  case: "c",
  step: "st",
  dialog: "d",
  operation: "op",
  instruction: "i",
  note: "n",
  ref: "e",
} as const;

const generated = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[a-z0-9]{6,16}$`), `expected ${prefix}_<id>`);

export const SuiteIdSchema = generated(ID_PREFIX.suite);
export const RunIdSchema = generated(ID_PREFIX.run);
export const ScenarioIdSchema = generated(ID_PREFIX.scenario);
export const DialogIdSchema = generated(ID_PREFIX.dialog);
export const OperationIdSchema = generated(ID_PREFIX.operation);
export const InstructionIdSchema = generated(ID_PREFIX.instruction);
/** Agent-chosen case IDs such as TC-01. */
export const CaseIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/);
/** Named browser sessions (e.g. requester, approver). */
export const SessionIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
/** Page/tab identity (decision D8): optional, defaults to the primary page p1. */
export const PageIdSchema = z.string().regex(/^p\d{1,4}$/);
export const PRIMARY_PAGE_ID = "p1";
/** Element references from snapshots: e<n>, scoped to session+page+snapshot generation. */
export const ElementRefSchema = z.string().regex(/^s\d{1,6}(?:f\d{1,4})?e\d{1,6}$/);

export function newId(prefix: string, length = 8): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `${prefix}_${out}`;
}
