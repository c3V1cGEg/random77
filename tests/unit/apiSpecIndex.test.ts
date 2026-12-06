import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { SpecIndex, templateRegex } from "../../src/server/api/spec/index.js";
import { loadSpec } from "../../src/server/api/spec/loader.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/api");
const load = async (f: string) =>
  (
    await loadSpec(fs.readFileSync(path.join(dir, f), "utf8"), {
      sourceUrl: pathToFileURL(path.join(dir, f)).toString(),
      allowedDomains: [],
      fetchText: async (u) => fs.readFileSync(fileURLToPath(u), "utf8"),
    })
  ).document;

describe("spec index", () => {
  it("lists operations with filters and pages", async () => {
    const idx = new SpecIndex(await load("orders-3.0.yaml"));
    expect(idx.operations.map((o) => o.id)).toEqual(["listOrders", "createOrder", "getOrder"]);
    expect(idx.tags()).toEqual(["orders"]);
    expect(idx.list({ tag: "orders" }).total).toBe(2);
    expect(idx.list({ method: "post" }).rows.map((r) => r.id)).toEqual(["createOrder"]);
    expect(idx.list({ query: "{id}" }).rows.map((r) => r.id)).toEqual(["getOrder"]);
    const page = idx.list({ limit: 2 });
    expect(page).toMatchObject({ total: 3, offset: 0, next: 2 });
    expect(idx.list({ offset: 2, limit: 2 }).next).toBeUndefined();
  });

  it("finds operations by id, by METHOD path and by a concrete path", async () => {
    const idx = new SpecIndex(await load("orders-3.0.yaml"));
    expect(idx.get("GET /orders/{id}")!.id).toBe("getOrder");
    expect(idx.match("GET", "/orders/42?x=1")!.id).toBe("getOrder");
    expect(idx.match("GET", "/orders")!.id).toBe("listOrders");
    expect(idx.match("DELETE", "/orders/1")).toBeUndefined();
    expect(templateRegex("/a/{b}.json").test("/a/x.json")).toBe(true);
  });

  it("uses METHOD path when there is no operationId, and reads security", async () => {
    const idx = new SpecIndex({
      openapi: "3.0.3",
      security: [{ key: [] }],
      paths: { "/x": { get: { responses: {} }, post: { security: [{}, { key: [] }], responses: {} } }, "/open": { get: { security: [], responses: {} } } },
    });
    expect(idx.get("GET /x")).toMatchObject({ id: "GET /x", security: ["key"], authenticated: true });
    expect(idx.get("POST /x")!.authenticated).toBe(false);
    expect(idx.get("GET /open")!.authenticated).toBe(false);
  });

  it("shows one operation with references expanded and cycles marked", async () => {
    const idx = new SpecIndex(await load("orders-3.0.yaml"));
    const op = idx.operation("createOrder") as any;
    expect(op.method).toBe("POST");
    expect(op.requestBody.content["application/json"].schema.properties.quantity).toEqual({ type: "integer", minimum: 1, maximum: 100 });
    const order = op.responses["201"].content["application/json"].schema;
    expect(order.allOf[1].properties.parent).toEqual({ ref: "Order", cyclic: true });
    expect(op.responses["400"].description).toBe("A problem");
    const list = idx.operation("listOrders") as any;
    expect(list.parameters[0]).toMatchObject({ name: "limit", in: "query", schema: { type: "integer" } });
  });

  it("stops expansion at the depth and drops long descriptions and x- fields", () => {
    const idx = new SpecIndex({
      openapi: "3.0.3",
      paths: { "/a": { get: { operationId: "a", description: "d".repeat(400), "x-internal": 1, responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/A" } } } } } } } },
      components: { schemas: { A: { type: "object", "x-vendor": true, properties: { b: { $ref: "#/components/schemas/B" } } }, B: { type: "object", properties: { c: { $ref: "#/components/schemas/C" } } }, C: { type: "string" } } },
    });
    const op = idx.operation("a", { depth: 1 }) as any;
    expect(op.description).toBeUndefined();
    expect(op["x-internal"]).toBeUndefined();
    const s = op.responses["200"].content["application/json"].schema;
    expect(s["x-vendor"]).toBeUndefined();
    expect(s.properties.b).toEqual({ ref: "B" });
    const full = idx.operation("a", { full: true }) as any;
    expect(full.description).toHaveLength(400);
    expect(full["x-internal"]).toBe(1);
    expect(idx.schema("B")).toEqual({ type: "object", properties: { c: { type: "string" } } });
    expect(idx.schema("Nope")).toBeUndefined();
    expect(idx.schemaNames()).toEqual(["A", "B", "C"]);
  });

  it("lowers the depth to fit the size limit", () => {
    const props = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, { type: "string", enum: ["aaaaaaaaaa", "bbbbbbbbbb"] }]));
    const idx = new SpecIndex({
      openapi: "3.0.3",
      paths: { "/a": { get: { operationId: "a", responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Big" } } } } } } } },
      components: { schemas: { Big: { type: "object", properties: props } } },
    });
    const op = idx.operation("a", { maxChars: 1000 }) as any;
    expect(op.responses["200"].content["application/json"].schema).toEqual({ ref: "Big" });
    expect(op.note).toContain("depth 0");
    expect(idx.operation("a", { maxChars: 50 })).toMatchObject({ truncated: true });
  });
});
