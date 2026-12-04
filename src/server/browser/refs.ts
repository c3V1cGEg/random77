/**
 * Element references (e12) from AI snapshots, scoped to one session+page and invalidated when that
 * page navigates or is manually changed. Refs from another session/page or an older generation
 * are rejected as stale (§4, §6).
 */
export interface RefScope {
  generation: number;
  refs: Set<string>;
}

export class RefRegistry {
  private scopes = new Map<string, RefScope>();
  private generations = new Map<string, number>();

  private key(sessionId: string, pageId: string): string {
    return `${sessionId}/${pageId}`;
  }

  generation(sessionId: string, pageId: string): number {
    return this.generations.get(this.key(sessionId, pageId)) ?? 0;
  }

  /** Records refs emitted by a snapshot of the current generation (merged with earlier scoped snapshots). */
  record(sessionId: string, pageId: string, refs: Iterable<string>): void {
    const k = this.key(sessionId, pageId);
    const gen = this.generation(sessionId, pageId);
    let scope = this.scopes.get(k);
    if (!scope || scope.generation !== gen) {
      scope = { generation: gen, refs: new Set() };
      this.scopes.set(k, scope);
    }
    for (const r of refs) scope.refs.add(r);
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

  /** Finds another session/page whose current snapshot contains the ref (for a precise error). */
  ownerOf(ref: string): string | undefined {
    for (const [k, s] of this.scopes) if (s.refs.has(ref)) return k;
    return undefined;
  }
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

export function extractRefs(snapshot: string): string[] {
  return [...snapshot.matchAll(/\[ref=((?:f\d+)?e\d+)\]/g)].map((m) => m[1]!);
}
