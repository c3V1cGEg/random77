import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import { ID_PREFIX, newId, ScenarioIdSchema, SuiteIdSchema } from "../../shared/ids.js";
import {
  ScenarioMetaSchema,
  type Scenario,
  type ScenarioGap,
  type ScenarioMeta,
  type ScenarioRef,
  type ScenarioRevisionMeta,
} from "../../shared/scenario.js";
import { writeFileAtomic } from "../runs/store.js";
import { confinePath, redact } from "../security/index.js";
import { BLOCKING_ISSUES, validateScenario, type ScenarioIssue } from "./validator.js";

export const SCENARIO_DIR = "scenarios";
export const SCENARIO_META = "scenario.json";
const REVISION_FILE = /^r([1-9]\d{0,5})\.json$/;

export type ScenarioRepoErrorCode = "SCENARIO_NOT_FOUND" | "REVISION_NOT_FOUND" | "INVALID_SCENARIO" | "REVISION_EXISTS" | "NOT_APPROVABLE" | "INVALID" | "RUN_NOT_FINISHED";

export class ScenarioRepoError extends Error {
  constructor(
    message: string,
    readonly code: ScenarioRepoErrorCode,
    readonly issues: ScenarioIssue[] = [],
  ) {
    super(message);
    this.name = "ScenarioRepoError";
  }
}

export interface SaveInput {
  /** The scenario document; `id`, `suiteId` and `revision` are assigned by the repository. */
  doc: Record<string, unknown>;
  createdBy: string;
  /** Gaps found by the recorder; validator issues that are not blocking are added to them. */
  gaps?: ScenarioGap[];
  note?: string;
  /** For a new revision: indices into the previous revision's gaps that the author declares resolved. */
  resolve?: number[];
  now?: Date;
}

export interface ScenarioRevision {
  meta: ScenarioMeta;
  revision: ScenarioRevisionMeta;
  scenario: Scenario;
}

