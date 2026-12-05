import type { Locator, Page } from "playwright";
import { buildLocator, containerLocator, describeTarget, type Target } from "../browser/index.js";
import { redact, safeUrlForLog, truncate } from "../security/index.js";

export type ResolveFailureCode = "TARGET_MISSING" | "TARGET_AMBIGUOUS" | "CONTAINER_MISSING" | "CONTAINER_AMBIGUOUS" | "TARGET_NOT_VISIBLE" | "REF_TARGET" | "ABORTED";

/** What the replay saw when a target could not be resolved to exactly one element. */
export interface ResolveDiagnostics {
  target: string;
  url: string;
  title?: string;
  /** Matches of the target (or of its container) at the end of the wait. */
  matches: number;
  /** Short, redacted text of the matching elements, so a human can tell them apart. */
  candidates?: string[];
  /** For a missing role target: names of other elements with the same role. */
  sameRole?: string[];
  waitedMs: number;
  screenshot?: string;
}

export type ResolveResult = { ok: true; locator: Locator; waitedMs: number } | { ok: false; code: ResolveFailureCode; message: string; diagnostics: ResolveDiagnostics };

export interface ResolveOptions {
  /** Upper bound for the wait; the page may still be loading or updating. */
  timeoutMs: number;
  /** Wait until the element is also visible (default true; `false` for `hidden` and `count` checks). */
  visible?: boolean;
  signal?: AbortSignal;
  /** Saves a screenshot when resolution fails and returns its run-relative path. */
  screenshot?: (page: Page) => Promise<string | undefined>;
}

const POLL_MS = 100;
const MAX_CANDIDATES = 5;

async function texts(loc: Locator, max = MAX_CANDIDATES): Promise<string[]> {
  const raw = await loc
    .evaluateAll(
      (els, n) =>
        els.slice(0, n).map((e) => {
          // The server is compiled without DOM types; describe only what is read here.
          const el = e as unknown as { getAttribute(n: string): string | null; innerText?: string; textContent: string | null; tagName: string };
          return (el.getAttribute("aria-label") || el.innerText || el.textContent || el.getAttribute("placeholder") || el.tagName).replace(/\s+/g, " ").trim();
        }),
      max,
    )
    .catch(() => [] as string[]);
  return raw.map((t) => truncate(redact(t), 80));
}

/**
 * Turns a semantic target into a locator for exactly one element (T09). Waits, bounded, until the
 * target (and its container) match exactly once and the element is visible. Never chooses the
 * first of several matches and never uses coordinates; `nth` is honored only because the
 * scenario validator lets it through only for steps a human confirmed.
 */
export class LocatorResolver {
  async resolve(page: Page, target: Target, opts: ResolveOptions): Promise<ResolveResult> {
    const started = Date.now();
    const deadline = started + Math.max(0, opts.timeoutMs);
    if (target.ref) return this.fail(page, target, "REF_TARGET", "a snapshot ref cannot be replayed; the scenario needs a semantic target", 0, started, opts);
    const container = target.within ? containerLocator(page, target.within) : undefined;
    const loc = buildLocator(page, target);
    const wantVisible = opts.visible ?? true;
    for (;;) {
      if (opts.signal?.aborted) return this.fail(page, target, "ABORTED", "resolution was cancelled", 0, started, opts);
      const nContainer = container ? await container.count().catch(() => 0) : 1;
      let n = 0;
      let state: { code: ResolveFailureCode; matches: number } | undefined;
      if (nContainer === 0) state = { code: "CONTAINER_MISSING", matches: 0 };
      else if (nContainer > 1) state = { code: "CONTAINER_AMBIGUOUS", matches: nContainer };
      else {
        n = await loc.count().catch(() => 0);
        if (n === 0) state = { code: "TARGET_MISSING", matches: 0 };
        else if (n > 1) state = { code: "TARGET_AMBIGUOUS", matches: n };
        else if (wantVisible && !(await loc.isVisible().catch(() => false))) state = { code: "TARGET_NOT_VISIBLE", matches: 1 };
      }
      if (!state) return { ok: true, locator: loc, waitedMs: Date.now() - started };
      if (Date.now() + POLL_MS > deadline) return this.fail(page, target, state.code, this.message(state.code, target, state.matches), state.matches, started, opts);
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  private message(code: ResolveFailureCode, t: Target, n: number): string {
    const d = describeTarget(t);
    switch (code) {
      case "TARGET_MISSING":
        return `no element matches ${d}`;
      case "TARGET_AMBIGUOUS":
        return `${n} elements match ${d}; the replay does not choose one`;
      case "CONTAINER_MISSING":
        return `no container matches the within of ${d}`;
      case "CONTAINER_AMBIGUOUS":
        return `${n} containers match the within of ${d}; the replay does not choose one`;
      case "TARGET_NOT_VISIBLE":
        return `${d} exists but is not visible`;
      default:
        return d;
    }
  }

  private async fail(page: Page, target: Target, code: ResolveFailureCode, message: string, matches: number, started: number, opts: ResolveOptions): Promise<ResolveResult> {
    const diagnostics: ResolveDiagnostics = { target: describeTarget(target), url: safeUrlForLog(page.url()), matches, waitedMs: Date.now() - started };
    const title = await page.title().catch(() => "");
    if (title) diagnostics.title = truncate(redact(title), 120);
    if (code === "TARGET_AMBIGUOUS" || code === "TARGET_NOT_VISIBLE") diagnostics.candidates = await texts(buildLocator(page, target));
    if (code === "CONTAINER_AMBIGUOUS") diagnostics.candidates = await texts(containerLocator(page, target.within!));
    if (code === "TARGET_MISSING" && target.role) {
      const same = await texts(page.getByRole(target.role as Parameters<Page["getByRole"]>[0]), 10);
      if (same.length) diagnostics.sameRole = same;
    }
    if (opts.screenshot && code !== "ABORTED") {
      const shot = await opts.screenshot(page).catch(() => undefined);
      if (shot) diagnostics.screenshot = shot;
    }
    return { ok: false, code, message, diagnostics };
  }

  /** Runs `act` on the element only when the target resolved to exactly one element. */
  async act<T>(page: Page, target: Target, opts: ResolveOptions, act: (loc: Locator) => Promise<T>): Promise<{ ok: true; value: T } | Extract<ResolveResult, { ok: false }>> {
    const r = await this.resolve(page, target, opts);
    if (!r.ok) return r;
    return { ok: true, value: await act(r.locator) };
  }
}
