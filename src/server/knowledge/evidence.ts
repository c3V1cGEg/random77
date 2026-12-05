import type { RunEvent } from "../../shared/events.js";
import { countResults, type RunRecord } from "../../shared/run.js";
import type { RunStore } from "../runs/store.js";
import { redact } from "../security/index.js";

/**
 * Evidence for knowledge extraction (plan 003 §7): the runs a human selected, and a bounded,
 * redacted bundle per run. Screenshots, evidence files and local paths are never returned.
 */

const MAX_TEXT = 1_000;
const MAX_PLAN = 6_000;
const ITEM_TYPES = new Set(["assertion", "defect", "note", "intervention", "instruction.queued"]);

/** Removes credentials, local file paths and screenshot references, and clips the text. */
export function scrub(text: string, max = MAX_TEXT): string {
  let t = redact(text)
    .replace(/(?<![\w:/.~-])(?:[A-Za-z]:[\\/]|~[\\/]|\/)(?:[^\s"'<>|\\/]+[\\/])+[^\s"'<>|]*/g, "[path]")
    .replace(/\b(?:screenshots|evidence|captures)\/\S+/g, "[file]");
  if (t.length > max) t = `${t.slice(0, max)} [... truncated]`;
  return t;
}

export interface SelectedRun {
  id: string;
  suite: string;
  name: string;
  task?: string;
  lifecycle: string;
  outcome?: string;
  startedAt: string;
  selectedAt: string;
  knowledgeRevision?: string;
  counts: Record<string, number>;
}

export function listSelected(store: RunStore, cursor = 0, limit = 20): { total: number; runs: SelectedRun[]; next?: number } {
  const all = store
    .listRuns()
    .filter((r) => r.extraction)
    .sort((a, b) => (a.extraction!.selectedAt < b.extraction!.selectedAt ? 1 : a.extraction!.selectedAt > b.extraction!.selectedAt ? -1 : a.id < b.id ? -1 : 1));
  const page = all.slice(cursor, cursor + limit);
  return {
    total: all.length,
    runs: page.map((r) => ({
      id: r.id,
      suite: scrub(r.suiteName, 200),
      name: scrub(r.name, 200),
      ...(r.task ? { task: scrub(r.task, 300) } : {}),
      lifecycle: r.lifecycle,
      ...(r.outcome ? { outcome: r.outcome } : {}),
      startedAt: r.startedAt,
      selectedAt: r.extraction!.selectedAt,
      ...(r.knowledge ? { knowledgeRevision: r.knowledge.revision.slice(0, 12) } : {}),
      counts: countResults(r.cases),
    })),
    ...(cursor + limit < all.length ? { next: cursor + limit } : {}),
  };
}

export interface EvidenceItem {
  seq: number;
  type: string;
  actor: string;
  caseId?: string;
  status?: string;
  summary: string;
  expected?: string;
  actual?: string;
  rules?: string[];
}

export interface EvidenceBundle {
  run: { id: string; suite: string; name: string; task?: string; environment?: string; lifecycle: string; outcome?: string; startedAt: string; knowledge?: { revision: string; state: string } };
  /** First page only. */
  plan?: string;
  cases?: { id: string; title: string; result: string; rules?: string[]; note?: string }[];
  followUps?: { rules: string[]; test: string; reason: string }[];
  /** Assertions, defects, human notes, instructions and interventions, in timeline order. */
  items: EvidenceItem[];
  total: number;
  next?: number;
}

/** One run's evidence. Items are paged with `cursor` (an offset) and `limit`. */
export function readEvidence(store: RunStore, run: RunRecord, cursor = 0, limit = 50): EvidenceBundle {
  const items = store.events(run.id).filter((e) => ITEM_TYPES.has(e.type) && (e.type !== "note" || e.actor === "human"));
  const page = items.slice(cursor, cursor + limit).map(item);
  const first = cursor === 0;
  const plan = first ? store.readPlan(run.id) : "";
  return {
    run: {
      id: run.id,
      suite: scrub(run.suiteName, 200),
      name: scrub(run.name, 200),
      ...(run.task ? { task: scrub(run.task, 2_000) } : {}),
      ...(run.environment ? { environment: scrub(run.environment, 200) } : {}),
      lifecycle: run.lifecycle,
      ...(run.outcome ? { outcome: run.outcome } : {}),
      startedAt: run.startedAt,
      ...(run.knowledge ? { knowledge: { revision: run.knowledge.revision.slice(0, 12), state: run.knowledge.state } } : {}),
    },
    ...(first && plan ? { plan: scrub(plan, MAX_PLAN) } : {}),
    ...(first
      ? {
          cases: run.cases.map((c) => ({
            id: c.id,
            title: scrub(c.title, 300),
            result: c.result,
            ...(c.rules?.length ? { rules: c.rules } : {}),
            ...(c.note ? { note: scrub(c.note, 500) } : {}),
          })),
          ...(run.followUps?.length ? { followUps: run.followUps.map((f) => ({ rules: f.rules, test: scrub(f.test, 500), reason: scrub(f.reason, 500) })) } : {}),
        }
      : {}),
    items: page,
    total: items.length,
    ...(cursor + limit < items.length ? { next: cursor + limit } : {}),
  };
}

function item(e: RunEvent): EvidenceItem {
  return {
    seq: e.seq,
    type: e.type === "instruction.queued" ? "instruction" : e.type,
    actor: e.actor,
    ...(e.caseId ? { caseId: e.caseId } : {}),
    ...(e.status ? { status: e.status } : {}),
    summary: scrub(e.summary),
    ...(e.expected ? { expected: scrub(e.expected) } : {}),
    ...(e.actual ? { actual: scrub(e.actual) } : {}),
    ...(e.rules?.length ? { rules: e.rules } : {}),
  };
}
