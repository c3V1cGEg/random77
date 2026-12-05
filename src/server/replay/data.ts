import { createHash, createHmac, randomBytes } from "node:crypto";
import type { ReplayData, RealizedValue } from "../../shared/run.js";
import type { Generate, Value } from "../../shared/scenario.js";
import { MIN_SECRET_LENGTH, registerSecretValue } from "../security/index.js";

/** Bump when a generator's output for the same seed, clock and options changes. */
export const GENERATOR_VERSION = 1;

/** Retries of a generator whose value was already used in this run. */
export const MAX_UNIQUE_ATTEMPTS = 20;

export class DataError extends Error {
  constructor(
    message: string,
    readonly code: "PARAM_MISSING" | "VAR_MISSING" | "VAR_INVALID" | "VAR_SCOPE" | "SECRET_NOT_ALLOWED" | "SECRET_MISSING" | "SECRET_TOO_SHORT" | "BAD_TIME_ZONE" | "NOT_UNIQUE",
  ) {
    super(message);
    this.name = "DataError";
  }
}

export interface DataProviderOptions {
  /** Reproducible mode: give the seed and reference clock of an earlier replay. Default: new random seed, now. */
  seed?: string;
  clock?: Date;
  params: Record<string, string>;
  /** Environment variable names a replay may read (config `replay.secretEnv`). */
  secretEnv: readonly string[];
  env?: NodeJS.ProcessEnv;
  emailDomain?: string;
  /** Values earlier replays of the scenario generated; a new value never repeats one. */
  avoid?: Iterable<string>;
  /** Values this replay generated before it was interrupted: kept, and never generated again. */
  previous?: readonly RealizedValue[];
}

export interface Resolved {
  value: string;
  /** Contains a secret: must not be stored or shown. */
  sensitive: boolean;
}

const LOWER = "abcdefghijklmnopqrstuvwxyz0123456789";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/**
 * Resolves scenario values (RD2) for one replay: literals unchanged, run parameters, captured
 * variables, generated values and secrets (RD7). Generated values are unique within the replay and
 * carry its namespace; with the same seed and reference clock they are the same. Each generated value
 * is recorded with the generator version; secrets are read from the allowed environment variables at
 * the moment of use, registered for redaction and never recorded.
 */
export class TestDataProvider {
  readonly seed: string;
  readonly clock: Date;
  readonly namespace: string;
  private counter = 0;
  private readonly used = new Set<string>();
  private readonly realized: RealizedValue[] = [];
  private readonly env: NodeJS.ProcessEnv;
  private readonly emailDomain: string;
  private listener: ((data: ReplayData) => void) | undefined;

  constructor(private readonly opts: DataProviderOptions) {
    this.seed = opts.seed ?? randomBytes(12).toString("base64url");
    this.clock = opts.clock ?? new Date();
    if (Number.isNaN(this.clock.getTime())) throw new Error("reference clock is not a valid date");
    this.namespace = this.base36(createHash("sha256").update(`ns:${this.seed}`).digest(), 6);
    this.env = opts.env ?? process.env;
    this.emailDomain = opts.emailDomain ?? "example.test";
    for (const v of opts.avoid ?? []) this.used.add(v);
    for (const v of opts.previous ?? []) {
      this.used.add(v.value);
      this.realized.push(v);
    }
  }

  /** Called whenever a generated value is added, so it can be persisted with the run. */
  onRealized(fn: (data: ReplayData) => void): void {
    this.listener = fn;
  }

  /** What reproduces this replay's data, and the values generated so far. */
  data(): ReplayData {
    return { generatorVersion: GENERATOR_VERSION, seed: this.seed, clock: this.clock.toISOString(), namespace: this.namespace, values: [...this.realized] };
  }

  /** Resolves a value; `vars` looks up variables captured earlier in this replay (and may throw a DataError). */
  resolve(v: Value, stepId: string, vars: (name: string) => string | undefined): Resolved {
    if ("literal" in v) return { value: v.literal, sensitive: false };
    if ("param" in v) {
      const p = this.opts.params[v.param];
      if (p === undefined) throw new DataError(`parameter ${v.param} has no value`, "PARAM_MISSING");
      return { value: p, sensitive: false };
    }
    if ("var" in v) {
      const x = vars(v.var);
      if (x === undefined) throw new DataError(`variable ${v.var} was not captured in this replay`, "VAR_MISSING");
      return { value: x, sensitive: false };
    }
    if ("secret" in v) return { value: this.secret(v.secret), sensitive: true };
    if ("generate" in v) return { value: this.generate(v.generate, stepId), sensitive: false };
    const parts = v.concat.map((p) => this.resolve(p, stepId, vars));
    return { value: parts.map((p) => p.value).join(""), sensitive: parts.some((p) => p.sensitive) };
  }

