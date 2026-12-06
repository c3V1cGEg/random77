import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { ID_PREFIX, newId } from "../../shared/ids.js";
import { MAX_SUMMARY_CHARS, RunEventSchema, type NewRunEvent, type RunEvent } from "../../shared/events.js";
import { RunRecordSchema, type ReplayInfo, type RunRecord } from "../../shared/run.js";
import type { RunMode } from "../../shared/status.js";
import { redact, scrubSecrets, truncate } from "../security/index.js";

export const RUN_FILES = { meta: "run.json", plan: "plan.md", steps: "steps.jsonl", report: "report.md" } as const;
export const RUN_DIRS = ["screenshots", "logs"] as const;
export type ArtifactKind = "screenshots" | "logs" | "traces" | "videos";

export class RunStoreError extends Error {
  constructor(
    message: string,
    readonly code: "RUN_NOT_FOUND" | "SUITE_NOT_FOUND" | "INVALID" = "INVALID",
  ) {
    super(message);
    this.name = "RunStoreError";
  }
}

export interface CreateRunInput {
  name: string;
  suiteId?: string;
  suiteName?: string;
  task?: string;
  mode?: RunMode;
  strategies?: string[];
  skillVersion?: string;
  environment?: string;
  plan?: string;
  resumeOf?: string;
  replay?: ReplayInfo;
  now?: Date;
}

export interface SuiteInfo {
  id: string;
  name: string;
  runIds: string[];
}

/** Durable write: temp file + fsync + atomic rename, so run.json is never half-written. */
export function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

/** Appends one line and fsyncs before returning, so acknowledged events survive a crash. */
function appendDurable(file: string, line: string): void {
  const fd = openSync(file, "a", 0o600);
  try {
    writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function slugify(text: string, max = 40): string {
  const s = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return s || "run";
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"); // 20261204T221121Z
}

/** Returns a filename in `dir` that does not exist yet: name.ext, name-2.ext, name-3.ext … */
export function uniqueFileName(dir: string, base: string, ext: string): string {
  const safe = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 80) || "file";
  const e = ext.startsWith(".") || ext === "" ? ext : `.${ext}`;
  let name = `${safe}${e}`;
  for (let i = 2; existsSync(path.join(dir, name)); i++) name = `${safe}-${i}${e}`;
  return name;
}

/** Parses steps.jsonl, tolerating a torn final line from a crash mid-write. */
export function parseEventLines(text: string): { events: RunEvent[]; torn: boolean } {
  const events: RunEvent[] = [];
  let torn = false;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    try {
      events.push(RunEventSchema.parse(JSON.parse(line)));
    } catch {
      if (i >= lines.length - 2) torn = true;
      else throw new RunStoreError(`corrupt event record at line ${i + 1}`);
    }
  }
  return { events, torn };
}

/**
 * Suites and runs on disk (§9). Each run owns `test-runs/<timestamp>-<slug>-<runId>/` with
 * plan.md, run.json, steps.jsonl, screenshots/, logs/ and optional traces/ and videos/. Every write is
 * durable before the call returns, so an interruption never loses evidence already recorded.
 * The suite/run index is rebuilt from run.json files on load.
 */
export class RunStore {
  private runs = new Map<string, RunRecord>();
  private suites = new Map<string, SuiteInfo>();
  private readonly emitter = new EventEmitter();

  constructor(readonly root: string) {
    this.emitter.setMaxListeners(0);
  }

