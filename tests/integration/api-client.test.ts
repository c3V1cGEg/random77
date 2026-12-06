import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient, buildUrl, isTokenUrlAllowed } from "../../src/server/api/client.js";
import type { ConfigInput } from "../../src/server/config/index.js";
import { startApiFixture, type ApiFixture } from "../helpers/apiFixture.js";
import { testConfig } from "../helpers/config.js";

describe("API HTTP client", () => {
  let fx: ApiFixture;
  const clients: ApiClient[] = [];
  const client = (o: ConfigInput = {}) => {
    const cfg = testConfig(o);
    const c = new ApiClient(() => cfg);
    clients.push(c);
    return c;
  };
  beforeAll(async () => {
    fx = await startApiFixture();
  });
  afterAll(async () => {
    for (const c of clients) await c.dispose();
    await fx.close();
  });

  it("builds URLs from a base, a path template, path values and a query", () => {
    expect(buildUrl("https://a.example/api/", "/orders/{id}/items", { id: "A B/1" }, { tag: ["x", "y"], n: 2, skip: undefined })).toBe("https://a.example/api/orders/A%20B%2F1/items?tag=x&tag=y&n=2");
    expect(() => buildUrl("https://a.example", "/orders/{id}")).toThrow(/missing path parameter/);
  });

  it("sends JSON, form and text bodies; an HTTP error status is a response, not an error", async () => {
    const c = client();
    const r = await c.send({ method: "POST", url: `${fx.origin}/echo?q=1`, body: { json: { a: 1 } }, headers: { "x-test": "yes" } });
    expect(r.status).toBe(200);
    const echo = JSON.parse(r.body.toString());
    expect(echo).toMatchObject({ method: "POST", query: { q: "1" }, body: '{"a":1}' });
    expect(echo.headers["content-type"]).toBe("application/json");
    expect(echo.headers["x-test"]).toBe("yes");
    const f = JSON.parse((await c.send({ method: "PUT", url: `${fx.origin}/echo`, body: { form: { a: "b c" } } })).body.toString());
    expect(f.body).toBe("a=b+c");
    const t = JSON.parse((await c.send({ method: "PATCH", url: `${fx.origin}/echo`, body: { text: "<x/>", contentType: "application/xml" } })).body.toString());
    expect(t.headers["content-type"]).toBe("application/xml");
    expect((await c.send({ method: "GET", url: `${fx.origin}/status/500` })).status).toBe(500);
  });

  it("follows redirects by hand, checks each hop and stops at the limit", async () => {
    const c = client({ api: { maxRedirects: 2 } });
    const r = await c.send({ method: "GET", url: `${fx.origin}/redirect?to=${encodeURIComponent("/echo?x=1")}` });
    expect(r.status).toBe(200);
    expect(r.redirects).toHaveLength(1);
    // 303 after a POST goes on as GET without a body.
    const p = await c.send({ method: "POST", url: `${fx.origin}/redirect?code=303&to=/echo`, body: { json: { a: 1 } } });
    expect(JSON.parse(p.body.toString())).toMatchObject({ method: "GET", body: "" });
    await expect(c.send({ method: "GET", url: `${fx.origin}/redirect?to=${encodeURIComponent("https://evil.example/x")}` })).rejects.toMatchObject({ code: "POLICY", sent: true });
    const loop = `/redirect?to=${encodeURIComponent(`/redirect?to=${encodeURIComponent("/redirect?to=/echo")}`)}`;
    await expect(c.send({ method: "GET", url: fx.origin + loop })).rejects.toMatchObject({ code: "TOO_MANY_REDIRECTS" });
    // Credentials do not follow a redirect to another origin.
    const other = `http://localhost:${fx.port}/echo`;
    const o = await c.send({ method: "GET", url: `${fx.origin}/redirect?to=${encodeURIComponent(other)}`, headers: { authorization: "Bearer abc", "x-keep": "1" } });
    const h = JSON.parse(o.body.toString()).headers;
    expect(h.authorization).toBeUndefined();
    expect(h["x-keep"]).toBe("1");
  });

  it("refuses a host outside the allowed domains; a token-only host takes token requests only", async () => {
    const tokenPrefix = `http://localhost:${fx.port}/echo`;
    const c = client({ policy: { allowedDomains: ["127.0.0.1"] }, api: { tokenUrls: [tokenPrefix] } });
    const n = fx.seen.length;
    await expect(c.send({ method: "GET", url: `${tokenPrefix}` })).rejects.toMatchObject({ code: "POLICY", sent: false, message: expect.stringContaining("token requests only") });
    expect(fx.seen.length).toBe(n);
    expect((await c.send({ method: "POST", url: tokenPrefix, purpose: "token", body: { form: { grant_type: "client_credentials" } } })).status).toBe(200);
    await expect(c.send({ method: "POST", url: `http://localhost:${fx.port}/orders`, purpose: "token" })).rejects.toMatchObject({ code: "POLICY" });
    expect(isTokenUrlAllowed("https://idp.example/oauth2/token", [], ["https://idp.example/oauth2"])).toBe(true);
    expect(isTokenUrlAllowed("https://idp.example/oauth2x/token", [], ["https://idp.example/oauth2"])).toBe(false);
    expect(isTokenUrlAllowed("https://idp.example.evil.test/oauth2/token", [], ["https://idp.example/oauth2"])).toBe(false);
  });

  it("applies the production and destructive rules", async () => {
    const prod = client({ policy: { productionDomains: ["127.0.0.1"] } });
    expect((await prod.send({ method: "GET", url: `${fx.origin}/orders` })).status).toBe(200);
    await expect(prod.send({ method: "POST", url: `${fx.origin}/orders`, body: { json: {} } })).rejects.toMatchObject({ code: "PRODUCTION" });
    const allowed = client({ policy: { productionDomains: ["127.0.0.1"], allowProductionMutations: true } });
    expect((await allowed.send({ method: "POST", url: `${fx.origin}/orders`, body: { json: {} } })).status).toBe(201);
    await expect(allowed.send({ method: "DELETE", url: `${fx.origin}/orders/ORD-1001` })).rejects.toMatchObject({ code: "DESTRUCTIVE" });
    await expect(allowed.send({ method: "POST", url: `${fx.origin}/orders`, operationName: "purgeOrders" })).rejects.toMatchObject({ code: "DESTRUCTIVE" });
  });

  it("limits time, response size and the request rate; network errors have codes", async () => {
    const c = client({ api: { maxResponseBytes: 2048, maxRequestsPerMinute: 3 } });
    await expect(c.send({ method: "GET", url: `${fx.origin}/slow?ms=1500`, timeoutMs: 200 })).rejects.toMatchObject({ code: "TIMEOUT", sent: true });
    const big = await c.send({ method: "GET", url: `${fx.origin}/big?bytes=5000` });
    expect(big).toMatchObject({ truncated: true, bytes: 5000 });
    expect(big.body.length).toBe(0);
    const chunked = await c.send({ method: "GET", url: `${fx.origin}/big?bytes=5000&length=0` });
    expect(chunked.truncated).toBe(true);
    expect(chunked.body.length).toBe(2048);
    for (let i = 0; i < 3; i++) await c.send({ method: "GET", url: `${fx.origin}/echo`, runId: "r_rate000001" });
    await expect(c.send({ method: "GET", url: `${fx.origin}/echo`, runId: "r_rate000001" })).rejects.toMatchObject({ code: "RATE_LIMIT" });
    expect((await c.send({ method: "GET", url: `${fx.origin}/echo`, runId: "r_rate000002" })).status).toBe(200);

    const closed = await startApiFixture();
    await closed.close();
    await expect(c.send({ method: "GET", url: `${closed.origin}/echo` })).rejects.toMatchObject({ code: "REFUSED", sent: false });
    const dns = client({ policy: { allowedDomains: ["no-such-host.invalid"] } });
    await expect(dns.send({ method: "GET", url: "http://no-such-host.invalid/x" })).rejects.toMatchObject({ code: "DNS" });
  });

  it("treats TLS errors as failures, with insecureHosts and caFile for test environments", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-tls-"));
    const key = path.join(dir, "key.pem");
    const cert = path.join(dir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
    const tlsFx = await startApiFixture({ tls: { key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(cert, "utf8") } });
    try {
      await expect(client().send({ method: "GET", url: `${tlsFx.origin}/echo` })).rejects.toMatchObject({ code: "TLS" });
      expect((await client({ api: { tls: { insecureHosts: ["127.0.0.1"] } } }).send({ method: "GET", url: `${tlsFx.origin}/echo` })).status).toBe(200);
      expect((await client({ api: { tls: { caFile: cert } } }).send({ method: "GET", url: `${tlsFx.origin}/echo` })).status).toBe(200);
    } finally {
      await tlsFx.close();
    }
  });
});
