import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/** Raw request so Host and Origin can be forged. */
function raw(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path, headers: { host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("replay HTTP API", () => {
  let fx: FixtureServer;
  let app: App;
  let cookie: string;
  let suiteId: string;
  const api = async (p: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const r = await fetch(`${app.url}api/${p}`, {
      method,
      headers: { Cookie: cookie, ...(method !== "GET" ? { "Content-Type": "application/json", "x-ui-token": app.uiSecret } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const until = async (cond: () => Promise<boolean> | boolean, ms = 15_000) => {
    const t0 = Date.now();
    while (!(await cond())) {
      if (Date.now() - t0 > ms) throw new Error("condition not reached");
      await new Promise((r) => setTimeout(r, 30));
    }
  };
  const create = (doc: Record<string, unknown>) => {
    const r = app.scenarios.create(suiteId, { doc: { schemaVersion: 1, environment: { origins: [fx.origin] }, roles: [{ id: "main", profileId: "default" }], ...doc }, createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    return r.meta.id;
  };

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig());
    cookie = `bt_ui=${encodeURIComponent(app.uiSecret)}`;
    const c = await connectClient(app);
    suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
  });
  afterAll(async () => {
    await app?.shutdown();
    await fx.close();
  });

  it("lists scenarios and revisions, runs the preflight, approves and starts a replay with parameters", async () => {
    const id = create({
      title: "Param form",
      params: [{ name: "who", required: true }],
      cases: [
        {
          id: "TC-01",
          title: "Fill the name",
          steps: [
            { id: "s1", op: "navigate", url: { literal: `${fx.url}form.html` } },
            { id: "s2", op: "fill", target: { label: "Name" }, value: { param: "who" } },
            { id: "s3", op: "assert", check: "value", target: { label: "Name" }, expected: { param: "who" } },
          ],
        },
      ],
    });
    expect((await api(`scenarios?suiteId=${suiteId}`)).body.scenarios.map((s: { id: string }) => s.id)).toContain(id);
    expect((await api(`scenarios/${id}/revisions/1`)).body.document.title).toBe("Param form");
    expect((await api(`scenarios/${id}/revisions/9`)).status).toBe(404);

    // Not approved: the preflight says so and the start is refused with it.
    expect((await api(`scenarios/${id}/preflight`, { params: { who: "Ada" } })).body.preflight.ok).toBe(false);
    const refused = await api(`scenarios/${id}/replays`, { params: { who: "Ada" } });
    expect(refused).toMatchObject({ status: 409, body: { code: "NOT_APPROVED", preflight: { ok: false } } });
    expect((await api(`scenarios/${id}/revisions/1/approve`, { author: "lead" })).status).toBe(200);
    expect((await api(`scenarios/${id}/replays`, {})).body).toMatchObject({ code: "MISSING_PARAMS" });
    expect((await api(`scenarios/${id}/replays`, { params: { who: "Ada" }, bogus: 1 })).status).toBe(400);
    expect((await api(`scenarios/nope/replays`, {})).status).toBe(404);

    const started = await api(`scenarios/${id}/replays`, { params: { who: "Ada" } });
    expect(started.status).toBe(202);
    expect(started.body.replay).toMatchObject({ scenarioId: id, scenarioRevision: 1, params: { who: "Ada" }, lifecycle: "active" });
    const runId = started.body.run.id as string;
    await until(async () => (await api(`runs/${runId}/replay`)).body.replay.lifecycle === "completed");
    const st = (await api(`runs/${runId}/replay`)).body.replay;
    expect(st).toMatchObject({ executing: false, counts: { PASS: 1 }, outcome: expect.stringContaining("finished") });
    expect(st.position).toBeUndefined();
    expect((await api("runs")).body.runs.find((r: { id: string }) => r.id === runId)).toMatchObject({ lifecycle: "completed" });
    // An ordinary run has no replay status.
    const plain = app.runs.store.listRuns().find((r) => r.mode !== "replay")!;
    expect((await api(`runs/${plain.id}/replay`)).status).toBe(404);
  });

  it("controls a replay with the run control and confirms its checkpoint over HTTP", async () => {
    const id = create({
      title: "Checkpoint over HTTP",
      variables: [{ name: "ref", type: "id" }],
      cases: [
        {
          id: "TC-01",
          title: "Manual",
          steps: [
            { id: "s1", op: "navigate", url: { literal: `${fx.url}form.html` } },
            { id: "cp", op: "checkpoint", instruction: "Type a name", expectedState: "Name is set", provides: ["ref"] },
            { id: "s3", op: "assert", check: "value", target: { label: "Name" }, expected: { literal: "by hand" } },
          ],
        },
      ],
    });
    app.scenarios.approve(id, 1, "lead");
    const runId = (await api(`scenarios/${id}/replays`, {})).body.run.id as string;
    await until(async () => (await api(`runs/${runId}/replay`)).body.replay.checkpoint?.stepId === "cp");
    expect((await api(`runs/${runId}/replay`)).body.replay.checkpoint).toMatchObject({ instruction: "Type a name", provides: ["ref"] });
    // Run control is the existing endpoint; pausing while waiting at a checkpoint is allowed.
    expect((await api(`runs/${runId}/control`, { action: "pause" })).status).toBe(200);
    expect((await api(`runs/${runId}/control`, { action: "resume" })).status).toBe(200);

    expect((await api(`runs/${runId}/checkpoint`, { note: "" })).body).toMatchObject({ code: "INVALID_ARGS" });
    expect((await api(`runs/${runId}/checkpoint`, { note: "done", variables: { ref: "R-1" }, stepId: "other" })).status).toBe(409);
    expect((await api(`runs/${runId}/checkpoint`, { note: "done", variables: { ref: "bad id!" } })).status).toBe(400);
    await app.sessions.page("main").page.getByLabel("Name").fill("by hand");
    const ok = await api(`runs/${runId}/checkpoint`, { note: "typed it", variables: { ref: "R-1" }, author: "lead" });
    expect(ok).toMatchObject({ status: 200, body: { confirmed: "cp" } });
    await until(async () => (await api(`runs/${runId}/replay`)).body.replay.lifecycle === "completed");
    expect((await api(`runs/${runId}/replay`)).body.replay).toMatchObject({ counts: { PASS: 1 }, captured: ["ref"] });
    expect(app.runs.store.events(runId).find((e) => e.type === "intervention")).toMatchObject({ actor: "human", data: { by: "lead", note: "typed it" } });
    // Nothing to confirm or resume any more.
    expect((await api(`runs/${runId}/checkpoint`, { note: "again" })).body).toMatchObject({ code: "NO_CHECKPOINT" });
    expect((await api(`runs/${runId}/replay/resume`, {})).body).toMatchObject({ code: "NOT_RESUMABLE" });
  });

  it("applies the loopback, token and CSRF rules to the replay routes", async () => {
    const port = Number(new URL(app.url).port);
    const id = app.scenarios.list({ suiteId })[0]!.id;
    const runId = app.runs.store.listRuns().find((r) => r.mode === "replay")!.id;
    const body = JSON.stringify({});
    const json = { "content-type": "application/json" };
    const posts = [`/api/scenarios/${id}/replays`, `/api/scenarios/${id}/preflight`, `/api/runs/${runId}/checkpoint`, `/api/runs/${runId}/replay/resume`];
    for (const p of posts) {
      // No UI cookie, no CSRF token, a wrong token, a foreign origin or host: refused before the handler.
      expect((await raw(port, { method: "POST", path: p, headers: json, body })).status).toBe(401);
      expect((await raw(port, { method: "POST", path: p, headers: { ...json, cookie }, body })).status).toBe(403);
      expect((await raw(port, { method: "POST", path: p, headers: { ...json, cookie, "x-ui-token": "wrong-secret-value-12345" }, body })).status).toBe(403);
      expect((await raw(port, { method: "POST", path: p, headers: { ...json, cookie, "x-ui-token": app.uiSecret, origin: "http://evil.example" }, body })).status).toBe(403);
      expect((await raw(port, { method: "POST", path: p, headers: { ...json, cookie, "x-ui-token": app.uiSecret, host: "evil.example" }, body })).status).toBe(403);
      // The MCP bearer token is not a UI credential.
      expect((await raw(port, { method: "POST", path: p, headers: { ...json, authorization: `Bearer ${app.mcpToken}` }, body })).status).toBe(401);
    }
    for (const p of [`/api/runs/${runId}/replay`, `/api/scenarios`, `/api/scenarios/${id}/revisions/1`]) {
      expect((await raw(port, { path: p })).status).toBe(401);
      expect((await raw(port, { path: p, headers: { cookie, host: "evil.example" } })).status).toBe(403);
      expect((await raw(port, { path: p, headers: { cookie } })).status).toBe(200);
    }
    const before = app.runs.store.listRuns().length;
    await raw(port, { method: "POST", path: `/api/scenarios/${id}/replays`, headers: { ...json, cookie, origin: "http://evil.example" }, body });
    expect(app.runs.store.listRuns()).toHaveLength(before);
  });
});
