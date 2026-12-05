/**
 * Native window focus (§4, "Logical session selection must not depend on desktop focus").
 *
 * Bringing a session's window to the foreground is a convenience for the human watching the run.
 * Browser tools never depend on it: they always target a session explicitly. Activation is
 * best effort, bounded in time, and its failure is reported, never treated as a test failure.
 */

/** What a native adapter needs to find the one OS window that belongs to a session. */
export interface FocusTarget {
  sessionId: string;
  /** The session's Chrome profile directory (`--user-data-dir`): unique per open session. */
  profileDir: string;
  /** Current title of the primary page; Chrome's window title starts with it. */
  pageTitle?: string;
}

export type NativeFocusState =
  /** The window was raised and the OS confirms it is the foreground window. */
  | "focused"
  /** Activation was requested but the OS did not confirm it (e.g. focus-stealing prevention). */
  | "requested"
  /** More than one window could belong to the session; none was activated. */
  | "ambiguous"
  /** No window was found for the session. */
  | "not_found"
  /** No adapter for this platform, or the adapter is disabled or lacks a permission. */
  | "unsupported"
  | "failed";

export interface NativeFocusResult {
  state: NativeFocusState;
  /** Short explanation for the agent or human, without secrets. */
  detail?: string;
}

export interface WindowFocusManager {
  /** Adapter name, e.g. "none", "windows", "macos". */
  readonly name: string;
  focus(target: FocusTarget): Promise<NativeFocusResult>;
}

/** Default adapter: page-level activation only; the OS window is not touched. */
export class NoNativeFocus implements WindowFocusManager {
  readonly name = "none";
  constructor(private readonly platform: string = process.platform) {}
  async focus(): Promise<NativeFocusResult> {
    return { state: "unsupported", detail: `no native window focus adapter for ${this.platform}; the page was brought to front inside Chrome only` };
  }
}

/** Runs an adapter with a time limit; never throws. */
export async function focusNative(adapter: WindowFocusManager, target: FocusTarget, timeoutMs: number): Promise<NativeFocusResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<NativeFocusResult>((resolve) => {
    timer = setTimeout(() => resolve({ state: "failed", detail: `native window focus did not finish within ${timeoutMs} ms` }), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([
      adapter.focus(target).catch((e: unknown): NativeFocusResult => ({ state: "failed", detail: e instanceof Error ? e.message.slice(0, 200) : "native focus failed" })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Of the windows that belong to a session's browser process, the one to activate: the only one,
 * or the only one whose title starts with the primary page's title. Anything else is ambiguous.
 */
export function pickSessionWindow<W extends { title: string }>(owned: W[], target: FocusTarget): { window: W } | { result: NativeFocusResult } {
  if (owned.length === 0) return { result: { state: "not_found", detail: `no Chrome window found for session '${target.sessionId}'` } };
  if (owned.length === 1) return { window: owned[0]! };
  const title = target.pageTitle?.trim();
  const byTitle = title ? owned.filter((w) => w.title.startsWith(title)) : [];
  if (byTitle.length === 1) return { window: byTitle[0]! };
  return { result: { state: "ambiguous", detail: `${owned.length} Chrome windows belong to session '${target.sessionId}'; none was activated` } };
}

/** The native adapter for a platform, loaded lazily; NoNativeFocus where there is none. */
export async function platformFocusManager(platform: string = process.platform): Promise<WindowFocusManager> {
  if (platform === "win32") return new (await import("./focusWindows.js")).WindowsFocus();
  if (platform === "darwin") return new (await import("./focusMac.js")).MacFocus();
  return new NoNativeFocus(platform);
}
