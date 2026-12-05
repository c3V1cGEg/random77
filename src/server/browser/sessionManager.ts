import type { BrowserContext, Page } from "playwright";
import { chromium } from "playwright";
import fs from "node:fs";
import type { AppConfig, ResolvedProfile } from "../config/index.js";
import { PRIMARY_PAGE_ID } from "../../shared/ids.js";
import { ProfileLocks, ProfileLockError } from "./profileLock.js";
import { focusNative, NoNativeFocus, platformFocusManager, type NativeFocusResult, type WindowFocusManager } from "./focus.js";

export type SessionStatus = "opening" | "open" | "page_closed" | "closed";

export class SessionError extends Error {
  constructor(
    message: string,
    readonly code: "UNKNOWN_SESSION" | "UNKNOWN_PROFILE" | "PROFILE_IN_USE" | "MAX_SESSIONS" | "SESSION_CLOSED" | "PAGE_CLOSED" | "LAUNCH_FAILED" | "SESSION_EXISTS",
  ) {
    super(message);
    this.name = "SessionError";
  }
}

export interface TrackedPage {
  pageId: string;
  page: Page;
  primary: boolean;
  /** Pages opened by the application (auth popups etc.); never implicitly targeted. */
  popup: boolean;
  closed: boolean;
}

export interface BrowserSession {
  sessionId: string;
  profile: ResolvedProfile;
  role?: string;
  context: BrowserContext;
  pages: Map<string, TrackedPage>;
  primaryPageId: string;
  status: SessionStatus;
  openedAt: string;
  nextPageNo: number;
}

/** Secret-free session view for tools, HTTP and UI. */
export interface SessionInfo {
  sessionId: string;
  profileId: string;
  role?: string;
  status: SessionStatus;
  primaryPage: { pageId: string; status: "open" | "closed"; url?: string; title?: string };
  popups: number;
  active: boolean;
}

export interface SessionManagerHooks {
  /** Installed before any action on a page (dialogs, console, network listeners). */
  onPage?: (session: BrowserSession, tracked: TrackedPage) => void;
  onSessionClosed?: (sessionId: string, reason: "closed" | "browser_closed") => void;
  onPageClosed?: (sessionId: string, pageId: string, primary: boolean) => void;
  log?: (msg: string) => void;
  /** Native window activation; defaults to none (page-level activation only). */
  focus?: WindowFocusManager;
}

export interface FocusOutcome {
  /** The primary page was made the selected tab of its window (`page.bringToFront()`). */
  page: "front" | "failed";
  native: NativeFocusResult;
}

/**
 * Registry of named, isolated, persistent Chrome sessions (§4). Each session owns one dedicated
 * profile directory and one BrowserContext with one primary page. Playwright objects stay private
 * to the backend; callers receive SessionInfo.
 */
export class BrowserSessionManager {
  private sessions = new Map<string, BrowserSession>();
  private activeSessionId: string | undefined;
  private focusAdapter: Promise<WindowFocusManager> | undefined;
  readonly locks = new ProfileLocks();

  constructor(
    private readonly config: AppConfig,
    private readonly hooks: SessionManagerHooks = {},
  ) {}

  get activeSession(): string | undefined {
    return this.activeSessionId;
  }

  has(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    return !!s && s.status !== "closed";
  }

  profile(profileId: string): ResolvedProfile {
    const p = this.config.profiles.find((x) => x.id === profileId);
    if (!p) throw new SessionError(`profile '${profileId}' is not configured; allowed: ${this.config.profiles.map((x) => x.id).join(", ")}`, "UNKNOWN_PROFILE");
    return p;
  }

