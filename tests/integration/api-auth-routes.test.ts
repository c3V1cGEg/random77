import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { clearSecretValues } from "../../src/server/security/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { FIXTURE_CLIENT, startApiFixture, type ApiFixture } from "../helpers/apiFixture.js";
import { testConfig } from "../helpers/config.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/api");
const WRONG = "wr-PASTED-WRONG-TOKEN-77";

/** Plan 004 §6.3, §8.3: the Authenticate panel routes. A pasted value is sent once and never returned. */
describe("UI API: auth definitions, paste, test and forget", () => {
  let app: App;
  let c: TestClient;
  let fx: ApiFixture;
  let port: number;
  const logs: string[] = [];
  const answers: string[] = [];

  function call(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any; text: string }> {
    const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method, path: `/api${p}`, headers: { host: `127.0.0.1:${port}`, ...(data !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) } : {}), ...headers } },
        (res) => {
          let text = "";
          res.on("data", (d) => (text += d));
          res.on("end", () => {
            answers.push(text);
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = undefined;
            }
            resolve({ status: res.statusCode ?? 0, body: parsed, text });
          });
        },
      );
      req.on("error", reject);
      if (data !== undefined) req.write(data);
      req.end();
    });
  }
  const ref = () => ({ origin: fx.origin, name: "approver" });

  beforeAll(async () => {
    fx = await startApiFixture();
    const config = testConfig({ secretEnv: ["BT_AR_KEY"], policy: { allowedDomains: ["127.0.0.1"] }, api: { tokenUrls: [] } });
    const specs = path.join(config.baseDir, "specs");
    fs.mkdirSync(specs, { recursive: true });
    const yaml = fs.readFileSync(path.join(FIXTURES, "fixture-api.yaml"), "utf8").replace(/^(openapi:.*)$/m, `$1\nservers:\n  - url: ${fx.origin}`);
    fs.writeFileSync(path.join(specs, "fixture-api.yaml"), yaml);
    app = await startTestApp(config, { log: (m: string) => logs.push(m) });
    port = new URL(app.url).port as unknown as number;
    c = await connectClient(app, { run: false });
    const run = (await c.call("test_run_start", { name: "Auth routes", suite: "API", mode: "autonomous" })).run;
    expect((await c.call("api_spec_load", { run, source: "specs/fixture-api.yaml" })).status).toBe("OK");
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
    clearSecretValues();
  });

  it("saves a definition without values and refuses a credential in it", async () => {
    const r = await call("POST", "/auths", { ...ref(), role: "approver", way: "paste", schemes: ["bearerAuth"] });
    expect(r.status).toBe(200);
    expect(r.body.auth).toMatchObject({ name: "approver", origin: fx.origin, way: "paste", state: "missing" });
    const bad = await call("POST", "/auths", { origin: fx.origin, name: "x", way: "paste", oauth: { client_secret: "cs-IN-DEFINITION-123" } });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("CREDENTIAL_IN_DEFINITION");
    expect(bad.text).not.toContain("cs-IN-DEFINITION-123");
    const list = await call("GET", `/auths?origin=${encodeURIComponent(fx.origin)}`);
    expect(list.body.auths.map((a: { name: string }) => a.name)).toEqual(["approver"]);
  });

  it("a pasted value goes to the vault; the answer has the state only", async () => {
    const r = await call("POST", "/auths/paste", { ...ref(), value: `Bearer ${FIXTURE_CLIENT.bearer}` });
    expect(r.status).toBe(200);
    expect(r.body.auth).toMatchObject({ name: "approver", state: "valid" });
    expect(app.vault.credential(fx.origin, "approver")?.value).toBe(FIXTURE_CLIENT.bearer);
    const list = await call("GET", "/auths");
    expect(list.body.auths[0].state).toBe("valid");
  });

  it("test sends the check request with the credential and shows status and subject", async () => {
    const before = fx.seen.length;
    const r = await call("POST", "/auths/test", ref());
    expect(r.status).toBe(200);
    expect(r.body.check).toMatchObject({ status: 200, operation: "getMe", subject: "bearer-user" });
    expect(fx.seen.slice(before).map((s) => s.path)).toEqual(["/me"]);
    expect(fx.seen.at(-1)!.headers.authorization).toBe(`Bearer ${FIXTURE_CLIENT.bearer}`);
    // The fixture echoes the token in its body; only the subject is kept.
    expect(r.body.auth.check).toMatchObject({ status: 200, subject: "bearer-user" });
  });

  it("a check answered 401 makes the auth failed", async () => {
    await call("POST", "/auths/paste", { ...ref(), value: WRONG });
    const r = await call("POST", "/auths/test", ref());
    expect(r.body.check.status).toBe(401);
    expect(r.body.auth).toMatchObject({ state: "failed", error: "check answered 401" });
    expect(app.vault.credential(fx.origin, "approver")).toBeUndefined();
    const again = await call("POST", "/auths/test", ref());
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("AUTH_REQUIRED");
  });

  it("uses the check operation the human chose; an API without a check operation gives NO_CHECK_OPERATION", async () => {
    await call("POST", "/auths", { origin: fx.origin, name: "chosen", way: "paste", check: { specId: "fixture-api", operationId: "listOrders" } });
    await call("POST", "/auths/paste", { origin: fx.origin, name: "chosen", value: FIXTURE_CLIENT.bearer });
    const before = fx.seen.length;
    const r = await call("POST", "/auths/test", { origin: fx.origin, name: "chosen" });
    expect(r.body.check).toMatchObject({ status: 200, operation: "listOrders" });
    expect(fx.seen.slice(before).map((x) => x.path)).toEqual(["/orders"]);
    await call("POST", "/auths", { origin: fx.origin, name: "post-only", way: "paste", check: { specId: "fixture-api", operationId: "createOrder" } });
    await call("POST", "/auths/paste", { origin: fx.origin, name: "post-only", value: FIXTURE_CLIENT.bearer });
    expect((await call("POST", "/auths/test", { origin: fx.origin, name: "post-only" })).body.code).toBe("NO_CHECK_OPERATION");
    await call("POST", "/auths", { origin: "http://127.0.0.1:9", name: "nospec", way: "paste" });
    await call("POST", "/auths/paste", { origin: "http://127.0.0.1:9", name: "nospec", value: FIXTURE_CLIENT.bearer });
    const none = await call("POST", "/auths/test", { origin: "http://127.0.0.1:9", name: "nospec" });
    expect(none.status).toBe(409);
    expect(none.body).toMatchObject({ code: "NO_CHECK_OPERATION" });
    expect(fx.seen.length).toBe(before + 1);
    for (const name of ["chosen", "post-only"]) await call("DELETE", "/auths", { origin: fx.origin, name });
  });

  it("forget deletes the value and keeps the definition", async () => {
    await call("POST", "/auths/paste", { ...ref(), value: FIXTURE_CLIENT.bearer });
    const r = await call("POST", "/auths/forget", ref());
    expect(r.status).toBe(200);
    expect(r.body.auth).toMatchObject({ name: "approver", state: "missing" });
    expect(r.body.auth.check).toBeUndefined();
    expect(app.auths.store.get(fx.origin, "approver")).toBeDefined();
    expect(app.vault.credential(fx.origin, "approver")).toBeUndefined();
  });

  it("refuses bad pastes without quoting the value", async () => {
    expect((await call("POST", "/auths/paste", { origin: fx.origin, name: "nobody", value: "np-UNKNOWN-AUTH-VALUE-1" })).status).toBe(404);
    const short = await call("POST", "/auths/paste", { ...ref(), value: "short" });
    expect(short.status).toBe(400);
    expect(short.body.code).toBe("BAD_VALUE");
    expect(short.text).not.toContain("short\"");
    const ctl = await call("POST", "/auths/paste", { ...ref(), value: "ct-VALUE-WITH\nNEWLINE-9" });
    expect(ctl.body.code).toBe("BAD_VALUE");
    app.auths.store.put({ origin: fx.origin, name: "envkey", way: "env", env: { kind: "apiKey", var: "BT_AR_KEY" } });
    const env = await call("POST", "/auths/paste", { origin: fx.origin, name: "envkey", value: "ev-PASTE-TO-ENV-AUTH-1" });
    expect(env.status).toBe(409);
    expect(env.body.code).toBe("PASTE_NOT_ALLOWED");
    const extra = await call("POST", "/auths/paste", { ...ref(), value: "xf-EXTRA-FIELD-VALUE-1", note: "x" });
    expect(extra.status).toBe(400);
    const broken = await call("POST", "/auths/paste", `{"origin":"${fx.origin}","name":"approver","value":"bj-BROKEN-JSON-VALUE-1"`);
    expect(broken.status).toBe(400);
    expect(broken.body).toEqual({ error: "invalid JSON body" });
  });

  it("checks the Origin and accepts JSON only", async () => {
    const foreign = await call("POST", "/auths/paste", { ...ref(), value: "fo-FOREIGN-ORIGIN-VALUE-1" }, { origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    const form = await call("POST", "/auths/paste", "value=fm-FORM-VALUE-1", { "content-type": "application/x-www-form-urlencoded" });
    expect(form.status).toBe(415);
    for (const p of ["/auths", "/auths/test", "/auths/forget"]) expect((await call("POST", p, "{}", { origin: "https://evil.example" })).status).toBe(403);
    expect(app.vault.credential(fx.origin, "approver")).toBeUndefined();
  });

  it("deletes a definition with its value", async () => {
    await call("POST", "/auths/paste", { ...ref(), value: FIXTURE_CLIENT.bearer });
    const r = await call("DELETE", "/auths", ref());
    expect(r.status).toBe(200);
    expect(app.auths.store.get(fx.origin, "approver")).toBeUndefined();
    expect(app.vault.credential(fx.origin, "approver")).toBeUndefined();
  });

  it("no answer, log line or stored file holds a pasted value", () => {
    const values = [FIXTURE_CLIENT.bearer, WRONG, "np-UNKNOWN-AUTH-VALUE-1", "ct-VALUE-WITH", "ev-PASTE-TO-ENV-AUTH-1", "xf-EXTRA-FIELD-VALUE-1", "bj-BROKEN-JSON-VALUE-1", "fo-FOREIGN-ORIGIN-VALUE-1", "fm-FORM-VALUE-1", "cs-IN-DEFINITION-123"];
    const all = [...answers, ...logs].join("\n");
    const dataDir = app.config.dataDir;
    const files = (fs.readdirSync(dataDir, { recursive: true }) as string[]).map((f) => path.join(dataDir, f)).filter((f) => fs.statSync(f).isFile());
    const stored = files.map((f) => fs.readFileSync(f, "utf8")).join("\n");
    for (const v of values) {
      expect(all).not.toContain(v);
      expect(stored).not.toContain(v);
    }
    expect(logs.some((l) => l.includes("value pasted"))).toBe(true);
  });
});
