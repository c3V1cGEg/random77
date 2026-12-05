import { describe, expect, it } from "vitest";
import { chooseSessionWindow, samePath, splitCommandLine, userDataDirOf, WindowsFocus, type Win32Api, type Win32Window } from "../../src/server/browser/focusWindows.js";
import { platformFocusManager } from "../../src/server/browser/focus.js";

const REQ = String.raw`C:\Users\tester\bt\profiles\requester`;
const APP = String.raw`C:\Users\tester\bt\profiles\approver`;
const chrome = (dir: string, extra = "") => String.raw`"C:\Program Files\Google\Chrome\Application\chrome.exe" --no-first-run "--user-data-dir=${dir}" --remote-debugging-pipe ${extra}about:blank`;

/** In-memory Win32: windows, process command lines and the foreground window. */
class FakeWin32 implements Win32Api {
  fg: string | undefined = "desktop";
  restored: string[] = [];
  refuse = false;
  constructor(
    public windows: Win32Window[],
    public cmd: Record<number, string>,
  ) {}
  chromeWindows() {
    return this.windows;
  }
  commandLine(pid: number) {
    return this.cmd[pid];
  }
  restore(h: string) {
    this.restored.push(h);
    const w = this.windows.find((x) => x.hwnd === h)!;
    w.minimized = false;
  }
  setForeground(h: string) {
    if (this.refuse) return false;
    this.fg = h;
    return true;
  }
  foreground() {
    return this.fg;
  }
}

const win = (hwnd: string, pid: number, title: string, more: Partial<Win32Window> = {}): Win32Window => ({ hwnd, pid, title, visible: true, minimized: false, ...more });

describe("Windows command line parsing", () => {
  it("splits quoted arguments and finds the profile directory", () => {
    expect(splitCommandLine(String.raw`a "b c" d\"e "f\\" g`)).toEqual(["a", "b c", 'd"e', "f\\", "g"]);
    expect(userDataDirOf(chrome(String.raw`C:\Users\a b\profiles\x`))).toBe(String.raw`C:\Users\a b\profiles\x`);
    expect(userDataDirOf(String.raw`chrome.exe --user-data-dir=C:\p\requester --type=renderer`)).toBe(String.raw`C:\p\requester`);
    expect(userDataDirOf("chrome.exe --flag")).toBeUndefined();
  });

  it("compares paths case-insensitively with either slash, never by prefix", () => {
    expect(samePath(String.raw`C:\P\Requester\ `.trim(), "c:/p/requester/")).toBe(true);
    expect(samePath(String.raw`C:\p\requester2`, String.raw`C:\p\requester`)).toBe(false);
  });
});

describe("choosing a session's window", () => {
  const api = () =>
    new FakeWin32(
      [
        win("1", 100, "Orders — Demo Orders - Google Chrome"),
        win("2", 200, "Orders — Demo Orders - Google Chrome"),
        win("3", 300, "Inbox - Google Chrome"), // the user's own Chrome
        win("4", 100, "", { visible: false }), // hidden helper window of the same process
      ],
      { 100: chrome(REQ), 200: chrome(APP), 300: String.raw`"C:\Program Files\Google\Chrome\Application\chrome.exe"` },
    );

  it("maps by profile directory even when the titles are identical", () => {
    expect(chooseSessionWindow(api(), { sessionId: "requester", profileDir: REQ, pageTitle: "Orders — Demo Orders" })).toEqual({ window: expect.objectContaining({ hwnd: "1" }) });
    expect(chooseSessionWindow(api(), { sessionId: "approver", profileDir: APP.toLowerCase() })).toEqual({ window: expect.objectContaining({ hwnd: "2" }) });
  });

  it("does not guess: unknown profile is not_found, two windows without a distinguishing title are ambiguous", () => {
    expect(chooseSessionWindow(api(), { sessionId: "x", profileDir: String.raw`C:\p\other` })).toMatchObject({ result: { state: "not_found" } });
    const a = api();
    a.windows.push(win("5", 100, "Orders — Demo Orders - Google Chrome"));
    expect(chooseSessionWindow(a, { sessionId: "requester", profileDir: REQ, pageTitle: "Orders — Demo Orders" })).toMatchObject({ result: { state: "ambiguous" } });
    // A popup window with another title: the primary page's title decides.
    const b = api();
    b.windows.push(win("6", 100, "Pick a file - Google Chrome"));
    expect(chooseSessionWindow(b, { sessionId: "requester", profileDir: REQ, pageTitle: "Orders — Demo Orders" })).toEqual({ window: expect.objectContaining({ hwnd: "1" }) });
    expect(chooseSessionWindow(b, { sessionId: "requester", profileDir: REQ })).toMatchObject({ result: { state: "ambiguous" } });
  });

  it("a process whose command line cannot be read is never matched", () => {
    const a = api();
    delete a.cmd[100];
    expect(chooseSessionWindow(a, { sessionId: "requester", profileDir: REQ })).toMatchObject({ result: { state: "not_found" } });
  });
});

describe("WindowsFocus", () => {
  it("restores a minimized window, activates it and verifies the foreground window", async () => {
    const a = new FakeWin32([win("1", 100, "Orders - Google Chrome", { minimized: true, visible: false })], { 100: chrome(REQ) });
    const f = new WindowsFocus(async () => a);
    expect(await f.focus({ sessionId: "requester", profileDir: REQ })).toEqual({ state: "focused" });
    expect(a.restored).toEqual(["1"]);
    expect(a.fg).toBe("1");
  });

  it("reports a refused activation as requested, not focused", async () => {
    const a = new FakeWin32([win("1", 100, "Orders - Google Chrome")], { 100: chrome(REQ) });
    a.refuse = true;
    const r = await new WindowsFocus(async () => a).focus({ sessionId: "requester", profileDir: REQ });
    expect(r).toMatchObject({ state: "requested" });
    expect(r.detail).toContain("focus-stealing");
  });

  it("reports a missing native binding as unsupported", async () => {
    const f = new WindowsFocus(async () => {
      throw new Error("the optional dependency 'koffi' is not installed");
    });
    const r = await f.focus({ sessionId: "s", profileDir: REQ });
    expect(r).toMatchObject({ state: "unsupported" });
    expect(r.detail).toContain("koffi");
  });

  it("is the adapter chosen on Windows; other platforms without one get none", async () => {
    expect((await platformFocusManager("win32")).name).toBe("windows");
    expect((await platformFocusManager("linux")).name).toBe("none");
  });

  it("the real binding refuses to load outside Windows", async () => {
    if (process.platform === "win32") return;
    const r = await new WindowsFocus().focus({ sessionId: "s", profileDir: REQ });
    expect(r).toMatchObject({ state: "unsupported", detail: expect.stringContaining("not running on Windows") });
  });
});
