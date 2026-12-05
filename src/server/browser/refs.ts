/**
 * Element references from AI snapshots, scoped to one session+page and invalidated when that page
 * navigates or is manually changed (§4, §6). Playwright numbers refs per page (e12, f1e3), so the
 * same text exists in every session; the agent sees them prefixed with a scope tag (s2e12) that is
 * unique per session/page for the lifetime of the server. A ref from another session or page is
 * rejected as such instead of silently hitting an element with the same number.
 */
export interface RefScope {
  generation: number;
  refs: Set<string>;
  /** Role and accessible name each ref had in the snapshot that issued it. */
  info: Map<string, RefInfo>;
}

/** How a snapshot line described the element behind a ref. */
export interface RefInfo {
  role: string;
  name?: string;
}

export class RefRegistry {
  private scopes = new Map<string, RefScope>();
  private generations = new Map<string, number>();
  private tags = new Map<string, number>();
  private tagOwners = new Map<number, string>();

  private key(sessionId: string, pageId: string): string {
    return `${sessionId}/${pageId}`;
  }

  generation(sessionId: string, pageId: string): number {
    return this.generations.get(this.key(sessionId, pageId)) ?? 0;
  }

  /** Records refs emitted by a snapshot of the current generation (merged with earlier scoped snapshots). */
  record(sessionId: string, pageId: string, refs: Iterable<string>, info?: ReadonlyMap<string, RefInfo>): void {
    const k = this.key(sessionId, pageId);
    const gen = this.generation(sessionId, pageId);
    let scope = this.scopes.get(k);
    if (!scope || scope.generation !== gen) {
      scope = { generation: gen, refs: new Set(), info: new Map() };
      this.scopes.set(k, scope);
    }
    for (const r of refs) scope.refs.add(r);
    if (info) for (const [r, i] of info) scope.info.set(r, i);
  }

  /** Role and name of a valid ref, as its snapshot described it. */
  info(sessionId: string, pageId: string, ref: string): RefInfo | undefined {
    return this.isValid(sessionId, pageId, ref) ? this.scopes.get(this.key(sessionId, pageId))?.info.get(ref) : undefined;
  }

  /** Invalidates all refs of a page (navigation, manual intervention, page closed). */
  invalidate(sessionId: string, pageId: string): void {
    const k = this.key(sessionId, pageId);
    this.generations.set(k, this.generation(sessionId, pageId) + 1);
    this.scopes.delete(k);
  }

  invalidateSession(sessionId: string): void {
    for (const k of [...this.scopes.keys(), ...this.generations.keys()]) {
      if (k.startsWith(`${sessionId}/`)) {
        this.generations.set(k, (this.generations.get(k) ?? 0) + 1);
        this.scopes.delete(k);
      }
    }
  }

  invalidateAll(): void {
    for (const k of new Set([...this.scopes.keys(), ...this.generations.keys()])) this.generations.set(k, (this.generations.get(k) ?? 0) + 1);
    this.scopes.clear();
  }

  isValid(sessionId: string, pageId: string, ref: string): boolean {
    const scope = this.scopes.get(this.key(sessionId, pageId));
    return !!scope && scope.generation === this.generation(sessionId, pageId) && scope.refs.has(ref);
  }

  /** Stable scope tag of a session/page (never reused, also after the session closes). */
  tag(sessionId: string, pageId: string): number {
    const k = this.key(sessionId, pageId);
    let t = this.tags.get(k);
    if (t === undefined) {
      t = this.tags.size + 1;
      this.tags.set(k, t);
      this.tagOwners.set(t, k);
    }
    return t;
  }

  /** "session/page" that issued a tagged ref, if it was issued by this server. */
  ownerOf(ref: string): string | undefined {
    const m = /^s(\d+)/.exec(ref);
    return m ? this.tagOwners.get(Number(m[1])) : undefined;
  }

  /** Prefixes every ref in a snapshot with the scope tag of its session/page. */
  tagSnapshot(sessionId: string, pageId: string, snapshot: string): string {
    const t = this.tag(sessionId, pageId);
    return snapshot.replace(/\[ref=((?:f\d+)?e\d+)\]/g, `[ref=s${t}$1]`);
  }
}

/** Playwright's own ref (e12, f1e3) behind a tagged ref (s2e12). */
export function rawRef(ref: string): string {
  return ref.replace(/^s\d+/, "");
}

/**
 * Containers and table cells: agents target them by role+name (a cell's name is its text) or not at
 * all, so their refs are omitted.
 */
const UNREFFED_ROLES = new Set(["generic", "rowgroup", "paragraph", "list", "cell", "columnheader", "rowheader"]);

/**
 * Drops output that costs tokens without helping the agent: `[cursor=pointer]` markers and refs on
 * containers and table cells (refs are about a third of a typical snapshot). Run before extractRefs so
 * that a ref the agent never saw is not accepted either.
 */
export function compactSnapshot(snapshot: string): string {
  return snapshot
    .replaceAll(" [cursor=pointer]", "")
    .replace(/^(\s*- )([a-z]+)((?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])*?) \[ref=(?:f\d+)?e\d+\]/gm, (m, lead: string, role: string, rest: string) => (UNREFFED_ROLES.has(role) ? `${lead}${role}${rest}` : m));
}

/** Role and accessible name per ref, from snapshot lines like `- button "Save" [ref=s1e10]`. */
export function extractRefInfo(snapshot: string): Map<string, RefInfo> {
  const out = new Map<string, RefInfo>();
  for (const m of snapshot.matchAll(/^\s*- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?[^\n]*?\[ref=((?:s\d+)?(?:f\d+)?e\d+)\]/gm)) {
    let name: string | undefined;
    if (m[2] !== undefined) {
      try {
        name = JSON.parse(`"${m[2]}"`) as string;
      } catch {
        name = m[2];
      }
    }
    out.set(m[3]!, { role: m[1]!, ...(name ? { name } : {}) });
  }
  return out;
}

export function extractRefs(snapshot: string): string[] {
  return [...snapshot.matchAll(/\[ref=((?:s\d+)?(?:f\d+)?e\d+)\]/g)].map((m) => m[1]!);
}
