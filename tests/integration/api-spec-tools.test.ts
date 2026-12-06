import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/api");

describe("api spec tools", () => {
  let app: App;
  let c: TestClient;
  let fx: FixtureServer;

  beforeAll(async () => {
    fx = await startFixtureServer();
    const config = testConfig();
    fs.cpSync(FIXTURES, path.join(config.baseDir, "specs"), { recursive: true });
    app = await startTestApp(config);
    c = await connectClient(app);
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("is listed only after the api toolset is enabled", async () => {
    const bare = await connectClient(app, { run: false, toolsets: false });
    try {
      const names = (await bare.client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("api_operations");
      await bare.client.callTool({ name: "tools_enable", arguments: { toolsets: ["api"] } });
      const after = (await bare.client.listTools()).tools.map((t) => t.name);
      expect(after).toEqual(expect.arrayContaining(["api_spec_discover", "api_spec_load", "api_specs", "api_operations", "api_operation", "api_schema"]));
    } finally {
      await bare.close();
    }
  });

  it("discovers the specs of a Swagger page and reads them in small parts", async () => {
    const r = await c.call("api_spec_discover", { run: c.run, url: `${fx.url}swagger/multi.html` });
    expect(r.status).toBe("OK");
    expect(r.source).toBe("swagger-ui");
    const port = new URL(fx.url).port;
    expect(r.specs[0]).toMatchObject({ id: `orders@127.0.0.1-${port}`, version: "1.0.0", revision: "1.0.0", operations: 1, baseUrl: fx.origin });
    expect(r.specs[1]).toMatchObject({ id: `users@127.0.0.1-${port}`, version: "3.1.0" });
    expect(r.specs[2]).toMatchObject({ name: "Other", error: { code: "POLICY" } });

    const list = await c.call("api_specs", { run: c.run });
    expect(list.specs.map((s: any) => s.runUses)).toEqual(["1.0.0", "3.1.0"]);

    const ops = await c.call("api_operations", { spec: `users@127.0.0.1-${port}` });
    expect(ops.rows).toEqual([{ id: "listUsers", method: "GET", path: "/users" }]);
    const op = await c.call("api_operation", { spec: `orders@127.0.0.1-${port}`, operation: "GET /orders" });
    expect(op.operation).toMatchObject({ id: "listOrders", method: "GET", path: "/orders" });
  });

  it("loads a file from the working folder and refuses one outside it", async () => {
    const r = await c.call("api_spec_load", { source: "specs/orders-3.0.yaml" });
    expect(r.status).toBe("OK");
    expect(r.spec).toMatchObject({ id: "orders-api", version: "1.4.2", operations: 3 });
    const s = await c.call("api_schema", { spec: "orders-api", name: "NewOrder" });
    expect(s.schema.required).toEqual(["item", "quantity"]);
    expect((await c.call("api_schema", { spec: "orders-api", name: "Nope" })).code).toBe("UNKNOWN_SCHEMA");
    expect((await c.call("api_operation", { spec: "orders-api", operation: "nope" })).code).toBe("UNKNOWN_OPERATION");
    const sug = await c.call("api_operation", { spec: "orders-api", operation: "createOrder", inputs: true });
    const qty = sug.inputs.fields.find((f: any) => f.field === "body/quantity");
    expect(qty).toMatchObject({ required: true });
    expect(qty.values).toEqual(expect.arrayContaining([{ kind: "boundary", value: 100, note: "maximum 100" }, { kind: "invalid", value: 101, note: "above maximum 100" }]));
    expect((await c.call("api_operation", { spec: "orders-api", operation: "createOrder" })).inputs).toBeUndefined();
    const one = await c.call("api_spec_diff", { spec: "orders-api" });
    expect(one).toMatchObject({ status: "OK", note: "only one revision is stored; nothing to compare" });
    expect((await c.call("api_spec_load", { source: "specs/orders-3.0-v1.5.0.yaml" })).spec).toMatchObject({ id: "orders-api", version: "1.5.0" });
    const d = await c.call("api_spec_diff", { spec: "orders-api" });
    expect(d).toMatchObject({ status: "OK", from: "1.4.2", to: "1.5.0", versions: { from: "1.4.2", to: "1.5.0" }, removed: [] });
    expect(d.added).toEqual([{ id: "deleteOrder", method: "DELETE", path: "/orders/{orderId}" }]);
    const create = d.changed.find((x: any) => x.id === "createOrder");
    expect(create).toMatchObject({ breaking: true });
    expect(create.changes).toContain("request body/properties/customer: added (required)");
    expect(d.changed.find((x: any) => x.id === "getOrder")).toMatchObject({ previous: { id: "getOrder", path: "/orders/{id}" } });
    expect((await c.call("api_spec_diff", { spec: "orders-api", from: "0.0.1" })).code).toBe("UNKNOWN_REVISION");
    const out = await c.call("api_spec_load", { source: "../../etc/passwd" });
    expect(out.status).toBe("BLOCKED");
  });

  it("refuses a URL outside the allowed domains and a page without a link", async () => {
    const r = await c.call("api_spec_discover", { url: "https://evil.example/swagger/" });
    expect(r).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
    expect((await c.call("api_operations", { spec: "nothing@here" })).code).toBe("UNKNOWN_SPEC");
  });

  it("goes through the run gate when a run is given", async () => {
    const r = await c.call("api_spec_discover", { run: "r_doesnotexist1", url: `${fx.url}swagger/orders.json` });
    expect(r).toMatchObject({ status: "BLOCKED", reason: "RUN_NOT_ACTIVE" });
  });
});
