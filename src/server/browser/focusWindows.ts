import path from "node:path";
import type { FocusTarget, NativeFocusResult, WindowFocusManager } from "./focus.js";

/**
 * Windows native focus adapter (§4).
 *
 * Window identity: a session's Chrome window is a visible top-level `Chrome_WidgetWin_1` window
 * owned by the Chrome browser process whose command line has `--user-data-dir=<the session's
 * profile directory>`. Each open session has its own profile directory, so this maps a window to
 * exactly one session; the process ID is only the link between the two, never the identity on its
 * own. When that process shows more than one titled window (a popup opened as a window), the
 * window whose title starts with the primary page's title is chosen; if that still leaves more
 * than one, nothing is activated.
 */

/** One top-level window, as seen through the Win32 API. */
export interface Win32Window {
  /** HWND as a string key (Koffi returns pointers as BigInt). */
  hwnd: string;
  pid: number;
  title: string;
  visible: boolean;
  minimized: boolean;
}

/** The small part of the Win32 API this adapter uses; replaceable for tests. */
export interface Win32Api {
  /** Top-level windows of class `Chrome_WidgetWin_1`. */
  chromeWindows(): Win32Window[];
  /** Full command line of a process, or undefined when it cannot be read. */
  commandLine(pid: number): string | undefined;
  /** ShowWindow(SW_RESTORE). */
  restore(hwnd: string): void;
  /** SetForegroundWindow; true when Windows accepted the request. */
  setForeground(hwnd: string): boolean;
  /** GetForegroundWindow as a key comparable with Win32Window.hwnd. */
  foreground(): string | undefined;
}

/** Splits a Windows command line into arguments (CommandLineToArgvW rules, without the backslash edge cases of argv[0]). */
export function splitCommandLine(cmd: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quoted = false;
  let has = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (ch === "\\") {
      let n = 0;
      while (cmd[i + n] === "\\") n++;
      if (cmd[i + n] === '"') {
        cur += "\\".repeat(Math.floor(n / 2));
        i += n - 1;
        if (n % 2 === 1) {
          cur += '"';
          i++;
        }
        has = true;
      } else {
        cur += "\\".repeat(n);
        i += n - 1;
        has = true;
      }
    } else if (ch === '"') {
      quoted = !quoted;
      has = true;
    } else if ((ch === " " || ch === "\t") && !quoted) {
      if (has) args.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) args.push(cur);
  return args;
}

/** Normalized form of a Windows path for comparison (case-insensitive, either slash, no trailing slash). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => path.win32.normalize(p).replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** The `--user-data-dir` value of a Chrome command line, if any. */
export function userDataDirOf(cmd: string): string | undefined {
  for (const a of splitCommandLine(cmd)) if (a.startsWith("--user-data-dir=")) return a.slice("--user-data-dir=".length);
  return undefined;
}

export type WindowChoice = { window: Win32Window } | { result: NativeFocusResult };

/** Picks the one window that belongs to the target session, or explains why none can be activated. */
export function chooseSessionWindow(api: Pick<Win32Api, "chromeWindows" | "commandLine">, target: FocusTarget): WindowChoice {
  const windows = api.chromeWindows().filter((w) => w.title.trim() !== "" && (w.visible || w.minimized));
  const owners = new Map<number, boolean>();
  const owned = windows.filter((w) => {
    if (!owners.has(w.pid)) {
      const cmd = api.commandLine(w.pid);
      const dir = cmd ? userDataDirOf(cmd) : undefined;
      owners.set(w.pid, !!dir && samePath(dir, target.profileDir));
    }
    return owners.get(w.pid);
  });
  if (owned.length === 0) return { result: { state: "not_found", detail: `no Chrome window found for session '${target.sessionId}'` } };
  if (owned.length === 1) return { window: owned[0]! };
  const title = target.pageTitle?.trim();
  const byTitle = title ? owned.filter((w) => w.title.startsWith(title)) : [];
  if (byTitle.length === 1) return { window: byTitle[0]! };
  return { result: { state: "ambiguous", detail: `${owned.length} Chrome windows belong to session '${target.sessionId}'; none was activated` } };
}

export class WindowsFocus implements WindowFocusManager {
  readonly name = "windows";
  private api: Promise<Win32Api | Error> | undefined;

  /** `api` defaults to the Koffi binding, loaded on first use. */
  constructor(private readonly load: () => Promise<Win32Api> = loadWin32Api) {}

