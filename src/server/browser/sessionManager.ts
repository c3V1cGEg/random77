import type { BrowserContext, Page } from "playwright";
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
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
  /** Playwright tracing is running for this context (config evidence.traces). */
  tracing?: boolean;
  /** Problems at launch that did not prevent the session from opening (e.g. no video). */
  warnings?: string[];
}

/** A finished recording in the server's temporary folder, to be moved into a run folder. */
export interface RecordingFile {
  kind: "traces" | "videos";
  file: string;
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
  /**
   * Finished trace and video files of a session (evidence.traces / evidence.video), still in the
   * temporary recordings folder, when the session closes.
   */
  onRecordings?: (sessionId: string, files: RecordingFile[]) => void;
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
    const launch = (video: boolean) =>
      chromium.launchPersistentContext(profile.dir, {
        ...(this.config.browser.executablePath ? { executablePath: this.config.browser.executablePath } : { channel: this.config.browser.channel }),
        headless: this.config.browser.headless,
        slowMo: this.config.browser.slowMo,
        viewport: null,
        acceptDownloads: !!this.config.policy.downloadDir,
        timeout: this.config.timeouts.navigationMs,
        ...(video ? { recordVideo: { dir: this.recordingDir(sessionId), size: { width: 1280, height: 720 } } } : {}),
      });
    const warnings: string[] = [];
    let context: BrowserContext;
    try {
      try {
        context = await launch(this.config.evidence.video);
      } catch (e) {
        // Video needs Playwright's ffmpeg build; without it the session still opens, unrecorded.
        if (!this.config.evidence.video || !/ffmpeg/i.test((e as Error).message)) throw e;
        warnings.push("video recording is off for this session: Playwright's ffmpeg is not installed (npx playwright install ffmpeg)");
        this.hooks.log?.(`session ${sessionId}: ${warnings[0]}`);
        context = await launch(false);
      }
    } catch (e) {
      this.locks.release(profile.id);
      throw new SessionError(`failed to launch Chrome for session '${sessionId}': ${(e as Error).message.split("\n")[0]}`, "LAUNCH_FAILED");
    }
    context.setDefaultTimeout(this.config.timeouts.actionMs);
    context.setDefaultNavigationTimeout(this.config.timeouts.navigationMs);
    let tracing = false;
    if (this.config.evidence.traces) {
      try {
        await context.tracing.start({ screenshots: true, snapshots: true, title: `session ${sessionId}` });
        tracing = true;
      } catch (e) {
        warnings.push(`tracing is off for this session: ${((e as Error).message.split("\n")[0] ?? "").slice(0, 200)}`);
        this.hooks.log?.(`session ${sessionId}: ${warnings.at(-1)}`);
      }
    }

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
      ...(tracing ? { tracing } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
    this.sessions.set(sessionId, session);

    context.on("close", () => {
      if (session.status === "closed") return;
      session.status = "closed";
      this.locks.release(profile.id);
      this.hooks.log?.(`session ${sessionId}: browser closed`);
      // The trace of a crashed browser is lost; videos written so far are kept.
      void this.deliverVideos(session);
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

  /**
   * Saves the trace recorded so far for this session and starts a new chunk (e.g. when a run
   * finishes while the session stays open). Undefined when tracing is off or the session is closed.
   */
  async flushTrace(sessionId: string): Promise<RecordingFile | undefined> {
    const s = this.sessions.get(sessionId);
    if (!s?.tracing || s.status === "closed") return undefined;
    const file = this.traceFile(sessionId);
    try {
      await s.context.tracing.stopChunk({ path: file });
      await s.context.tracing.startChunk({ title: `session ${sessionId}` });
      return { kind: "traces", file };
    } catch (e) {
      this.hooks.log?.(`session ${sessionId}: trace could not be saved: ${(e as Error).message.split("\n")[0]}`);
      return undefined;
    }
  }

  private recordingDir(sessionId: string): string {
    return path.join(this.config.dataDir, "recordings", `${sessionId}-${Date.now()}`);
  }

  private traceFile(sessionId: string): string {
    const dir = path.join(this.config.dataDir, "recordings");
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${sessionId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.zip`);
  }

  /** Videos are complete once their page closed; Playwright writes them when the context closes. */
  private async deliverVideos(s: BrowserSession): Promise<void> {
    if (!this.config.evidence.video) return;
    const files: RecordingFile[] = [];
    for (const t of s.pages.values()) {
      const v = t.page.video();
      if (!v) continue;
      try {
        const file = await v.path();
        if (fs.existsSync(file)) files.push({ kind: "videos", file });
      } catch {
        // no video for this page
      }
    }
    if (files.length) this.hooks.onRecordings?.(s.sessionId, files);
  }

  async close(sessionId: string): Promise<void> {
    const s = this.get(sessionId);
    const wasOpen = s.status !== "closed";
    s.status = "closed";
    let trace: RecordingFile | undefined;
    if (s.tracing && wasOpen) {
      const file = this.traceFile(sessionId);
      try {
        await s.context.tracing.stop({ path: file });
        trace = { kind: "traces", file };
      } catch (e) {
        this.hooks.log?.(`session ${sessionId}: trace could not be saved: ${(e as Error).message.split("\n")[0]}`);
      }
    }
    await s.context.close().catch((e: Error) => this.hooks.log?.(`closing ${sessionId}: ${e.message}`));
    if (trace) this.hooks.onRecordings?.(sessionId, [trace]);
    if (wasOpen) await this.deliverVideos(s);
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