  /**
   * Opens a named session, or reuses it if already open with the same profile. `role` labels the
   * session (e.g. "requester"); it defaults to the profile's role and may be changed on reuse.
   */
  async open(sessionId: string, profileId: string, url?: string, opts: { role?: string } = {}): Promise<{ session: BrowserSession; reused: boolean }> {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.status === "page_closed") {
      // Chrome may exit when its last window is closed manually; relaunch in that case.
      try {
        await this.restorePrimaryPage(existing);
      } catch {
        existing.status = "closed";
        await existing.context.close().catch(() => {});
        this.locks.release(existing.profile.id);
      }
    }
    if (existing && existing.status !== "closed") {
      if (existing.profile.id !== profileId) throw new SessionError(`session '${sessionId}' is already open with profile '${existing.profile.id}'`, "SESSION_EXISTS");
      if (opts.role) existing.role = opts.role;
      if (url) await this.primaryPage(sessionId).goto(url, { timeout: this.config.timeouts.navigationMs });
      this.activeSessionId = sessionId;
      return { session: existing, reused: true };
    }
    const profile = this.profile(profileId);
    const openCount = [...this.sessions.values()].filter((s) => s.status !== "closed").length;
    if (openCount >= this.config.browser.maxSessions)
      throw new SessionError(`maximum of ${this.config.browser.maxSessions} simultaneous sessions reached (open: ${this.openSessionIds().join(", ")}); close one with browser_close`, "MAX_SESSIONS");

