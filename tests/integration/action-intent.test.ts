import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const REF = (label: string) => new RegExp(`${label} \\[ref=(s\\d+(?:f\\d+)?e\\d+)\\]`);

describe("structured intent on action and assertion events", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { sessionId: "default", profileId: "default", url: `${fx.url}intent.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  const intents = () =>
    app.runs.store
      .events(c.run)
      .filter((e) => e.type === "action" || e.type === "assertion")
      .map((e) => e.data?.intent as Record<string, any> | undefined);

  it("records tool, semantic target and arguments for every action and assertion", async () => {
    const snap = await c.call("browser_snapshot", { sessionId: "default" });
    const userRef = REF('textbox "User"').exec(snap.snapshot)?.[1];
    const saveRef = REF('button "Save"').exec(snap.snapshot)?.[1];
    const openRef = REF('button "Open"').exec(snap.snapshot)?.[1];
    expect(userRef && saveRef && openRef).toBeTruthy();

    expect((await c.call("browser_fill", { sessionId: "default", target: { ref: userRef }, value: "alice" })).status).toBe("OK");
    expect((await c.call("browser_fill", { sessionId: "default", target: { label: "Password" }, value: "hunter2-plain" })).status).toBe("OK");
    expect((await c.call("browser_fill", { sessionId: "default", target: { placeholder: "Search orders" }, value: "token=abcdef123456" })).status).toBe("OK");
    expect((await c.call("browser_click", { sessionId: "default", target: { ref: openRef } })).status).toBe("OK");
    expect((await c.call("browser_click", { sessionId: "default", target: { role: "button", name: "Open", nth: 1 } })).status).toBe("OK");
    expect((await c.call("browser_click", { sessionId: "default", target: { ref: saveRef } })).status).toBe("OK");
    expect((await c.call("browser_press_key", { sessionId: "default", key: "Tab" })).status).toBe("OK");
    expect((await c.call("browser_assert", { sessionId: "default", check: "text", target: { testId: "out" }, expected: "saved" })).passed).toBe(true);
    expect((await c.call("browser_navigate", { sessionId: "default", url: `${fx.url}form.html?session=abc` })).status).toBe("OK");

    const [fillUser, fillPw, fillSearch, clickOpen, clickNth, clickSave, press, assert, nav] = intents();
    expect(fillUser).toEqual({ v: 1, tool: "browser_fill", ref: userRef, target: { role: "textbox", name: "User", exact: true }, args: { value: "alice" } });
    expect(fillPw).toMatchObject({ tool: "browser_fill", target: { label: "Password" }, args: { value: "[REDACTED]", redacted: true } });
    expect(fillSearch).toMatchObject({ target: { placeholder: "Search orders" }, args: { redacted: true } });
    expect(fillSearch!.args.value).not.toContain("abcdef123456");
    // The step summary shows what was typed, so a reader can repeat the step; secrets stay redacted.
    const fills = app.runs.store.events(c.run).filter((e) => e.type === "action" && e.tool === "browser_fill").map((e) => e.summary);
    expect(fills[0]).toMatch(/^fill .* with "alice" \[default\/p1\]: OK$/);
    expect(fills[1]).toBe('fill label "Password" with [REDACTED] [default/p1]: OK');
    expect(fills[2]).toContain("with [REDACTED]");
    expect(fills.join("\n")).not.toMatch(/hunter2|abcdef123456/);
    // Two "Open" buttons: the name alone is not unique, so the step is flagged.
    expect(clickOpen).toMatchObject({ ref: openRef, target: { role: "button", name: "Open" }, targetIssue: "ambiguous" });
    expect(clickNth).toMatchObject({ target: { role: "button", name: "Open", nth: 1 }, targetIssue: "positional" });
    expect(clickSave).toMatchObject({ ref: saveRef, target: { role: "button", name: "Save", exact: true } });
    expect(clickSave!.targetIssue).toBeUndefined();
    expect(press).toMatchObject({ tool: "browser_press_key", args: { key: "Tab" } });
    expect(assert).toMatchObject({ tool: "browser_assert", target: { testId: "out" }, args: { check: "text", expected: "saved" } });
    expect(nav).toMatchObject({ tool: "browser_navigate", args: { url: expect.stringMatching(/form\.html\?…$/) } });
    for (const i of [fillUser, fillPw, clickSave, assert]) expect(i).not.toHaveProperty("target.ref");
  });

  it("never writes a secret to steps.jsonl", () => {
    const file = path.join(app.runs.store.runDir(c.run), "steps.jsonl");
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("hunter2-plain");
    expect(text).not.toContain("abcdef123456");
    expect(text).not.toContain("session=abc");
  });

  it("does not add intent to observations", async () => {
    await c.call("browser_snapshot", { sessionId: "default" });
    const last = app.runs.store.events(c.run).filter((e) => e.type === "observation").pop();
    expect(last?.data?.intent).toBeUndefined();
  });
});
