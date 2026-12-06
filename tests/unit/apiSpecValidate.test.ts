import { describe, expect, it } from "vitest";
import { SpecValidator, pickMedia, responseKey } from "../../src/server/api/spec/validate.js";
import type { JsonObject } from "../../src/server/api/spec/loader.js";

const doc30: JsonObject = {
  openapi: "3.0.3",
  info: { title: "t", version: "1" },
  paths: {
    "/orders/{id}": {
      post: {
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } },
        responses: {
          "201": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } },
          "4XX": { description: "bad", content: { "application/problem+json": { schema: { type: "object", required: ["title"] } } } },
          "204": { description: "none" },
        },
      },
    },
  },
  components: {
    schemas: {
      Order: {
        type: "object",
        required: ["id", "quantity", "secret"],
        properties: {
          id: { type: "string", readOnly: true },
          quantity: { type: "integer", format: "int32", minimum: 1, exclusiveMaximum: true, maximum: 100 },
          note: { type: "string", nullable: true },
          secret: { type: "string", writeOnly: true, format: "password" },
          created: { type: "string", format: "date-time" },
          next: { $ref: "#/components/schemas/Order" },
        },
      },
    },
  },
};

describe("spec validation", () => {
  const v = new SpecValidator(doc30);

  it("checks a request body: readOnly fields are not required, nullable and exclusive bounds are converted", () => {
    expect(v.checkRequest("/orders/{id}", "POST", "application/json", { quantity: 2, secret: "x", note: null })).toBe("valid");
    const bad = v.checkRequest("/orders/{id}", "post", "application/json", { quantity: 100, secret: "x", created: "yesterday" });
    expect(Array.isArray(bad) && bad.map((x) => x.path).sort()).toEqual(["/created", "/quantity"]);
    expect(v.checkRequest("/orders/{id}", "post", "application/json", { secret: "x", next: { quantity: 0, secret: "y" } })).toEqual([
      { path: "", message: "must have required property 'quantity'" },
      { path: "/next/quantity", message: "must be >= 1" },
    ]);
  });

  it("checks a response by status: writeOnly fields are not required; undocumented statuses and content types are reported", () => {
    expect(v.checkResponse("/orders/{id}", "post", 201, "application/json; charset=utf-8", { id: "A", quantity: 3 }, false)).toBe("valid");
    expect(v.checkResponse("/orders/{id}", "post", 201, "application/json", { quantity: 3 }, false)).toEqual([{ path: "", message: "must have required property 'id'" }]);
    expect(v.checkResponse("/orders/{id}", "post", 422, "application/problem+json", {}, false)).toEqual([{ path: "", message: "must have required property 'title'" }]);
    expect(v.checkResponse("/orders/{id}", "post", 500, "application/json", {}, false)).toBe("undocumented-status");
    expect(v.checkResponse("/orders/{id}", "post", 204, undefined, undefined, true)).toBe("valid");
    expect(v.checkResponse("/orders/{id}", "post", 201, "text/html", undefined, false)).toMatchObject([{ message: expect.stringContaining("not documented") }]);
    expect(v.checkResponse("/nope", "get", 200, "application/json", {}, false)).toBe("no-schema");
  });

  it("validates OpenAPI 3.1 schemas with type arrays", () => {
    const d: JsonObject = { openapi: "3.1.0", info: { title: "t", version: "1" }, paths: { "/u": { get: { responses: { "200": { description: "", content: { "application/json": { schema: { type: "array", items: { type: ["string", "null"] }, maxItems: 2 } } } } } } } } };
    const w = new SpecValidator(d);
    expect(w.checkResponse("/u", "get", 200, "application/json", ["a", null], false)).toBe("valid");
    expect(w.checkResponse("/u", "get", 200, "application/json", [1, "a", "b"], false)).toHaveLength(2);
  });

  it("picks media types and response keys", () => {
    expect(pickMedia({ "application/json": {}, "text/plain": {} }, "text/plain; charset=utf-8")).toBe("text/plain");
    expect(pickMedia({ "application/vnd.x+json": {} }, "application/json")).toBe("application/vnd.x+json");
    expect(pickMedia({ "*/*": {} }, "image/png")).toBe("*/*");
    expect(responseKey({ "200": {}, "2XX": {}, default: {} }, 201)).toBe("2XX");
    expect(responseKey({ default: {} }, 500)).toBe("default");
  });
});
