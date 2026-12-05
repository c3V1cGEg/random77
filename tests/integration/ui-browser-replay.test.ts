import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "../../src/server/app.js";
import { testBrowserOptions } from "../helpers/browser.js";
import { connectClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** The replay flow in the bundled UI: scenario → preflight → confirmation → run with a checkpoint → confirm. */
describe("replay in the bundled UI in a real browser", () => {
  let app: App;
  let browser: Browser;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let scenarioId: string;
  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-ui-replay-"));

  beforeAll(async () => {
    await build({ configFile: path.join(ROOT, "vite.config.ts"), logLevel: "silent", build: { outDir: uiDir, emptyOutDir: true } });
    fx = await startFixtureServer();
    app = new App({ config: testConfig(), uiDir, resourcesDir: path.join(ROOT, "resources"), log: () => {} });
    await app.start();
    const c = await connectClient(app);
    const suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
    const doc = {
      schemaVersion: 1,
      title: "Form by hand",
      environment: { origins: [fx.origin] },
      roles: [{ id: "main", profileId: "default" }],
      params: [{ name: "amount", required: true }],
      cases: [
        {
          id: "TC-01",
          title: "Fill the form",
          steps: [
            { id: "s1", op: "navigate", url: { literal: `${fx.url}form.html` } },
            { id: "s2", op: "fill", target: { label: "Name" }, value: { generate: { kind: "text", prefix: "Gen" } } },
            { id: "s3", op: "fill", target: { label: "Amount" }, value: { param: "amount" } },
            { id: "cp", op: "checkpoint", instruction: "Tick Urgent in the browser", expectedState: "Urgent is checked" },
            { id: "s5", op: "assert", check: "value", target: { label: "Amount" }, expected: { param: "amount" } },
          ],
        },
      ],
    };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    scenarioId = r.meta.id;
    const o = testBrowserOptions();
    browser = await chromium.launch({ headless: true, ...(o.executablePath ? { executablePath: o.executablePath } : {}), ...(o.channel ? { channel: o.channel } : {}) });
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    await app?.shutdown();
    await fx?.close();
    fs.rmSync(uiDir, { recursive: true, force: true });
  });

  it("approves, checks the preflight with a parameter, starts the replay, confirms the checkpoint and shows the replay in the run list", async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && !/status of 4\d\d/.test(m.text()) && errors.push(m.text()));
    await page.goto(app.url);
    await page.getByRole("link", { name: "tests" }).click();
    await page.getByRole("link", { name: "Form by hand" }).click();
    expect(new URL(page.url()).pathname).toBe(`/scenarios/${scenarioId}`);

    // A draft cannot be replayed: the preflight says why and what to do.
    const pf = page.getByLabel("Preflight");
    await pf.getByRole("heading", { name: "Preflight blocked" }).waitFor();
    await pf.getByText("What to do: Review the revision and approve it").waitFor();
    await page.getByRole("button", { name: "Approve r1" }).click();
    await page.getByText("What to do: Enter a value for each missing parameter").waitFor();
    await page.getByLabel(/amount/).fill("42");
    await page.getByRole("button", { name: "Check again" }).click();
    await pf.getByRole("heading", { name: "Preflight ready" }).waitFor();
    for (const t of ["Tick Urgent in the browser", "1 generated value(s) (text)", "main → profile default", fx.origin]) await pf.getByText(t, { exact: false }).first().waitFor();

    const start = page.getByRole("button", { name: "Start replay" });
    expect(await start.isDisabled()).toBe(true);
    await page.getByLabel(/I reviewed the preflight/).check();
    await start.click();
    await page.waitForURL(/\/runs\//);
    const runId = decodeURIComponent(new URL(page.url()).pathname.split("/").pop()!);

    // The replay waits at the checkpoint with the instruction; generated data is shown redacted.
    const cp = page.getByLabel("Checkpoint");
    await cp.getByText("Tick Urgent in the browser").waitFor({ timeout: 15_000 });
    const generated = app.runs.store.get(runId).replay!.data!.values[0]!.value;
    expect(generated).toMatch(/Gen/);
    await page.getByLabel("Test data").getByText("s2 text:", { exact: false }).waitFor();
    expect(await page.content()).not.toContain(generated);
    await app.sessions.page("main").page.getByLabel("Urgent").check();
    await page.getByLabel("What did you do?").fill("Ticked Urgent");
    await cp.getByRole("button", { name: "Confirm checkpoint" }).click();
    await page.getByText("completed", { exact: true }).first().waitFor({ timeout: 15_000 });
    await page.getByText("PASS", { exact: true }).first().waitFor();
    expect(app.runs.store.events(runId).find((e) => e.type === "intervention")).toMatchObject({ actor: "human", data: { note: "Ticked Urgent" } });

    // The run list labels the replay and links its scenario revision.
    await page.getByRole("link", { name: "tests" }).click();
    await page.getByRole("link", { name: `${scenarioId} r1` }).waitFor();
    expect(await page.getByText("replay", { exact: true }).count()).toBe(1);
    expect(errors).toEqual([]);
  });
});
