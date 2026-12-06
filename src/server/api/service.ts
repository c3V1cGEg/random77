import path from "node:path";
import type { AppConfig } from "../config/index.js";
import { isUrlAllowed } from "../security/policy.js";
import { ApiClient } from "./client.js";
import { SpecIndex } from "./spec/index.js";
import { SpecValidator } from "./spec/validate.js";
import { isObject, type JsonObject, type LoadedSpec } from "./spec/loader.js";
import { SpecStore, specIdFor, type SaveResult, type StoredSpec } from "./spec/store.js";

/**
 * The API testing state of the server (plan 004): the spec store, the operation indexes and the
 * spec revision each run uses. A run uses one revision of a spec from its first use to its end
 * (§4.2); a newer revision only gives a notice.
 */

export interface SpecSummary {
  id: string;
  title?: string;
  version?: string;
  revision: string;
  operations: number;
  baseUrl?: string;
  sourceUrl?: string;
  warnings?: string[];
}

export interface RunSpecRef {
  id: string;
  revision: string;
  version?: string;
  sha256: string;
  sourceUrl?: string;
}

/** The first server URL that the policy allows, resolved against the spec URL; else the origin of the spec URL. */
export function baseUrlFor(document: JsonObject, sourceUrl: string | undefined, allowedDomains: readonly string[]): string | undefined {
  const servers = Array.isArray(document.servers) ? document.servers.filter(isObject) : [];
  const http = sourceUrl && /^https?:/i.test(sourceUrl) ? sourceUrl : undefined;
  for (const s of servers) {
    if (typeof s.url !== "string") continue;
    // Server variables take their default values.
    const vars = isObject(s.variables) ? s.variables : {};
    const raw = s.url.replace(/\{([^}]+)\}/g, (m, name: string) => {
      const v = vars[name];
      return isObject(v) && typeof v.default === "string" ? v.default : m;
    });
    if (/\{/.test(raw)) continue;
    let url: string;
    try {
      url = new URL(raw, http).toString();
    } catch {
      continue;
    }
    if (isUrlAllowed(url, allowedDomains) && url !== "about:blank") return url.replace(/\/$/, "");
  }
  return http ? new URL(http).origin : undefined;
}

export class ApiService {
  readonly store: SpecStore;
  readonly client: ApiClient;
  private readonly indexes = new Map<string, SpecIndex>();
  private readonly validators = new Map<string, SpecValidator>();
  /** runId → specId → revision. */
  private readonly runSpecs = new Map<string, Map<string, RunSpecRef>>();

  constructor(
    private readonly config: AppConfig,
    /** Called when a run pins a revision, to record the run's specs in run.json. */
    private readonly onPin: (runId: string, refs: RunSpecRef[]) => void = () => {},
  ) {
    this.client = new ApiClient(() => this.config);
    this.store = new SpecStore(path.join(config.dataDir, "api-specs"), config.api.specRetention, (id) => this.revisionsInUse(id));
  }

  private revisionsInUse(id: string): Set<string> {
    const out = new Set<string>();
    for (const m of this.runSpecs.values()) {
      const r = m.get(id);
      if (r) out.add(r.revision);
    }
    return out;
  }

  /** Stores a loaded spec under its ID and pins its revision to the run when the run has none yet. */
  save(name: string, spec: LoadedSpec, sourceUrl: string | undefined, runId?: string): { saved: SaveResult; summary: SpecSummary; notices: string[] } {
    const id = specIdFor(name, sourceUrl);
    const saved = this.store.save(id, spec, sourceUrl);
    const notices = [...saved.notices];
    if (runId) {
      const pinned = this.runSpecs.get(runId)?.get(id);
      if (!pinned) this.pin(runId, id, saved.revision.revision);
      else if (pinned.revision !== saved.revision.revision) notices.push(`a newer revision ${saved.revision.revision} of ${id} exists; this run keeps ${pinned.revision}`);
    }
    const stored = this.store.get(id, saved.revision.revision)!;
    return { saved, summary: this.summarize(stored), notices };
  }

  summarize(s: StoredSpec): SpecSummary {
    const idx = this.indexOf(s);
    const base = baseUrlFor(s.document, s.revision.sourceUrl ?? s.meta.sourceUrl, this.config.policy.allowedDomains);
    return {
      id: s.meta.id,
      ...(s.meta.title ? { title: s.meta.title } : {}),
      ...(s.revision.version ? { version: s.revision.version } : {}),
      revision: s.revision.revision,
      operations: idx.operations.length,
      ...(base ? { baseUrl: base } : {}),
      ...(s.meta.sourceUrl ? { sourceUrl: s.meta.sourceUrl } : {}),
      ...(s.revision.warnings.length ? { warnings: s.revision.warnings.slice(0, 10) } : {}),
    };
  }

  pin(runId: string, id: string, revision: string): RunSpecRef | undefined {
    const s = this.store.get(id, revision);
    if (!s) return undefined;
    const ref: RunSpecRef = {
      id,
      revision,
      ...(s.revision.version ? { version: s.revision.version } : {}),
      sha256: s.revision.sha256,
      ...((s.revision.sourceUrl ?? s.meta.sourceUrl) ? { sourceUrl: s.revision.sourceUrl ?? s.meta.sourceUrl } : {}),
    };
    let m = this.runSpecs.get(runId);
    if (!m) this.runSpecs.set(runId, (m = new Map()));
    m.set(id, ref);
    this.onPin(runId, [...m.values()]);
    return ref;
  }

  runSpecsOf(runId: string): RunSpecRef[] {
    return [...(this.runSpecs.get(runId)?.values() ?? [])];
  }

  /** Restores the pins of a run (from run.json after a restart). */
  restoreRun(runId: string, refs: RunSpecRef[]): void {
    this.runSpecs.set(runId, new Map(refs.map((r) => [r.id, r])));
  }

  forgetRun(runId: string): void {
    this.runSpecs.delete(runId);
    this.client.forgetRun(runId);
  }

  async dispose(): Promise<void> {
    await this.client.dispose();
  }

  validatorOf(s: StoredSpec): SpecValidator {
    const key = `${s.meta.id}\u0000${s.revision.revision}`;
    let v = this.validators.get(key);
    if (!v) {
      if (this.validators.size > 20) this.validators.delete(this.validators.keys().next().value!);
      v = new SpecValidator(s.document);
      this.validators.set(key, v);
    }
    return v;
  }

  /** The revision a run uses (pinned on first use), or the latest without a run. */
  resolve(id: string, runId?: string): StoredSpec | undefined {
    if (runId) {
      const pinned = this.runSpecs.get(runId)?.get(id);
      if (pinned) return this.store.get(id, pinned.revision);
      const latest = this.store.get(id);
      if (latest) this.pin(runId, id, latest.revision.revision);
      return latest;
    }
    return this.store.get(id);
  }

  indexOf(s: StoredSpec): SpecIndex {
    const key = `${s.meta.id}\u0000${s.revision.revision}`;
    let idx = this.indexes.get(key);
    if (!idx) {
      if (this.indexes.size > 50) this.indexes.delete(this.indexes.keys().next().value!);
      idx = new SpecIndex(s.document);
      this.indexes.set(key, idx);
    }
    return idx;
  }
}
