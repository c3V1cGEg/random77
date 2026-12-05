import { describe, expect, it } from "vitest";
import { browserPidsForProfile, MacFocus, type MacApi, type MacWindow } from "../../src/server/browser/focusMac.js";
import { platformFocusManager } from "../../src/server/browser/focus.js";

const REQ = "/Users/tester/bt/profiles/requester";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PS = [
  `  101 ${CHROME} --no-first-run --user-data-dir=${REQ} --remote-debugging-pipe about:blank`,
  `  102 ${CHROME} Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer --user-data-dir=${REQ}`,
  `  201 ${CHROME} --no-first-run --user-data-dir=${REQ}2 --remote-debugging-pipe about:blank`,
  `  301 ${CHROME}`,
  `  401 ${CHROME} --user-data-dir=/Users/a b/profiles/x --remote-debugging-pipe`,
].join("\n");

class FakeMac implements MacApi {
  trust = true;
  front: { pid: number; id: string } | undefined;
  activated: MacWindow[] = [];
  refuse = false;
  constructor(
    public ps: string,
    public wins: Record<number, MacWindow[]>,
  ) {}
  trusted() {
    return this.trust;
  }
  async processList() {
    return this.ps;
  }
  windows(pid: number) {
    return this.wins[pid] ?? [];
  }
  activate(pid: number, w: MacWindow) {
    this.activated.push(w);
    if (this.refuse) return false;
    this.front = { pid, id: w.id };
    return true;
  }
  isFocused(pid: number, id: string) {
    return this.front?.pid === pid && this.front.id === id;
  }
}

describe("macOS process matching", () => {
  it("finds the browser process of exactly this profile, skipping helpers and longer paths", () => {
    expect(browserPidsForProfile(PS, REQ)).toEqual([101]);
    expect(browserPidsForProfile(PS, `${REQ}/`)).toEqual([101]);
    expect(browserPidsForProfile(PS, `${REQ}2`)).toEqual([201]);
    expect(browserPidsForProfile(PS, "/Users/a b/profiles/x")).toEqual([401]);
    expect(browserPidsForProfile(PS, "/Users/tester/bt/profiles")).toEqual([]);
  });
});

describe("MacFocus", () => {
  const target = { sessionId: "requester", profileDir: REQ, pageTitle: "Orders — Demo Orders" };

  it("raises the session's window and verifies it is focused", async () => {
    const m = new FakeMac(PS, { 101: [{ id: "0", title: "Orders — Demo Orders", minimized: true }] });
    expect(await new MacFocus(async () => m).focus(target)).toEqual({ state: "focused" });
    expect(m.activated).toEqual([{ id: "0", title: "Orders — Demo Orders", minimized: true }]);
  });

  it("without Accessibility permission, does nothing and says how to grant it", async () => {
    const m = new FakeMac(PS, { 101: [{ id: "0", title: "Orders", minimized: false }] });
    m.trust = false;
    const r = await new MacFocus(async () => m).focus(target);
    expect(r).toMatchObject({ state: "unsupported" });
    expect(r.detail).toContain("Privacy & Security > Accessibility");
    expect(m.activated).toEqual([]);
  });

  it("refuses ambiguous windows and reports unknown profiles", async () => {
    const two = new FakeMac(PS, { 101: [{ id: "0", title: "Orders — Demo Orders", minimized: false }, { id: "1", title: "Orders — Demo Orders", minimized: false }] });
    expect(await new MacFocus(async () => two).focus(target)).toMatchObject({ state: "ambiguous" });
    expect(two.activated).toEqual([]);
    const popup = new FakeMac(PS, { 101: [{ id: "0", title: "Pick a file", minimized: false }, { id: "1", title: "Orders — Demo Orders", minimized: false }] });
    expect(await new MacFocus(async () => popup).focus(target)).toEqual({ state: "focused" });
    expect(popup.activated.map((w) => w.id)).toEqual(["1"]);
    expect(await new MacFocus(async () => two).focus({ ...target, profileDir: "/nowhere" })).toMatchObject({ state: "not_found" });
  });

  it("reports a refused activation as requested", async () => {
    const m = new FakeMac(PS, { 101: [{ id: "0", title: "Orders", minimized: false }] });
    m.refuse = true;
    expect(await new MacFocus(async () => m).focus(target)).toMatchObject({ state: "requested", detail: "macOS refused to raise the window" });
  });

  it("is the adapter chosen on macOS, and the real binding refuses to load elsewhere", async () => {
    expect((await platformFocusManager("darwin")).name).toBe("macos");
    if (process.platform === "darwin") return;
    expect(await new MacFocus().focus(target)).toMatchObject({ state: "unsupported", detail: expect.stringContaining("not running on macOS") });
  });
});