  /** Rebuilds the index from disk. Returns runs whose event log needed repair. */
  load(): { loaded: number; repaired: string[]; skipped: string[] } {
    mkdirSync(this.root, { recursive: true });
    this.runs.clear();
    this.suites.clear();
    const repaired: string[] = [];
    const synced: string[] = [];
    const skipped: string[] = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(this.root, entry.name);
      const metaFile = path.join(dir, RUN_FILES.meta);
      if (!existsSync(metaFile)) continue;
      let rec: RunRecord;
      try {
        rec = RunRecordSchema.parse(JSON.parse(readFileSync(metaFile, "utf8")));
      } catch {
        skipped.push(entry.name);
        continue;
      }
      rec.dir = entry.name;
      const stepsFile = path.join(dir, RUN_FILES.steps);
      if (existsSync(stepsFile)) {
        const { events, torn } = parseEventLines(readFileSync(stepsFile, "utf8"));
        const last = events.at(-1)?.seq ?? 0;
        if (torn) {
          // Drop the torn tail so later appends start on a clean line.
          writeFileAtomic(stepsFile, events.map((e) => JSON.stringify(e) + "\n").join(""));
          repaired.push(rec.id);
        }
        if (last !== rec.lastSeq) {
          // run.json is not rewritten on every append; the event log is authoritative. Catching up
          // is routine after any shutdown and is not reported as a repair.
          rec.lastSeq = last;
          if (!repaired.includes(rec.id)) synced.push(rec.id);
        }
      }
      this.index(rec);
    }
    for (const id of [...repaired, ...synced]) this.persist(this.get(id));
    return { loaded: this.runs.size, repaired, skipped };
  }

  private index(rec: RunRecord): void {
    this.runs.set(rec.id, rec);
    const suite = this.suites.get(rec.suiteId) ?? { id: rec.suiteId, name: rec.suiteName, runIds: [] };
    if (!suite.runIds.includes(rec.id)) suite.runIds.push(rec.id);
    suite.runIds.sort((a, b) => this.runs.get(a)!.startedAt.localeCompare(this.runs.get(b)!.startedAt));
    this.suites.set(suite.id, suite);
  }

  listSuites(): SuiteInfo[] {
    return [...this.suites.values()].map((s) => ({ ...s, runIds: [...s.runIds] }));
  }

  getSuite(id: string): SuiteInfo {
    const s = this.suites.get(id);
    if (!s) throw new RunStoreError(`suite ${id} not found`, "SUITE_NOT_FOUND");
    return { ...s, runIds: [...s.runIds] };
  }

  findSuiteByName(name: string): SuiteInfo | undefined {
    const n = name.trim().toLowerCase();
    return [...this.suites.values()].find((s) => s.name.toLowerCase() === n);
  }

  /** Runs, newest first. */
  listRuns(filter: { suiteId?: string } = {}): RunRecord[] {
    return [...this.runs.values()]
      .filter((r) => !filter.suiteId || r.suiteId === filter.suiteId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  }

  has(runId: string): boolean {
    return this.runs.has(runId);
  }

  get(runId: string): RunRecord {
    const r = this.runs.get(runId);
    if (!r) throw new RunStoreError(`run ${runId} not found`, "RUN_NOT_FOUND");
    return r;
  }

  runDir(runId: string): string {
    return path.join(this.root, this.get(runId).dir);
  }

  createRun(input: CreateRunInput): RunRecord {
    const now = input.now ?? new Date();
    let suiteId = input.suiteId;
    let suiteName = input.suiteName?.trim();
    if (suiteId) {
      const s = this.getSuite(suiteId);
      suiteName = s.name;
    } else {
      const existing = suiteName ? this.findSuiteByName(suiteName) : undefined;
      suiteId = existing?.id ?? newId(ID_PREFIX.suite);
      suiteName = existing?.name ?? suiteName ?? input.name;
    }
    const id = newId(ID_PREFIX.run);
    const dirName = `${stamp(now)}-${slugify(input.name)}-${id}`;
    const dir = path.join(this.root, dirName);
    mkdirSync(dir, { recursive: true });
    for (const d of RUN_DIRS) mkdirSync(path.join(dir, d), { recursive: true });
    const iso = now.toISOString();
    const rec: RunRecord = RunRecordSchema.parse({
      id,
      suiteId,
      suiteName,
      name: input.name,
      ...(input.task ? { task: input.task } : {}),
      dir: dirName,
      mode: input.mode ?? "interactive",
      lifecycle: "active",
      control: "RUNNING",
      stepMode: false,
      plan: { state: input.plan ? "awaiting_approval" : "none", revision: input.plan ? 1 : 0 },
      strategies: input.strategies ?? [],
      ...(input.skillVersion ? { skillVersion: input.skillVersion } : {}),
      ...(input.environment ? { environment: input.environment } : {}),
      lastSeq: 0,
      createdAt: iso,
      startedAt: iso,
      ...(input.resumeOf ? { resumeOf: input.resumeOf } : {}),
      ...(input.replay ? { replay: input.replay } : {}),
    });
    writeFileAtomic(path.join(dir, RUN_FILES.plan), input.plan ?? "");
    appendDurable(path.join(dir, RUN_FILES.steps), "");
    this.persist(rec);
    this.index(rec);
    return rec;
  }

  /** Applies a change to run metadata and persists run.json atomically. */
  update(runId: string, change: (r: RunRecord) => void): RunRecord {
    const rec = this.get(runId);
    const draft = structuredClone(rec);
    change(draft);
    const next = RunRecordSchema.parse(draft);
    next.id = rec.id;
    next.dir = rec.dir;
    next.lastSeq = rec.lastSeq;
    this.persist(next);
    this.runs.set(runId, next);
    this.emitter.emit("run", next);
    return next;
  }

  /** Deletes a run: its folder with all files, and its index entries. A suite without runs is removed. */
  deleteRun(runId: string): void {
    const rec = this.get(runId);
    if (!rec.dir || path.basename(rec.dir) !== rec.dir || rec.dir === "..") throw new RunStoreError(`run ${runId} has no valid folder`, "RUN_NOT_FOUND");
    const dir = path.join(this.root, rec.dir);
    // Remove run.json first: a failed delete then leaves no half-loaded run at the next start.
    rmSync(path.join(dir, RUN_FILES.meta), { force: true });
    rmSync(dir, { recursive: true, force: true });
    this.runs.delete(runId);
    const suite = this.suites.get(rec.suiteId);
    if (suite) {
      suite.runIds = suite.runIds.filter((id) => id !== runId);
      if (suite.runIds.length === 0) this.suites.delete(suite.id);
    }
  }

  private persist(rec: RunRecord): void {
    writeFileAtomic(path.join(this.root, rec.dir, RUN_FILES.meta), JSON.stringify(rec, null, 2) + "\n");
  }

  readPlan(runId: string): string {
    const f = path.join(this.runDir(runId), RUN_FILES.plan);
    return existsSync(f) ? readFileSync(f, "utf8") : "";
  }

  writePlan(runId: string, markdown: string): void {
    writeFileAtomic(path.join(this.runDir(runId), RUN_FILES.plan), markdown);
  }

  /** Writes a run-level text file (report.md, plan revisions) durably. */
  writeRunFile(runId: string, name: string, content: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(name)) throw new RunStoreError(`invalid file name ${name}`);
    const f = path.join(this.runDir(runId), name);
    writeFileAtomic(f, content);
    return name;
  }

  /** Reserves a collision-safe artifact path inside the run directory; returns absolute and run-relative paths. */
  artifactPath(runId: string, kind: ArtifactKind, base: string, ext: string): { file: string; rel: string } {
    const dir = path.join(this.runDir(runId), kind);
    mkdirSync(dir, { recursive: true });
    const name = uniqueFileName(dir, base, ext);
    return { file: path.join(dir, name), rel: `${kind}/${name}` };
  }

  /** Appends a sanitized event with the next sequence number; durable before returning. */
  append(runId: string, ev: NewRunEvent, now = new Date()): RunEvent {
    const rec = this.get(runId);
    const clean = (s: string | undefined, max: number) => (s === undefined ? undefined : truncate(redact(s), max));
    const event = RunEventSchema.parse({
      ...ev,
      seq: rec.lastSeq + 1,
      ts: now.toISOString(),
      runId,
      summary: clean(ev.summary, MAX_SUMMARY_CHARS),
      ...(ev.expected !== undefined ? { expected: clean(ev.expected, 2000) } : {}),
      ...(ev.actual !== undefined ? { actual: clean(ev.actual, 2000) } : {}),
    });
    // Structured data is not redacted field by field; secret values are scrubbed from the whole line.
    const raw = JSON.stringify(event);
    const line = scrubSecrets(raw);
    if (line !== raw) Object.assign(event, JSON.parse(line) as RunEvent);
    appendDurable(path.join(this.root, rec.dir, RUN_FILES.steps), line + "\n");
    rec.lastSeq = event.seq;
    this.emitter.emit("event", event);
    return event;
  }

  /** Reads persisted events after `afterSeq` (exclusive), in order, at most `limit`. */
  events(runId: string, opts: { afterSeq?: number; limit?: number; types?: readonly string[]; caseId?: string } = {}): RunEvent[] {
    const f = path.join(this.runDir(runId), RUN_FILES.steps);
    if (!existsSync(f)) return [];
    const after = opts.afterSeq ?? 0;
    const limit = opts.limit ?? Number.POSITIVE_INFINITY;
    const out: RunEvent[] = [];
    for (const e of parseEventLines(readFileSync(f, "utf8")).events) {
      if (e.seq <= after) continue;
      if (opts.types && !opts.types.includes(e.type)) continue;
      if (opts.caseId && e.caseId !== opts.caseId) continue;
      out.push(e);
      if (out.length >= limit) break;
    }
    return out;
  }

  onEvent(listener: (e: RunEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  onRun(listener: (r: RunRecord) => void): () => void {
    this.emitter.on("run", listener);
    return () => this.emitter.off("run", listener);
  }

  /** Size in bytes of a run-relative file, or undefined when it does not exist. */
  fileSize(runId: string, rel: string): number | undefined {
    const f = path.join(this.runDir(runId), rel);
    return existsSync(f) ? statSync(f).size : undefined;
  }
}