/** JSON with sorted keys, so parsed and hand-written copies of a step compare equal. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );
}

/** Each step's JSON by step ID, to tell whether a step changed between revisions. */
function stepsById(doc: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const cases = (doc as { cases?: unknown })?.cases;
  if (!Array.isArray(cases)) return out;
  for (const c of cases) {
    const steps = (c as { steps?: unknown })?.steps;
    if (!Array.isArray(steps)) continue;
    for (const st of steps) {
      const id = (st as { id?: unknown })?.id;
      if (typeof id === "string") out.set(id, canonical(st));
    }
  }
  return out;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Writes a file that must not exist yet; a revision is written once and never replaced. */
function writeOnce(file: string, data: string): void {
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new ScenarioRepoError(`${path.basename(file)} already exists`, "REVISION_EXISTS");
    throw e;
  }
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Scenarios on disk (RD4): `<artifactRoot>/scenarios/<suiteId>/<scenarioId>/r<n>.json`, one file per
 * revision written exactly once, plus `scenario.json` with the title, source run and revision states.
 * Every path is built from validated IDs and confined to the scenario root.
 */
export class ScenarioRepository {
  readonly root: string;
  private readonly index = new Map<string, ScenarioMeta>();

  constructor(artifactRoot: string) {
    this.root = path.join(artifactRoot, SCENARIO_DIR);
  }

  /** Rebuilds the index from `scenario.json` files; unreadable ones are skipped and returned. */
  load(): { loaded: number; skipped: string[] } {
    mkdirSync(this.root, { recursive: true });
    this.index.clear();
    const skipped: string[] = [];
    for (const suite of readdirSync(this.root, { withFileTypes: true })) {
      if (!suite.isDirectory() || !SuiteIdSchema.safeParse(suite.name).success) continue;
      for (const sc of readdirSync(path.join(this.root, suite.name), { withFileTypes: true })) {
        if (!sc.isDirectory() || !ScenarioIdSchema.safeParse(sc.name).success) continue;
        const rel = `${suite.name}/${sc.name}`;
        try {
          const meta = ScenarioMetaSchema.parse(JSON.parse(readFileSync(path.join(this.root, suite.name, sc.name, SCENARIO_META), "utf8")));
          if (meta.id !== sc.name || meta.suiteId !== suite.name) throw new Error("IDs do not match the folder");
          this.index.set(meta.id, meta);
        } catch {
          skipped.push(rel);
        }
      }
    }
    return { loaded: this.index.size, skipped };
  }

  list(filter: { suiteId?: string } = {}): ScenarioMeta[] {
    return [...this.index.values()].filter((m) => !filter.suiteId || m.suiteId === filter.suiteId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  meta(scenarioId: string): ScenarioMeta {
    const m = ScenarioIdSchema.safeParse(scenarioId).success ? this.index.get(scenarioId) : undefined;
    if (!m) throw new ScenarioRepoError(`scenario not found: ${scenarioId}`, "SCENARIO_NOT_FOUND");
    return m;
  }

  /** Creates a scenario with revision 1 (a draft). */
  create(suiteId: string, input: SaveInput): ScenarioRevision {
    if (!SuiteIdSchema.safeParse(suiteId).success) throw new ScenarioRepoError(`invalid suite ID: ${suiteId}`, "INVALID");
    const id = newId(ID_PREFIX.scenario);
    const { scenario, gaps, text } = this.prepare(input.doc, id, suiteId, 1, input.gaps);
    const dir = this.dir(suiteId, id, true);
    writeOnce(path.join(dir, "r1.json"), text);
    const now = (input.now ?? new Date()).toISOString();
    const meta: ScenarioMeta = {
      id,
      suiteId,
      title: scenario.title,
      ...(scenario.sourceRun ? { sourceRun: scenario.sourceRun } : {}),
      createdAt: now,
      revisions: [this.revMeta(1, now, input, text, gaps)],
    };
    this.saveMeta(meta);
    return { meta, revision: meta.revisions[0]!, scenario };
  }

  /**
   * Adds the next revision (a draft). Earlier revisions are never changed. Gaps of the previous
   * revision carry over (RD9) unless their step was changed or removed, or the author lists them in
   * `resolve`; validator issues are found again on the new content.
   */
  addRevision(scenarioId: string, input: SaveInput): ScenarioRevision {
    const meta = this.meta(scenarioId);
    const n = Math.max(...meta.revisions.map((r) => r.revision)) + 1;
    const prev = this.read(scenarioId);
    const resolve = new Set(input.resolve ?? []);
    for (const i of resolve)
      if (!Number.isInteger(i) || i < 0 || i >= prev.revision.gaps.length) throw new ScenarioRepoError(`revision ${prev.revision.revision} has no gap ${i}`, "INVALID");
    const before = stepsById(prev.scenario);
    const after = stepsById(input.doc);
    const carried: ScenarioGap[] = [];
    const resolved: ScenarioGap[] = [];
    prev.revision.gaps.forEach((g, i) => {
      if (resolve.has(i)) return void resolved.push(g);
      if (g.stepId) {
        const old = before.get(g.stepId);
        if (old !== undefined && old === after.get(g.stepId)) carried.push(g);
      } else if (!g.path) carried.push(g);
    });
    const { scenario, gaps, text } = this.prepare(input.doc, meta.id, meta.suiteId, n, [...carried, ...(input.gaps ?? [])]);
    writeOnce(path.join(this.dir(meta.suiteId, meta.id), `r${n}.json`), text);
    const rev: ScenarioRevisionMeta = { ...this.revMeta(n, (input.now ?? new Date()).toISOString(), input, text, gaps), ...(resolved.length ? { resolvedGaps: resolved } : {}) };
    const next: ScenarioMeta = { ...meta, title: scenario.title, revisions: [...meta.revisions, rev] };
    this.saveMeta(next);
    return { meta: next, revision: rev, scenario };
  }

  /** Reads a revision (default: the latest) and checks it against its recorded hash. */
  read(scenarioId: string, revision?: number): ScenarioRevision {
    const meta = this.meta(scenarioId);
    const rev = revision === undefined ? meta.revisions[meta.revisions.length - 1]! : meta.revisions.find((r) => r.revision === revision);
    if (!rev) throw new ScenarioRepoError(`scenario ${scenarioId} has no revision ${revision}`, "REVISION_NOT_FOUND");
    const file = confinePath(this.root, `${meta.suiteId}/${meta.id}/r${rev.revision}.json`);
    const text = readFileSync(file, "utf8");
    if (sha256(text) !== rev.sha256) throw new ScenarioRepoError(`revision ${rev.revision} of ${scenarioId} was changed on disk`, "INVALID_SCENARIO");
    const v = validateScenario(JSON.parse(text));
    if (!v.scenario) throw new ScenarioRepoError(`revision ${rev.revision} of ${scenarioId} is not a valid scenario`, "INVALID_SCENARIO", v.ok ? [] : v.issues);
    return { meta, revision: rev, scenario: v.scenario };
  }

  /** Latest approved revision, if any. */
  latestApproved(scenarioId: string): ScenarioRevisionMeta | undefined {
    return this.meta(scenarioId)
      .revisions.filter((r) => r.state === "approved")
      .at(-1);
  }

  /** Marks a revision approved (RD5). Its content does not change; one with gaps cannot be approved. */
  approve(scenarioId: string, revision: number, approvedBy: string, now = new Date()): ScenarioRevisionMeta {
    const { meta, revision: rev } = this.read(scenarioId, revision);
    if (rev.gaps.length) throw new ScenarioRepoError(`revision ${revision} has ${rev.gaps.length} open gap(s); resolve them in a new revision`, "NOT_APPROVABLE");
    if (rev.state === "approved") return rev;
    const approved: ScenarioRevisionMeta = { ...rev, state: "approved", approvedAt: now.toISOString(), approvedBy: redact(approvedBy).slice(0, 100) };
    this.saveMeta({ ...meta, revisions: meta.revisions.map((r) => (r.revision === revision ? approved : r)) });
    return approved;
  }

  /** The exact reference a replay run records. Only approved revisions can be replayed. */
  refFor(scenarioId: string, revision: number): ScenarioRef {
    const { revision: rev } = this.read(scenarioId, revision);
    if (rev.state !== "approved") throw new ScenarioRepoError(`revision ${revision} of ${scenarioId} is not approved`, "NOT_APPROVABLE");
    return { scenarioId, revision, sha256: rev.sha256 };
  }

  /** Copies the revision a replay uses into its run folder as `scenario.json`. */
  copyToRun(ref: ScenarioRef, runDir: string): string {
    const { meta, revision } = this.read(ref.scenarioId, ref.revision);
    if (revision.sha256 !== ref.sha256) throw new ScenarioRepoError("scenario reference does not match the stored revision", "INVALID_SCENARIO");
    const target = path.join(runDir, SCENARIO_META);
    copyFileSync(confinePath(this.root, `${meta.suiteId}/${meta.id}/r${ref.revision}.json`), target);
    return target;
  }

  // ---------------------------------------------------------------------------------------------

  private prepare(doc: Record<string, unknown>, id: string, suiteId: string, revision: number, recorderGaps: ScenarioGap[] = []) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ScenarioRepoError("a scenario is a JSON object", "INVALID_SCENARIO");
    const v = validateScenario({ ...doc, id, suiteId, revision });
    const issues = v.ok ? [] : v.issues;
    const blocking = issues.filter((i) => BLOCKING_ISSUES.has(i.code));
    if (!v.scenario || blocking.length) {
      throw new ScenarioRepoError(`scenario refused: ${(blocking[0] ?? issues[0])?.message ?? "invalid"}`, "INVALID_SCENARIO", blocking.length ? blocking : issues);
    }
    const known = new Set(recorderGaps.map((g) => `${g.code} ${g.path ?? ""}`));
    const fresh = issues.filter((i) => !known.has(`${i.code} ${i.path.slice(0, 200)}`));
    const gaps: ScenarioGap[] = [...recorderGaps, ...fresh.map((i) => ({ code: i.code, message: i.message, path: i.path.slice(0, 200) }))];
    return { scenario: v.scenario, gaps, text: JSON.stringify(v.scenario, null, 2) + "\n" };
  }

  private revMeta(n: number, at: string, input: SaveInput, text: string, gaps: ScenarioGap[]): ScenarioRevisionMeta {
    return { revision: n, state: "draft", createdAt: at, createdBy: redact(input.createdBy).slice(0, 100), sha256: sha256(text), gaps, ...(input.note ? { note: redact(input.note).slice(0, 1000) } : {}) };
  }

  private dir(suiteId: string, scenarioId: string, create = false): string {
    if (create) mkdirSync(path.join(this.root, suiteId, scenarioId), { recursive: true });
    return confinePath(this.root, `${suiteId}/${scenarioId}`);
  }

  private saveMeta(meta: ScenarioMeta): void {
    const parsed = ScenarioMetaSchema.parse(meta);
    writeFileAtomic(path.join(this.dir(meta.suiteId, meta.id), SCENARIO_META), JSON.stringify(parsed, null, 2) + "\n");
    this.index.set(meta.id, parsed);
  }

  /** Revision numbers present on disk (for diagnostics; the index is authoritative). */
  filesOnDisk(scenarioId: string): number[] {
    const meta = this.meta(scenarioId);
    const dir = this.dir(meta.suiteId, meta.id);
    return existsSync(dir)
      ? readdirSync(dir)
          .map((f) => REVISION_FILE.exec(f)?.[1])
          .filter((x): x is string => !!x)
          .map(Number)
          .sort((a, b) => a - b)
      : [];
  }
}
