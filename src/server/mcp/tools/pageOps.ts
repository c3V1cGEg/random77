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
      "The page left the allowed domains (redirect, link or popup). Sign-ins are done by the human; otherwise navigate back to an allowed URL.",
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
