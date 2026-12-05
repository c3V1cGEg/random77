import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("scenarios over MCP and the HTTP API", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let cookie: string;
  const api = (p: string, init: RequestInit & { csrf?: boolean } = {}) => {
    const { csrf = true, ...rest } = init;
    const headers: Record<string, string> = { Cookie: cookie, ...(rest.body ? { "Content-Type": "application/json" } : {}), ...(csrf && rest.method && rest.method !== "GET" ? { "x-ui-token": app.uiSecret } : {}) };
    return fetch(`${app.url}api/${p}`, { ...rest, headers });
  };
  const post = (p: string, body: unknown, csrf = true) => api(p, { method: "POST", body: JSON.stringify(body), csrf });

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    cookie = `bt_ui=${encodeURIComponent(app.uiSecret)}`;
    c = await connectClient(app);
    const s = { sessionId: "default" };
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}form.html` });
    expect((await c.call("browser_navigate", { ...s, url: `${fx.url}form.html` })).status).toBe("OK");
    expect((await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "Bob" })).status).toBe("OK");
    expect((await c.call("browser_fill", { ...s, target: { label: "Amount" }, value: "12" })).status).toBe("OK");
    expect((await c.call("browser_select_option", { ...s, target: { label: "Kind" }, values: ["travel"] })).status).toBe("OK");
    expect((await c.call("browser_click", { ...s, target: { role: "button", name: "Submit" } })).status).toBe("OK");
    expect((await c.call("browser_assert", { ...s, check: "text", target: { testId: "result" }, expected: "Saved: Bob / 12 / travel" })).passed).toBe(true);
    expect((await c.call("browser_assert", { ...s, check: "text", target: { testId: "result" }, expected: "Nope" })).passed).toBe(false);
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("records a draft from a finished run over MCP only", async () => {
    const early = await c.call("scenario_record", { run: c.run });
    expect(early).toMatchObject({ status: "ERROR", code: "RUN_NOT_FINISHED" });
    expect((await c.call("test_run_finish", { run: c.run })).status).toBe("OK");
    expect(await c.call("scenario_record", { run: "r_missing1" })).toMatchObject({ status: "ERROR", code: "RUN_NOT_FOUND" });

    const before = app.runs.store.events(c.run).length;
    const rec = await c.call("scenario_record", { run: c.run });
    expect(rec).toMatchObject({ status: "OK", revision: 1, state: "draft", legacy: false, omittedCount: 1, gaps: [] });
    expect(rec.omitted[0]).toMatchObject({ tool: "browser_assert", status: "FAILED" });
    expect(rec.hint).toMatch(/Only a human can approve/);
    expect(app.runs.store.events(c.run)).toHaveLength(before);

    const got = await c.call("scenario_get", { scenario: rec.scenario });
    expect(got).toMatchObject({ status: "OK", revision: 1, state: "draft", document: { id: rec.scenario, sourceRun: c.run, revision: 1 } });
    const steps = got.document.cases.flatMap((x: { steps: { op: string }[] }) => x.steps.map((st) => st.op));
    expect(steps).toEqual(["navigate", "fill", "fill", "select", "click", "assert"]);

    // There is no approval tool: the agent cannot approve its own scenario.
    const tools = (await c.client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("scenario_"));
    expect(tools.sort()).toEqual(["scenario_get", "scenario_list", "scenario_preflight", "scenario_record", "scenario_revise"]);
    expect((await c.call("scenario_list", {})).scenarios).toEqual([expect.objectContaining({ scenario: rec.scenario, revisions: [{ revision: 1, state: "draft", gaps: 0 }] })]);
  });

  it("revises over MCP, refuses unsafe content, carries gaps, and approves only over HTTP with CSRF", async () => {
    const id = (await c.call("scenario_list", {})).scenarios[0].scenario as string;
    const doc = (await c.call("scenario_get", { scenario: id })).document;

    // A literal credential and a script URL are refused; nothing is written.
    const leak = structuredClone(doc);
    leak.cases[0].steps[1].value = { literal: "password=hunter2secret" };
    expect(await c.call("scenario_revise", { scenario: id, document: leak, note: "x" })).toMatchObject({ status: "ERROR", code: "INVALID_SCENARIO" });
    const js = structuredClone(doc);
    js.cases[0].steps[0].url = { literal: "javascript:alert(1)" };
    expect(await c.call("scenario_revise", { scenario: id, document: js, note: "x" })).toMatchObject({ status: "ERROR", code: "INVALID_SCENARIO" });
    expect(app.scenarios.filesOnDisk(id)).toEqual([1]);

    // A positional target is a gap: saved as a draft, which a human cannot approve.
    const nth = structuredClone(doc);
    nth.cases[0].steps[4].target = { role: "button", nth: 0 };
    const r2 = await c.call("scenario_revise", { scenario: id, document: nth, note: "click the first button" });
    expect(r2).toMatchObject({ status: "OK", revision: 2, state: "draft" });
    expect(r2.gaps.map((g: { code: string }) => g.code)).toContain("POSITIONAL");

    expect((await post(`scenarios/${id}/revisions/2/approve`, {}, false)).status).toBe(403);
    const refused = await post(`scenarios/${id}/revisions/2/approve`, {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "NOT_APPROVABLE" });

    // Over HTTP the human submits a fixed revision and approves it.
    expect((await post(`scenarios/${id}/revisions`, { document: doc, note: "back to the named button" }, false)).status).toBe(403);
    expect((await post(`scenarios/${id}/revisions`, { document: doc })).status).toBe(400);
    const r3 = await post(`scenarios/${id}/revisions`, { document: doc, note: "back to the named button", author: "lead" });
    expect(r3.status).toBe(201);
    expect(await r3.json()).toMatchObject({ revision: { revision: 3, state: "draft", createdBy: "lead", gaps: [] } });
    const ok = await post(`scenarios/${id}/revisions/3/approve`, { author: "lead" });
    expect(ok.status).toBe(200);
    const meta = (await ok.json()).scenario;
    expect(meta.revisions.map((r: { state: string }) => r.state)).toEqual(["draft", "draft", "approved"]);
    expect(meta.revisions[2]).toMatchObject({ approvedBy: "lead" });
    expect(app.scenarios.refFor(id, 3)).toMatchObject({ scenarioId: id, revision: 3 });
    expect(() => app.scenarios.refFor(id, 2)).toThrow(/not approved/);
    expect((await c.call("scenario_get", { scenario: id, revision: 3 })).state).toBe("approved");
  });

  it("reads scenarios over HTTP and rejects bad IDs and revisions", async () => {
    expect((await fetch(`${app.url}api/scenarios`)).status).toBe(401);
    const list = await (await api("scenarios")).json();
    expect(list.scenarios).toHaveLength(1);
    const id = list.scenarios[0].id as string;
    expect((await (await api(`scenarios?suiteId=s_none`)).json()).scenarios).toEqual([]);
    expect((await (await api(`scenarios/${id}`)).json()).scenario.revisions).toHaveLength(3);
    const rev = await (await api(`scenarios/${id}/revisions/1`)).json();
    expect(rev).toMatchObject({ revision: { revision: 1, state: "draft" }, document: { id, revision: 1 } });
    expect((await api(`scenarios/${id}/revisions/9`)).status).toBe(404);
    expect((await api(`scenarios/${id}/revisions/0`)).status).toBe(400);
    expect((await api("scenarios/sc_missing1")).status).toBe(404);
    expect((await api("scenarios/..%2F..%2Fruns")).status).toBe(404);
    expect((await post(`scenarios/${id}/revisions/3/approve`, { author: "x", extra: 1 })).status).toBe(400);

    // A human can also record a draft from a finished run; an unfinished one is refused.
    const fromRun = await post(`runs/${c.run}/scenario`, {});
    expect(fromRun.status).toBe(201);
    expect(await fromRun.json()).toMatchObject({ revision: { revision: 1, state: "draft", createdBy: "human" }, legacy: false });
    const c2 = await connectClient(app);
    try {
      const busy = await post(`runs/${c2.run}/scenario`, {});
      expect(busy.status).toBe(409);
      expect(await busy.json()).toMatchObject({ code: "RUN_NOT_FINISHED" });
    } finally {
      await c2.close();
    }
  });
});