  async focus(target: FocusTarget): Promise<NativeFocusResult> {
    this.api ??= this.load().catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const api = await this.api;
    if (api instanceof Error) return { state: "unsupported", detail: `native window focus is not available: ${api.message.slice(0, 200)}` };
    const choice = chooseSessionWindow(api, target);
    if ("result" in choice) return choice.result;
    const w = choice.window;
    if (w.minimized) api.restore(w.hwnd);
    const accepted = api.setForeground(w.hwnd);
    if (api.foreground() === w.hwnd) return { state: "focused" };
    return {
      state: "requested",
      detail: accepted
        ? "Windows accepted the request but another window is still in front"
        : "Windows did not let this process change the foreground window (focus-stealing prevention); the window's taskbar button may flash",
    };
  }
}

/** Win32 binding through Koffi (optional dependency). Throws when Koffi or the DLLs are unavailable. */
export async function loadWin32Api(): Promise<Win32Api> {
  if (process.platform !== "win32") throw new Error("not running on Windows");
  const koffiModule = "koffi"; // optional: not resolved at build time
  const mod = (await import(koffiModule).catch(() => {
    throw new Error("the optional dependency 'koffi' is not installed");
  })) as { default?: unknown };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const koffi = (mod.default ?? mod) as any;
  const user32 = koffi.load("user32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const ntdll = koffi.load("ntdll.dll");
  const HANDLE = koffi.pointer("HANDLE", koffi.opaque());
  koffi.alias("HWND", HANDLE);
  koffi.alias("DWORD", "uint32_t");

  const FindWindowExW = user32.func("HWND __stdcall FindWindowExW(HWND hWndParent, HWND hWndChildAfter, const char16_t *lpszClass, const char16_t *lpszWindow)");
  const GetWindowThreadProcessId = user32.func("DWORD __stdcall GetWindowThreadProcessId(HWND hWnd, _Out_ DWORD *lpdwProcessId)");
  const GetWindowTextW = user32.func("int __stdcall GetWindowTextW(HWND hWnd, _Out_ uint8_t *lpString, int nMaxCount)");
  const IsWindowVisible = user32.func("bool __stdcall IsWindowVisible(HWND hWnd)");
  const IsIconic = user32.func("bool __stdcall IsIconic(HWND hWnd)");
  const ShowWindow = user32.func("bool __stdcall ShowWindow(HWND hWnd, int nCmdShow)");
  const SetForegroundWindow = user32.func("bool __stdcall SetForegroundWindow(HWND hWnd)");
  const GetForegroundWindow = user32.func("HWND __stdcall GetForegroundWindow()");
  const OpenProcess = kernel32.func("HANDLE __stdcall OpenProcess(DWORD dwDesiredAccess, bool bInheritHandle, DWORD dwProcessId)");
  const CloseHandle = kernel32.func("bool __stdcall CloseHandle(HANDLE hObject)");
  const NtQueryInformationProcess = ntdll.func("int32_t __stdcall NtQueryInformationProcess(HANDLE h, int cls, _Out_ uint8_t *buf, uint32_t len, _Out_ uint32_t *retLen)");

  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const ProcessCommandLineInformation = 60; // Windows 8.1 and later
  const SW_RESTORE = 9;
  const handles = new Map<string, unknown>();
  const key = (h: unknown) => (h === null || h === undefined ? undefined : String(koffi.address(h)));

  return {
    chromeWindows() {
      handles.clear();
      const out: Win32Window[] = [];
      for (let h: unknown = null; ; ) {
        h = FindWindowExW(null, h, "Chrome_WidgetWin_1", null);
        const k = key(h);
        if (!k || k === "0") break;
        const pid = [0];
        if (!GetWindowThreadProcessId(h, pid)) continue;
        const buf = Buffer.alloc(1024);
        const n = GetWindowTextW(h, buf, 512) as number;
        handles.set(k, h);
        out.push({ hwnd: k, pid: pid[0]!, title: buf.toString("utf16le", 0, Math.max(0, n) * 2), visible: !!IsWindowVisible(h), minimized: !!IsIconic(h) });
      }
      return out;
    },
    commandLine(pid) {
      const h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (!key(h) || key(h) === "0") return undefined;
      try {
        const buf = Buffer.alloc(65536);
        const ret = [0];
        if (NtQueryInformationProcess(h, ProcessCommandLineInformation, buf, buf.length, ret) !== 0) return undefined;
        // UNICODE_STRING { USHORT Length; USHORT MaximumLength; PWSTR Buffer; } followed by the characters.
        const len = buf.readUInt16LE(0);
        const header = process.arch === "ia32" ? 8 : 16;
        return buf.toString("utf16le", header, header + len);
      } finally {
        CloseHandle(h);
      }
    },
    restore(hwnd) {
      const h = handles.get(hwnd);
      if (h) ShowWindow(h, SW_RESTORE);
    },
    setForeground(hwnd) {
      const h = handles.get(hwnd);
      return !!h && !!SetForegroundWindow(h);
    },
    foreground() {
      return key(GetForegroundWindow());
    },
  };
}

