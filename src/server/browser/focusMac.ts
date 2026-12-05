import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pickSessionWindow, type FocusTarget, type NativeFocusResult, type WindowFocusManager } from "./focus.js";

/**
 * macOS native focus adapter (§4).
 *
 * Window identity: the Chrome browser process of a session is the one whose command line has
 * `--user-data-dir=<the session's profile directory>` (helper processes, with `--type=`, are
 * skipped). Its windows are read through the Accessibility API; the primary page's title decides
 * between several. Activation raises the window (`AXRaise`), un-minimizes it, and makes the
 * application frontmost, then checks that the app is frontmost with that window focused.
 *
 * The Accessibility API needs the permission "Accessibility" for the program that runs this
 * server (Terminal, iTerm, VS Code, node). Without it, nothing is attempted and the result says
 * how to grant it.
 */

export interface MacWindow {
  /** Index in the application's AXWindows list at the time of reading. */
  id: string;
  title: string;
  minimized: boolean;
}

/** The part of macOS this adapter uses; replaceable for tests. */
export interface MacApi {
  /** AXIsProcessTrusted: may this process use the Accessibility API? */
  trusted(): boolean;
  /** `ps -axww -o pid=,command=` output. */
  processList(): Promise<string>;
  windows(pid: number): MacWindow[];
  /**
   * Un-minimizes if needed, performs AXRaise and makes the application frontmost. Does nothing and
   * returns false when the window at that index no longer has the same title.
   */
  activate(pid: number, window: MacWindow): boolean;
  /** True when the application is frontmost and its focused window is that window. */
  isFocused(pid: number, id: string): boolean;
}

/** PIDs of browser processes (not helpers) started with exactly this profile directory. */
export function browserPidsForProfile(psOutput: string, profileDir: string): number[] {
  const flag = `--user-data-dir=${profileDir.replace(/\/+$/, "")}`;
  const out: number[] = [];
  for (const line of psOutput.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const cmd = m[2]!;
    if (/\s--type=/.test(cmd)) continue;
    // `ps` joins arguments with spaces and does not quote them: the flag must be followed by the
    // end of the line or the next argument, so that ".../requester" never matches ".../requester2".
    for (let i = cmd.indexOf(flag); i >= 0; i = cmd.indexOf(flag, i + 1)) {
      const rest = cmd.slice(i + flag.length);
      if (rest === "" || rest.startsWith(" ") || rest.startsWith("/ ") || rest === "/") {
        out.push(Number(m[1]));
        break;
      }
    }
  }
  return out;
}

export class MacFocus implements WindowFocusManager {
  readonly name = "macos";
  private api: Promise<MacApi | Error> | undefined;

  constructor(private readonly load: () => Promise<MacApi> = loadMacApi) {}

  async focus(target: FocusTarget): Promise<NativeFocusResult> {
    this.api ??= this.load().catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const api = await this.api;
    if (api instanceof Error) return { state: "unsupported", detail: `native window focus is not available: ${api.message.slice(0, 200)}` };
    if (!api.trusted())
      return {
        state: "unsupported",
        detail: "macOS has not given this program Accessibility access: add the app that runs the server (e.g. Terminal) in System Settings > Privacy & Security > Accessibility",
      };
    const pids = browserPidsForProfile(await api.processList(), target.profileDir);
    if (pids.length !== 1)
      return pids.length === 0
        ? { state: "not_found", detail: `no Chrome process found for session '${target.sessionId}'` }
        : { state: "ambiguous", detail: `${pids.length} Chrome processes use the profile of session '${target.sessionId}'; none was activated` };
    const pid = pids[0]!;
    const choice = pickSessionWindow(api.windows(pid), target);
    if ("result" in choice) return choice.result;
    const accepted = api.activate(pid, choice.window);
    if (api.isFocused(pid, choice.window.id)) return { state: "focused" };
    return { state: "requested", detail: accepted ? "macOS accepted the request but another window is still in front" : "macOS refused to raise the window" };
  }
}

