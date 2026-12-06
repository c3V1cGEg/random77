import { describe, expect, it } from "vitest";
import { diffFor, diffSpecs } from "../../src/server/api/spec/diff.js";
import type { JsonObject } from "../../src/server/api/spec/loader.js";

const base = (): JsonObject => ({
  openapi: "3.0.3",
  info: { title: "Orders", version: "1.0.0" },
  security: [{ bearer: [] }],
  paths: {
    "/orders": {
      get: {
        operationId: "listOrders",
        parameters: [{ $ref: "#/components/parameters/Limit" }],
        responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Order" } } } } } },
      },
      post: {
        operationId: "createOrder",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/NewOrder" } } } },
        responses: { "201": { description: "created", content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } }, "400": { description: "bad" } },
      },
    },
    "/orders/{id}": {
      get: { operationId: "getOrder", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "one" } } },
      delete: { operationId: "deleteOrder", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "204": { description: "gone" } } },
    },
  },
  components: {
    parameters: { Limit: { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } } },
    schemas: {
      NewOrder: { type: "object", required: ["item"], properties: { item: { type: "string" }, quantity: { type: "integer", maximum: 100 } } },
      Order: { allOf: [{ $ref: "#/components/schemas/NewOrder" }, { type: "object", properties: { status: { type: "string", enum: ["new", "done"] }, parent: { $ref: "#/components/schemas/Order" } } }] },
    },
  },
});

/** Plan 004 §9 (regression), §12: the spec diff between two revisions. */
describe("spec diff", () => {
  it("is empty for the same document and ignores descriptions, examples and x- fields", () => {
    const b = base();
    (b.paths as any)["/orders"].get.description = "changed text";
    (b.paths as any)["/orders"].get["x-internal"] = true;
    (b.components as any).schemas.NewOrder.properties.item.example = "pen";
    expect(diffSpecs(base(), b)).toEqual({ added: [], removed: [], changed: [], versions: { from: "1.0.0", to: "1.0.0" } });
  });

  it("names added, removed and changed operations with pointer lines and marks breaking changes", () => {
    const b = base();
    (b.info as any).version = "2.0.0";
    const paths = b.paths as any;
    delete paths["/orders/{id}"].delete;
    paths["/orders/{id}"].patch = { operationId: "patchOrder", responses: { "200": { description: "ok" } } };
    (b.components as any).parameters.Limit.schema.maximum = 50;
    paths["/orders"].get.parameters.push({ name: "status", in: "query", schema: { type: "string" } });
    const s = (b.components as any).schemas;
    s.NewOrder.required = ["item", "customer"];
    s.NewOrder.properties.customer = { type: "string" };
    s.NewOrder.properties.quantity.maximum = 200;
    s.Order.allOf[1].properties.status.enum = ["new", "done", "cancelled"];
    paths["/orders"].post.responses["409"] = { description: "conflict" };
    delete paths["/orders"].post.responses["400"];
    const d = diffSpecs(base(), b);
    expect(d.versions).toEqual({ from: "1.0.0", to: "2.0.0" });
    expect(d.added).toEqual([{ id: "patchOrder", method: "PATCH", path: "/orders/{id}" }]);
    expect(d.removed).toEqual([{ id: "deleteOrder", method: "DELETE", path: "/orders/{id}" }]);
    const list = d.changed.find((c) => c.id === "listOrders")!;
    expect(list.changes).toEqual(expect.arrayContaining(["parameter query:limit/maximum: 100 → 50", "parameter query:status: added", "response 200/items/allOf/0/properties/customer: added (required)", "response 200/items/allOf/1/properties/status/enum: added \"cancelled\""]));
    expect(list.breaking).toBe(true);
    const create = d.changed.find((c) => c.id === "createOrder")!;
    expect(create.changes).toEqual(
      expect.arrayContaining(["request body/properties/customer: added (required)", "request body/properties/quantity/maximum: 100 → 200", "response 400: removed", "response 409: added"]),
    );
    expect(create.breaking).toBe(true);
    expect(d.changed.map((c) => c.id).sort()).toEqual(["createOrder", "listOrders"]);
  });

  it("a wider input limit or a new optional parameter alone is not breaking; a wider response range is", () => {
    const b = base();
    (b.components as any).parameters.Limit.schema.maximum = 500;
    (b.paths as any)["/orders"].get.parameters.push({ name: "status", in: "query", schema: { type: "string" } });
    const list = diffSpecs(base(), b).changed.find((c) => c.id === "listOrders")!;
    expect(list.changes).toEqual(["parameter query:limit/maximum: 100 → 500", "parameter query:status: added"]);
    expect(list.breaking).toBeUndefined();
    const c = base();
    (c.components as any).schemas.NewOrder.properties.quantity.maximum = 500;
    const create = diffSpecs(base(), c).changed.find((x) => x.id === "createOrder")!;
    expect(create.changes).toEqual(["request body/properties/quantity/maximum: 100 → 500", "response 201/allOf/0/properties/quantity/maximum: 100 → 500"]);
    expect(create.breaking).toBe(true);
  });

  it("a renamed path parameter or operationId keeps the match; diffFor finds it by the old name", () => {
    const b = base();
    const paths = b.paths as any;
    const item = paths["/orders/{id}"];
    delete paths["/orders/{id}"];
    item.get.parameters[0].name = "orderId";
    item.delete.parameters[0].name = "orderId";
    item.get.operationId = "readOrder";
    item.get.security = [];
    paths["/orders/{orderId}"] = item;
    const d = diffSpecs(base(), b);
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.changed).toEqual([
      { id: "readOrder", method: "GET", path: "/orders/{orderId}", previous: { id: "getOrder", path: "/orders/{id}" }, changes: ['operationId: "getOrder" → "readOrder"', 'security: [{"bearer":[]}] → []'], breaking: true },
      { id: "deleteOrder", method: "DELETE", path: "/orders/{orderId}", previous: { id: "deleteOrder", path: "/orders/{id}" }, changes: [] },
    ].filter((c) => c.changes.length));
    expect(diffFor(d, ["getOrder", "createOrder"]).changed.map((c) => c.id)).toEqual(["readOrder"]);
    expect(diffFor(d, ["GET /orders/{id}"]).changed.map((c) => c.id)).toEqual(["readOrder"]);
  });

  it("limits the lines per operation", () => {
    const b = base();
    const props = (b.components as any).schemas.NewOrder.properties;
    for (let i = 0; i < 15; i++) props[`f${i}`] = { type: "string" };
    const create = diffSpecs(base(), b).changed.find((c) => c.id === "createOrder")!;
    expect(create.changes).toHaveLength(10);
    expect(create.more).toBe(20);
  });
});
