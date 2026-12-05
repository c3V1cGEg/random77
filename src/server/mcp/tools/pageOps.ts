import type { Locator } from "playwright";
import type { App } from "../../app.js";
import { buildLocator, containerLocator, describeTarget, type Target, type TrackedPage } from "../../browser/index.js";
import { isDestructiveName, isProductionUrl, isUrlAllowed, safeUrlForLog } from "../../security/index.js";
import { ToolError } from "./runtime.js";

export function resolvePage(app: App, sessionId: string, pageId?: string): TrackedPage {
  return app.sessions.page(sessionId, pageId);
}

/** Resolves a target on a session page, rejecting stale or cross-session element refs. */
export async function resolveTarget(app: App, sessionId: string, tracked: TrackedPage, target: Target): Promise<Locator> {
  if (target.ref) {
    const here = `${sessionId}/${tracked.pageId}`;
    const owner = app.refs.ownerOf(target.ref);
    if (owner && owner !== here)
      throw new ToolError(
        `ref ${target.ref} comes from a snapshot of ${owner}, not ${here}`,
        "ERROR",
        "CROSS_SESSION_REF",
        `Refs belong to the session/page they were taken from. Target ${here} with a ref from its own browser_snapshot, or pass sessionId '${owner.split("/")[0]}' if that session was meant.`,
      );
    if (!app.refs.isValid(sessionId, tracked.pageId, target.ref))
      throw new ToolError(`ref ${target.ref} is stale or unknown for ${here}`, "ERROR", "STALE_REF", "Take a fresh browser_snapshot of this session/page and use its refs, or use a role/label target.");
    const loc = buildLocator(tracked.page, target);
    if ((await loc.count()) === 0) {
      app.refs.invalidate(sessionId, tracked.pageId);
      throw new ToolError(`ref ${target.ref} no longer exists on the page`, "ERROR", "STALE_REF", "The page changed; take a fresh browser_snapshot.");
    }
    return loc;
  }
  if (target.within) {
    // The container must be unique too: "the button in the row with ORD-1" must not pick among rows.
    const n = await containerLocator(tracked.page, target.within).count();
    if (n > 1)
      throw new ToolError(
        `${n} containers match within of ${describeTarget(target)}`,
        "ERROR",
        "AMBIGUOUS_TARGET",
        "Make within more specific: add hasText with a value only that container shows (e.g. an ID), or a role+name.",
      );
  }
  return buildLocator(tracked.page, target);
}

/**
 * Policy for state-changing operations (§8): none on a page outside the allowed domains (reached by
 * a redirect, a link or a popup, e.g. an identity provider), none on production unless explicitly
 * allowed.
 */
export function guardMutation(app: App, tracked: TrackedPage, target?: Target, opts: { navigatingAway?: boolean } = {}): void {
  const { policy } = app.config;
  const url = tracked.page.url();
  // Navigating to an allowed URL is how the agent leaves such a page; the target URL is checked by the caller.
  if (!opts.navigatingAway && !isUrlAllowed(url, policy.allowedDomains))
    throw new ToolError(
      `state-changing operations are not allowed on ${safeUrlForLog(url)}: it is outside policy.allowedDomains`,
      "BLOCKED",
      undefined,
      "The page left the allowed domains (redirect, link or popup). For a sign-in there, the human signs in, or the user adds the domain to policy.allowedDomains; otherwise navigate back to an allowed URL.",
      "POLICY",
    );
  if (!policy.allowProductionMutations && isProductionUrl(url, policy.productionDomains))
    throw new ToolError(`state-changing operations are not allowed on production (${safeUrlForLog(url)})`, "BLOCKED", undefined, "Production is read-only by configuration.", "POLICY");
  const name = target?.name ?? target?.text;
  if (name && isDestructiveName(name, policy.destructiveNamePatterns) && isProductionUrl(url, policy.productionDomains))
    throw new ToolError(`destructive action '${describeTarget(target!)}' refused on production`, "BLOCKED", undefined, undefined, "POLICY");
}

/** Compact page-change summary after an action: URL/title only when changed, new pages opened. */
export async function pageDelta(app: App, sessionId: string, tracked: TrackedPage, before: { url: string; pages: number }): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const url = tracked.closed ? undefined : tracked.page.url();
  if (url && url !== before.url) {
    out.url = safeUrlForLog(url);
    const title = await tracked.page.title().catch(() => "");
    if (title) out.title = title.slice(0, 120);
  }
  if (tracked.closed) out.pageClosed = tracked.pageId;
  const s = app.sessions.get(sessionId);
  const newPages = [...s.pages.values()].filter((p) => !p.closed).slice(before.pages).map((p) => p.pageId);
  if (newPages.length) out.newPages = newPages;
  return out;
}

export function snapshotBefore(app: App, sessionId: string, tracked: TrackedPage): { url: string; pages: number } {
  return { url: tracked.page.url(), pages: [...app.sessions.get(sessionId).pages.values()].filter((p) => !p.closed).length };
}

/**
 * Fails fast when a semantic target matches nothing after a short wait, with near matches from the
 * accessibility tree, instead of letting the action wait for its full timeout. Elements that exist
 * but are not yet actionable still get the full timeout.
 */
export async function requirePresent(tracked: TrackedPage, target: Target, loc: Locator, waitMs: number): Promise<void> {
  if (target.ref) return;
  await loc
    .first()
    .waitFor({ state: "attached", timeout: waitMs })
    .catch(() => undefined);
  if ((await loc.count()) > 0) return;
  const near = await nearMatches(tracked, target);
  throw new ToolError(
    `no element matches ${describeTarget(target)}`,
    "ERROR",
    "NOT_FOUND",
    near.length ? `Near matches: ${near.join("; ")}.` : "Take a browser_snapshot to see the elements; if the element appears later, wait with browser_wait_for first.",
  );
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

const INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "checkbox", "radio", "listbox", "slider", "switch"]);

/** Up to 5 elements whose role and accessible name are close to the target, e.g. `textbox "User name"`. */
export async function nearMatches(tracked: TrackedPage, t: Target): Promise<string[]> {
  const wanted = t.name ?? t.label ?? t.text ?? t.placeholder ?? t.testId;
  if (wanted === undefined) return [];
  const w = norm(wanted);
  const snap = await tracked.page
    .locator("body")
    .ariaSnapshot({ timeout: 2_000 })
    .catch(() => "");
  const scored = new Map<string, number>();
  for (const line of snap.split("\n")) {
    const m = /^\s*- (\w+) "((?:[^"\\]|\\.)*)"/.exec(line) ?? /^\s*- (text): (.+)$/.exec(line);
    if (!m) continue;
    const [, role, raw] = m as unknown as [string, string, string];
    const name = raw.replace(/\\(.)/g, "$1");
    const n = norm(name);
    if (!n || !w) continue;
    let d = distance(w, n) / Math.max(w.length, n.length);
    if (n.includes(w) || w.includes(n)) d = Math.min(d, 0.2);
    if (t.role ? role !== t.role : t.label !== undefined || t.placeholder !== undefined ? !INPUT_ROLES.has(role) : false) d += 0.3;
    if (d > 0.6) continue;
    const key = role === "text" ? `text "${name}"` : `${role} "${name}"`;
    scored.set(key, Math.min(scored.get(key) ?? 1, d));
  }
  return [...scored.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, 5)
    .map(([k]) => k.slice(0, 120));
}
