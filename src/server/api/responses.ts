import type { SchemaCheck } from "./spec/validate.js";

/**
 * The last unfiltered response of each operation of a run, in memory only (plan 004 §6.6), for
 * `api_assert`: checks run on it later on the server, so the agent never needs the raw values. It
 * is dropped when the run ends, and is never written to disk.
 */
export interface KeptResponse {
  key: string;
  label: string;
  origin: string;
  operationId?: string;
  status: number;
  headers: Record<string, string>;
  body: unknown;
  text?: string;
  schema: SchemaCheck;
  ms: number;
  sensitivePaths: Set<string>;
  /** From the token endpoint of an auth: every value in it is a credential. */
  tokenEndpoint?: boolean;
  /** Sensitive values the agent sent in that request: scrubbed from check results. */
  scrub: string[];
}

const MAX_PER_RUN = 50;

export class ResponseMemory {
  private readonly runs = new Map<string, Map<string, KeptResponse>>();

  keep(runId: string, r: KeptResponse): void {
    let m = this.runs.get(runId);
    if (!m) this.runs.set(runId, (m = new Map()));
    m.delete(r.key);
    m.set(r.key, r);
    while (m.size > MAX_PER_RUN) m.delete(m.keys().next().value!);
  }

  /** By key (operationId or "METHOD /template"); without one, the last response of the run. */
  get(runId: string, key?: string): KeptResponse | undefined {
    const m = this.runs.get(runId);
    if (!m?.size) return undefined;
    if (key === undefined) return [...m.values()].pop();
    const k = /^[a-z]+\s+\//i.test(key) ? key.replace(/^(\S+)/, (x) => x.toUpperCase()) : key;
    return m.get(k) ?? [...m.values()].reverse().find((x) => x.operationId === key || x.label === k);
  }

  keys(runId: string): string[] {
    return [...(this.runs.get(runId)?.keys() ?? [])];
  }

  endRun = (runId: string): void => {
    this.runs.delete(runId);
  };

  clear(): void {
    this.runs.clear();
  }
}