    try {
      this.locks.acquire(profile.id, profile.dir, sessionId);
    } catch (e) {
      if (e instanceof ProfileLockError) throw new SessionError(e.message, "PROFILE_IN_USE");
      throw e;
    }
    fs.mkdirSync(profile.dir, { recursive: true });
    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(profile.dir, {
        ...(this.config.browser.executablePath ? { executablePath: this.config.browser.executablePath } : { channel: this.config.browser.channel }),
        headless: this.config.browser.headless,
        slowMo: this.config.browser.slowMo,
        viewport: null,
        acceptDownloads: !!this.config.policy.downloadDir,
        timeout: this.config.timeouts.navigationMs,
      });
    } catch (e) {
      this.locks.release(profile.id);
      throw new SessionError(`failed to launch Chrome for session '${sessionId}': ${(e as Error).message.split("\n")[0]}`, "LAUNCH_FAILED");
    }
    context.setDefaultTimeout(this.config.timeouts.actionMs);
    context.setDefaultNavigationTimeout(this.config.timeouts.navigationMs);

    const session: BrowserSession = {
      sessionId,
      profile,
      ...((opts.role ?? profile.role) ? { role: opts.role ?? profile.role } : {}),
      context,
      pages: new Map(),
      primaryPageId: PRIMARY_PAGE_ID,
      status: "opening",
      openedAt: new Date().toISOString(),
      nextPageNo: 1,
    };
    this.sessions.set(sessionId, session);

    context.on("close", () => {
      if (session.status === "closed") return;
      session.status = "closed";
      this.locks.release(profile.id);
      this.hooks.log?.(`session ${sessionId}: browser closed`);
      this.hooks.onSessionClosed?.(sessionId, "browser_closed");
    });

    const first = context.pages()[0] ?? (await context.newPage());
    this.track(session, first, { primary: true });
    for (const extra of context.pages()) if (extra !== first) this.track(session, extra, { primary: false });
    // Authentication popups and other application-opened pages: tracked, never implicitly targeted.
    context.on("page", (page) => {
      if ([...session.pages.values()].some((t) => t.page === page)) return;
      const tracked = this.track(session, page, { primary: false, popup: true });
      this.hooks.log?.(`session ${sessionId}: popup ${tracked.pageId} opened`);
    });
    session.status = "open";
    this.activeSessionId = sessionId;
    if (url) await first.goto(url, { timeout: this.config.timeouts.navigationMs });
    return { session, reused: false };
  }

  private track(session: BrowserSession, page: Page, opts: { primary: boolean; popup?: boolean }): TrackedPage {
    const pageId = opts.primary ? PRIMARY_PAGE_ID : `p${++session.nextPageNo}`;
    const tracked: TrackedPage = { pageId, page, primary: opts.primary, popup: opts.popup ?? false, closed: false };
    session.pages.set(pageId, tracked);
    if (opts.primary) session.primaryPageId = pageId;
    this.hooks.onPage?.(session, tracked);
    page.on("close", () => {
      tracked.closed = true;
      if (tracked.primary && session.status === "open") session.status = "page_closed";
      this.hooks.onPageClosed?.(session.sessionId, pageId, tracked.primary);
    });
    return tracked;
  }

  private async restorePrimaryPage(session: BrowserSession): Promise<void> {
    const page = await session.context.newPage();
    session.pages.delete(PRIMARY_PAGE_ID);
    this.track(session, page, { primary: true });
    session.status = "open";
  }

  get(sessionId: string): BrowserSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new SessionError(`unknown session '${sessionId}'; open it with browser_open`, "UNKNOWN_SESSION");
    if (s.status === "closed") throw new SessionError(`session '${sessionId}' is closed; reopen it with browser_open`, "SESSION_CLOSED");
    return s;
  }

  /** The tracked page for an explicit pageId, defaulting to the primary page (D8). */
  page(sessionId: string, pageId?: string): TrackedPage {
    const s = this.get(sessionId);
    const id = pageId ?? s.primaryPageId;
    const t = s.pages.get(id);
    if (!t) throw new SessionError(`unknown page '${id}' in session '${sessionId}'`, "PAGE_CLOSED");
    if (t.closed) throw new SessionError(`page '${id}' of session '${sessionId}' was closed; call browser_open('${sessionId}', …) to restore the primary page`, "PAGE_CLOSED");
    return t;
  }

  primaryPage(sessionId: string): Page {
    return this.page(sessionId).page;
  }

  setActive(sessionId: string): void {
    this.get(sessionId);
    this.activeSessionId = sessionId;
  }

  /**
   * Brings the session's primary page to the front inside Chrome, then asks the native adapter
   * to raise its OS window. Best effort and bounded; never throws for a failed activation.
   */
  async focus(sessionId: string, timeoutMs = 3000): Promise<FocusOutcome> {
    const s = this.get(sessionId);
    const tracked = this.page(sessionId);
    const page = await tracked.page.bringToFront().then(
      () => "front" as const,
      () => "failed" as const,
    );
    const title = await tracked.page.title().catch(() => undefined);
    this.focusAdapter ??= this.hooks.focus
      ? Promise.resolve(this.hooks.focus)
      : this.config.browser.nativeWindowFocus
        ? platformFocusManager().catch(() => new NoNativeFocus())
        : Promise.resolve(new NoNativeFocus("this configuration (browser.nativeWindowFocus is false)"));
    const native = await focusNative(await this.focusAdapter, { sessionId, profileDir: s.profile.dir, ...(title ? { pageTitle: title } : {}) }, timeoutMs);
    return { page, native };
  }

  async info(sessionId: string): Promise<SessionInfo> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new SessionError(`unknown session '${sessionId}'`, "UNKNOWN_SESSION");
    const primary = s.pages.get(s.primaryPageId);
    const open = !!primary && !primary.closed && s.status === "open";
    let title: string | undefined;
    if (open) title = await primary.page.title().catch(() => undefined);
    return {
      sessionId,
      profileId: s.profile.id,
      ...(s.role ? { role: s.role } : {}),
      status: s.status,
      primaryPage: { pageId: s.primaryPageId, status: open ? "open" : "closed", ...(open ? { url: primary.page.url(), ...(title ? { title } : {}) } : {}) },
      popups: [...s.pages.values()].filter((p) => p.popup && !p.closed).length,
      active: this.activeSessionId === sessionId,
    };
  }

  async list(): Promise<SessionInfo[]> {
    return Promise.all([...this.sessions.keys()].map((id) => this.info(id)));
  }

  openSessionIds(): string[] {
    return [...this.sessions.values()].filter((s) => s.status !== "closed").map((s) => s.sessionId);
  }

  async close(sessionId: string): Promise<void> {
    const s = this.get(sessionId);
    s.status = "closed";
    await s.context.close().catch((e: Error) => this.hooks.log?.(`closing ${sessionId}: ${e.message}`));
    this.locks.release(s.profile.id);
    if (this.activeSessionId === sessionId) this.activeSessionId = undefined;
    this.hooks.onSessionClosed?.(sessionId, "closed");
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.openSessionIds().map((id) => this.close(id)));
  }

  /** Final cleanup at explicit application shutdown: close every context and release all profile locks. */
  async shutdown(): Promise<void> {
    await this.closeAll();
    for (const s of this.sessions.values()) await s.context.close().catch(() => {});
    this.locks.releaseAll();
  }
}
