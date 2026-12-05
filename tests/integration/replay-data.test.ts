import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { clearSecretValues } from "../../src/server/security/index.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const SECRET = "s3cr3t-Value-42";

/** Every text file in a run folder, concatenated. */
function folderText(dir: string): string {
  let out = "";
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) out += folderText(p);
    else if (/\.(json|jsonl|md|txt)$/.test(n)) out += readFileSync(p, "utf8");
  }
  return out;
}

describe("replay test data", () => {
  let app: App;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let scenarioId: string;

  beforeAll(async () => {
    process.env.BT_TEST_SECRET = SECRET;
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ replay: { secretEnv: ["BT_TEST_SECRET"] } }));
    const c = await connectClient(app);
    const suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
    const form = { literal: `${fx.url}form.html` };
    const submit = (p: string, name: unknown, expected: unknown) => [
      { id: `${p}1`, op: "navigate", url: form },
      { id: `${p}2`, op: "fill", target: { label: "Name" }, value: name },
      { id: `${p}3`, op: "fill", target: { label: "Amount" }, value: { literal: "1000" } },
      { id: `${p}4`, op: "select", target: { label: "Kind" }, values: [{ literal: "travel" }] },
      { id: `${p}5`, op: "click", target: { role: "button", name: "Submit" } },
      { id: `${p}6`, op: "assert", check: "text", target: { testId: "result" }, expected },
    ];
    const doc = {
      schemaVersion: 1,
      title: "Generated and secret data",
      environment: { origins: [fx.url.replace(/\/$/, "")] },
      roles: [{ id: "main", profileId: "default" }],
      variables: [{ name: "customer", type: "string" }],
      cases: [
        {
          id: "TC-01",
          title: "Generated customer name",
          steps: [
            ...submit("a", { generate: { kind: "text", prefix: "Customer" } }, { literal: "/ 1000 / travel" }).slice(0, 2),
            { id: "cap", op: "capture", name: "customer", source: "value", target: { label: "Name" } },
            ...submit("a", null, { concat: [{ literal: "Saved: " }, { var: "customer" }, { literal: " / 1000 / travel" }] }).slice(2),
          ],
        },
        { id: "TC-02", title: "Secret value", steps: submit("b", { secret: "BT_TEST_SECRET" }, { concat: [{ literal: "Saved: " }, { secret: "BT_TEST_SECRET" }] }) },
      ],
    };
    const r = app.scenarios.create(suiteId, { doc, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    app.scenarios.approve(r.meta.id, 1, "lead");
    scenarioId = r.meta.id;
  });
  afterAll(async () => {
    delete process.env.BT_TEST_SECRET;
    clearSecretValues();
    await app.shutdown();
    await fx.close();
  });

  let first: { runId: string; generated: string; seed: string; clock: string };

  it("uses generated values and captures, keeps boundary literals, and records what it generated", async () => {
    const h = await app.replays.start({ scenarioId });
    const rec = await h.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["PASS", "PASS"]);
    const data = rec.replay!.data!;
    expect(data).toMatchObject({ generatorVersion: 1, values: [{ stepId: "a2", rule: "text", value: expect.stringMatching(new RegExp(`^Customer ${data.namespace}-`)) }] });
    const generated = data.values[0]!.value;
    const evs = app.runs.store.events(h.runId);
    const fills = evs.filter((e) => e.tool === "browser_fill");
    expect((fills[0]!.data!.intent as { args: Record<string, unknown> }).args).toMatchObject({ value: generated, input: { kind: "generated", rule: "text" } });
    expect((fills[1]!.data!.intent as { args: Record<string, unknown> }).args).toMatchObject({ value: "1000" });
    expect(evs.find((e) => e.tool === "browser_capture")).toMatchObject({ status: "OK" });
    first = { runId: h.runId, generated, seed: data.seed, clock: data.clock };
  });

  it("never persists the secret: events, run record, plan and reports are redacted", async () => {
    const evs = app.runs.store.events(first.runId);
    const secretFill = evs.filter((e) => e.tool === "browser_fill" && e.caseId === "TC-02")[0]!;
    expect((secretFill.data!.intent as { args: Record<string, unknown> }).args).toMatchObject({ value: "[REDACTED]", input: { kind: "secret", name: "BT_TEST_SECRET" } });
    app.runs.generateReport(first.runId, { json: true });
    const text = folderText(app.runs.store.runDir(first.runId));
    expect(text).toContain("TC-02");
    expect(text).not.toContain(SECRET);
    expect(text).toContain("[REDACTED_SECRET]");
  });

  it("reproduces the generated values from the recorded seed and reference clock", async () => {
    const h = await app.replays.start({ scenarioId, data: { seed: first.seed, clock: first.clock } });
    const rec = await h.done;
    expect(rec.replay!.data).toMatchObject({ seed: first.seed, clock: first.clock, values: [{ value: first.generated }] });
    await expect(app.replays.start({ scenarioId, data: { seed: "bad seed!" } })).rejects.toMatchObject({ code: "INVALID_DATA" });
    await expect(app.replays.start({ scenarioId, data: { clock: "yesterday" } })).rejects.toMatchObject({ code: "INVALID_DATA" });
  });
});