/** Accessibility and CoreFoundation through Koffi (optional dependency). */
export async function loadMacApi(): Promise<MacApi> {
  if (process.platform !== "darwin") throw new Error("not running on macOS");
  const koffiModule = "koffi"; // optional: not resolved at build time
  const mod = (await import(koffiModule).catch(() => {
    throw new Error("the optional dependency 'koffi' is not installed");
  })) as { default?: unknown };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const koffi = (mod.default ?? mod) as any;
  const cf = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");
  const ax = koffi.load("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices");

  const CFStringCreateWithCString = cf.func("void *CFStringCreateWithCString(void *alloc, const char *s, uint32_t encoding)");
  const CFStringGetCString = cf.func("bool CFStringGetCString(void *s, _Out_ uint8_t *buf, long size, uint32_t encoding)");
  const CFArrayGetCount = cf.func("long CFArrayGetCount(void *a)");
  const CFArrayGetValueAtIndex = cf.func("void *CFArrayGetValueAtIndex(void *a, long i)");
  const CFBooleanGetValue = cf.func("bool CFBooleanGetValue(void *b)");
  const CFEqual = cf.func("bool CFEqual(void *a, void *b)");
  const CFRelease = cf.func("void CFRelease(void *x)");
  const kCFBooleanTrue = koffi.decode(cf.symbol("kCFBooleanTrue"), "void *");
  const kCFBooleanFalse = koffi.decode(cf.symbol("kCFBooleanFalse"), "void *");

  const AXIsProcessTrusted = ax.func("bool AXIsProcessTrusted()");
  const AXUIElementCreateApplication = ax.func("void *AXUIElementCreateApplication(int pid)");
  const AXUIElementCopyAttributeValue = ax.func("int AXUIElementCopyAttributeValue(void *el, void *attr, _Out_ void **value)");
  const AXUIElementSetAttributeValue = ax.func("int AXUIElementSetAttributeValue(void *el, void *attr, void *value)");
  const AXUIElementPerformAction = ax.func("int AXUIElementPerformAction(void *el, void *action)");

  const UTF8 = 0x08000100;
  const strings = new Map<string, unknown>();
  const cfstr = (s: string) => {
    if (!strings.has(s)) strings.set(s, CFStringCreateWithCString(null, s, UTF8)); // kept for the process lifetime
    return strings.get(s);
  };
  const isNull = (p: unknown) => p === null || p === undefined || p === 0n;
  const readString = (p: unknown) => {
    const buf = Buffer.alloc(2048);
    return CFStringGetCString(p, buf, buf.length, UTF8) ? buf.toString("utf8", 0, buf.indexOf(0)) : "";
  };
  const copy = (el: unknown, attr: string): unknown => {
    const out = [null];
    return AXUIElementCopyAttributeValue(el, cfstr(attr), out) === 0 ? out[0] : undefined;
  };
  /** Runs `fn` with the app element and its retained AXWindows array, releasing both. */
  const withWindows = <T>(pid: number, fn: (app: unknown, list: unknown[]) => T): T => {
    const app = AXUIElementCreateApplication(pid);
    const arr = copy(app, "AXWindows");
    try {
      const list = isNull(arr) ? [] : Array.from({ length: Number(CFArrayGetCount(arr)) }, (_, i) => CFArrayGetValueAtIndex(arr, i));
      return fn(app, list);
    } finally {
      if (!isNull(arr)) CFRelease(arr);
      CFRelease(app);
    }
  };

  return {
    trusted: () => !!AXIsProcessTrusted(),
    processList: async () => (await promisify(execFile)("ps", ["-axww", "-o", "pid=,command="], { maxBuffer: 16 * 1024 * 1024 })).stdout,
    windows: (pid) =>
      withWindows(pid, (_app, list) =>
        list.map((w, i) => {
          const t = copy(w, "AXTitle");
          const m = copy(w, "AXMinimized");
          const win = { id: String(i), title: isNull(t) ? "" : readString(t), minimized: !isNull(m) && !!CFBooleanGetValue(m) };
          if (!isNull(t)) CFRelease(t);
          if (!isNull(m)) CFRelease(m);
          return win;
        }),
      ),
    activate: (pid, win) =>
      withWindows(pid, (app, list) => {
        const w = list[Number(win.id)];
        if (isNull(w)) return false;
        const t = copy(w, "AXTitle");
        const same = !isNull(t) && readString(t) === win.title;
        if (!isNull(t)) CFRelease(t);
        if (!same) return false;
        if (win.minimized) AXUIElementSetAttributeValue(w, cfstr("AXMinimized"), kCFBooleanFalse);
        const raised = AXUIElementPerformAction(w, cfstr("AXRaise")) === 0;
        const front = AXUIElementSetAttributeValue(app, cfstr("AXFrontmost"), kCFBooleanTrue) === 0;
        return raised && front;
      }),
    isFocused: (pid, id) =>
      withWindows(pid, (app, list) => {
        const w = list[Number(id)];
        const front = copy(app, "AXFrontmost");
        const focused = copy(app, "AXFocusedWindow");
        try {
          return !isNull(w) && !isNull(front) && !!CFBooleanGetValue(front) && !isNull(focused) && !!CFEqual(focused, w);
        } finally {
          if (!isNull(front)) CFRelease(front);
          if (!isNull(focused)) CFRelease(focused);
        }
      }),
  };
}
