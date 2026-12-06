import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../../runs/store.js";
import type { JsonObject, LoadedSpec, SpecFormat } from "./loader.js";

/**
 * The local spec store (plan 004 §4.2): `<dataDir>/api-specs/<spec-id>/`. `info.version` is the
 * revision key. Content that changes without a version change becomes `<version>+<hash6>`, with a
 * warning. A spec without a version uses the hash only. Nobody edits the store by hand.
 */

export interface SpecRevision {
  revision: string;
  version?: string;
  sha256: string;
  format: SpecFormat;
  savedAt: string;
  sourceUrl?: string;
  /** The content changed, but `info.version` did not. */
  changedWithoutVersion?: boolean;
  /** The document has no `info.version`. */
  noVersion?: boolean;
  warnings: string[];
}

export interface SpecMeta {
  id: string;
  title?: string;
  sourceUrl?: string;
  /** Oldest first. */
  revisions: SpecRevision[];
  /** The revision most recently read from the source. */
  latest: string;
  problems?: string[];
}

export interface SaveResult {
  id: string;
  revision: SpecRevision;
  /** False when the same content was stored already. */
  isNew: boolean;
  /** Warnings for the human and the agent (a changed spec without a version change, no version). */
  notices: string[];
}

export interface StoredSpec {
  meta: SpecMeta;
  revision: SpecRevision;
  document: JsonObject;
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9.-]{1,253}(-\d{1,5})?$|^[a-z0-9][a-z0-9._-]{0,63}$/;

export function slug(text: string): string {
  return (
    text
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "api"
  );
}

/** The spec ID: the group name or the title, in lower case with hyphens, plus the host (`orders@test.app.example`). */
export function specIdFor(name: string, sourceUrl?: string): string {
  let host = "";
  try {
    if (sourceUrl && /^https?:/i.test(sourceUrl)) {
      const u = new URL(sourceUrl);
      host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/:/g, "-") + (u.port ? `-${u.port}` : "");
    }
  } catch {
    host = "";
  }
  return host ? `${slug(name)}@${host}` : slug(name);
}

export function isSpecId(id: string): boolean {
  return ID_RE.test(id);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A file name for a revision; versions can hold characters that are not safe in file names. */
function fileBase(revision: string): string {
  return revision.replace(/[^A-Za-z0-9._+-]/g, "_");
}

export class SpecStore {
  constructor(
    readonly root: string,
    private readonly retention: number,
    /** Revisions a run or a scenario refers to; they are never removed. */
    private readonly inUse: (id: string) => ReadonlySet<string> = () => new Set(),
  ) {}

  private dir(id: string): string {
    if (!isSpecId(id)) throw new Error(`invalid spec id: ${id}`);
    return path.join(this.root, id);
  }

  meta(id: string): SpecMeta | undefined {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir(id), "meta.json"), "utf8")) as SpecMeta;
    } catch {
      return undefined;
    }
  }

  list(): SpecMeta[] {
    if (!fs.existsSync(this.root)) return [];
    return fs
      .readdirSync(this.root)
      .filter(isSpecId)
      .map((id) => this.meta(id))
      .filter((m): m is SpecMeta => !!m)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** One revision (the latest when not named), with its converted document. */
  get(id: string, revision?: string): StoredSpec | undefined {
    const meta = this.meta(id);
    if (!meta) return undefined;
    const rev = meta.revisions.find((r) => r.revision === (revision ?? meta.latest));
    if (!rev) return undefined;
    try {
      const document = JSON.parse(fs.readFileSync(path.join(this.dir(id), `${fileBase(rev.revision)}.json`), "utf8")) as JsonObject;
      return { meta, revision: rev, document };
    } catch {
      return undefined;
    }
  }

  original(id: string, revision: string): JsonObject | undefined {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir(id), `${fileBase(revision)}.original.json`), "utf8")) as JsonObject;
    } catch {
      return undefined;
    }
  }

  /** Stores a spec that was just read. The same content gives the stored revision back. */
  save(id: string, spec: LoadedSpec, sourceUrl?: string): SaveResult {
    const dir = this.dir(id);
    fs.mkdirSync(dir, { recursive: true });
    const hash = sha256(JSON.stringify(spec.original));
    const meta: SpecMeta = this.meta(id) ?? { id, revisions: [], latest: "" };
    meta.title = spec.title ?? meta.title;
    if (sourceUrl) meta.sourceUrl = sourceUrl;
    delete meta.problems;
    const notices: string[] = [];
    const same = meta.revisions.find((r) => r.sha256 === hash);
    if (same) {
      meta.latest = same.revision;
      writeFileAtomic(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
      return { id, revision: same, isNew: false, notices: this.noticesOf(same) };
    }
    const short = hash.slice(0, 6);
    let revision: string;
    const extra: Partial<SpecRevision> = {};
    if (!spec.version) {
      revision = short;
      extra.noVersion = true;
    } else if (meta.revisions.some((r) => r.version === spec.version)) {
      revision = `${spec.version}+${short}`;
      extra.changedWithoutVersion = true;
    } else revision = spec.version;
    const rev: SpecRevision = {
      revision,
      ...(spec.version ? { version: spec.version } : {}),
      sha256: hash,
      format: spec.format,
      savedAt: new Date().toISOString(),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...extra,
      warnings: spec.warnings,
    };
    writeFileAtomic(path.join(dir, `${fileBase(revision)}.json`), JSON.stringify(spec.document));
    writeFileAtomic(path.join(dir, `${fileBase(revision)}.original.json`), JSON.stringify(spec.original));
    meta.revisions.push(rev);
    meta.latest = revision;
    this.prune(meta);
    writeFileAtomic(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
    notices.push(...this.noticesOf(rev));
    return { id, revision: rev, isNew: true, notices };
  }

  /** Records a load problem (shown on the API page) without changing the revisions. */
  recordProblem(id: string, problem: string, sourceUrl?: string): void {
    const dir = this.dir(id);
    const meta = this.meta(id);
    if (!meta) return;
    meta.problems = [problem];
    if (sourceUrl) meta.sourceUrl = sourceUrl;
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
  }

  private noticesOf(r: SpecRevision): string[] {
    const out: string[] = [];
    if (r.changedWithoutVersion) out.push(`spec changed without a version change: stored as ${r.revision}`);
    if (r.noVersion) out.push(`the spec has no info.version: the revision is its hash ${r.revision}`);
    return out;
  }

  private prune(meta: SpecMeta): void {
    const keep = this.inUse(meta.id);
    while (meta.revisions.length > this.retention) {
      const idx = meta.revisions.findIndex((r) => r.revision !== meta.latest && !keep.has(r.revision));
      if (idx < 0) break;
      const [gone] = meta.revisions.splice(idx, 1);
      for (const f of [`${fileBase(gone!.revision)}.json`, `${fileBase(gone!.revision)}.original.json`]) fs.rmSync(path.join(this.dir(meta.id), f), { force: true });
    }
  }
}