  private secret(name: string): string {
    if (!this.opts.secretEnv.includes(name)) throw new DataError(`secret ${name} is not in replay.secretEnv`, "SECRET_NOT_ALLOWED");
    const value = this.env[name];
    if (value === undefined || value === "") throw new DataError(`environment variable ${name} is not set`, "SECRET_MISSING");
    if (value.length < MIN_SECRET_LENGTH) throw new DataError(`secret ${name} is shorter than ${MIN_SECRET_LENGTH} characters and cannot be redacted reliably`, "SECRET_TOO_SHORT");
    registerSecretValue(value);
    return value;
  }

  /** A new value per call, unique within this replay and against the values to avoid; collisions are regenerated a bounded number of times. */
  generate(g: Generate, stepId: string): string {
    for (let attempt = 0; attempt < MAX_UNIQUE_ATTEMPTS; attempt++) {
      const bytes = createHmac("sha256", this.seed).update(`v${GENERATOR_VERSION}:${this.counter++}`).digest();
      const { value, detail } = this.make(g, bytes);
      // Dates repeat by design: the same rule gives the same day.
      if (g.kind !== "date" && this.used.has(value)) continue;
      this.used.add(value);
      this.realized.push({ stepId, rule: g.kind, value: value.slice(0, 200), ...(detail ? { detail } : {}) });
      this.listener?.(this.data());
      return value;
    }
    throw new DataError(`no unique ${g.kind} value after ${MAX_UNIQUE_ATTEMPTS} attempts; widen the range`, "NOT_UNIQUE");
  }

  private make(g: Generate, bytes: Buffer): { value: string; detail?: string } {
    const prefix = g.prefix ?? "";
    switch (g.kind) {
      case "text":
        return { value: `${prefix || "Test"} ${this.namespace}-${this.pick(bytes, LOWER, g.length ?? 6)}` };
      case "email": {
        const local = (prefix || "test").toLowerCase().replace(/[^a-z0-9._-]/g, "");
        return { value: `${local || "test"}.${this.namespace}.${this.pick(bytes, LOWER, g.length ?? 6)}@${this.emailDomain}` };
      }
      case "id":
        return { value: `${prefix}${this.namespace.toUpperCase()}${this.pick(bytes, UPPER, g.length ?? 6)}` };
      case "number": {
        const min = g.min ?? 1;
        const max = g.max ?? 999_999;
        const span = max - min + 1;
        return { value: String(min + (bytes.readUIntBE(0, 6) % span)) };
      }
      case "date":
        return this.date(g);
    }
  }

  /** A calendar day relative to the reference clock's day in the given time zone. */
  private date(g: Generate): { value: string; detail: string } {
    const timeZone = g.timeZone ?? "UTC";
    let parts: Intl.DateTimeFormatPart[];
    try {
      parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(this.clock);
    } catch {
      throw new DataError(`unknown time zone ${timeZone}`, "BAD_TIME_ZONE");
    }
    const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
    const offset = g.offsetDays ?? 0;
    const d = new Date(Date.UTC(get("year"), get("month") - 1, get("day") + offset));
    const y = String(d.getUTCFullYear()).padStart(4, "0");
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    const format = g.format ?? "iso";
    const value = format === "dmy" ? `${day}/${m}/${y}` : format === "mdy" ? `${m}/${day}/${y}` : `${y}-${m}-${day}`;
    return { value, detail: `${offset >= 0 ? "+" : ""}${offset}d ${timeZone} ${format}` };
  }

  private pick(bytes: Buffer, alphabet: string, n: number): string {
    let s = "";
    for (let i = 0; i < n; i++) s += alphabet[bytes[i % bytes.length]! % alphabet.length];
    return s;
  }

  private base36(bytes: Buffer, n: number): string {
    return this.pick(bytes, LOWER, n);
  }
}
