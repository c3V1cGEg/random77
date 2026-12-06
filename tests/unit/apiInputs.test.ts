import { describe, expect, it } from "vitest";
import { SpecIndex } from "../../src/server/api/spec/index.js";
import { sample, suggestForSchema, suggestInputs, type Suggestion } from "../../src/server/api/spec/inputs.js";
import type { JsonObject } from "../../src/server/api/spec/loader.js";

const by = (xs: Suggestion[], kind: Suggestion["kind"]) => xs.filter((x) => x.kind === kind);
const values = (xs: Suggestion[]) => xs.map((x) => x.value);

/** Plan 004 D-A7: the server suggests values from a schema; it sends nothing. */
describe("suggested inputs", () => {
  it("strings: length boundaries, long strings by length, wrong type and null", () => {
    const s = suggestForSchema({ type: "string", minLength: 2, maxLength: 5 });
    expect(by(s, "boundary").map((x) => x.value)).toEqual(expect.arrayContaining(["aa", "aaaaa"]));
    expect(values(by(s, "invalid"))).toEqual(expect.arrayContaining(["a", "aaaaaa", 12345, null]));
    const long = suggestForSchema({ type: "string", maxLength: 200 });
    expect(long).toContainEqual({ kind: "invalid", length: 201, note: "above maxLength 200" });
    expect(long.every((x) => typeof x.value !== "string" || x.value.length <= 64)).toBe(true);
    const free = suggestForSchema({ type: "string" });
    expect(free).toContainEqual(expect.objectContaining({ kind: "boundary", value: "" }));
    expect(free).toContainEqual(expect.objectContaining({ kind: "boundary", length: 10_000 }));
    expect(suggestForSchema({ type: "string", minLength: 1 })).toContainEqual({ kind: "invalid", value: "", note: "empty, below minLength 1" });
  });

  it("numbers: minimum, maximum, exclusive limits in 3.0 and 3.1 form, multipleOf, decimals for integers", () => {
    const i = suggestForSchema({ type: "integer", minimum: 1, maximum: 100 });
    expect(values(by(i, "boundary"))).toEqual([1, 100]);
    expect(values(by(i, "invalid"))).toEqual(expect.arrayContaining([0, 101, 1.5, "abc", null]));
    const ex31 = suggestForSchema({ type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 });
    expect(values(by(ex31, "boundary"))).toEqual([0.01, 0.99]);
    expect(values(by(ex31, "invalid"))).toEqual(expect.arrayContaining([0, 1]));
    const ex30 = suggestForSchema({ type: "integer", minimum: 0, exclusiveMinimum: true });
    expect(ex30).toContainEqual({ kind: "invalid", value: 0, note: "equal to exclusiveMinimum 0" });
    expect(ex30).toContainEqual({ kind: "boundary", value: 1, note: "just above exclusiveMinimum 0" });
    const open = suggestForSchema({ type: "integer" });
    expect(values(open)).toEqual(expect.arrayContaining([0, -1, 2147483648]));
    expect(suggestForSchema({ type: "integer", minimum: 0, multipleOf: 10 })).toContainEqual(expect.objectContaining({ kind: "invalid", note: "not a multiple of 10" }));
  });

  it("enums: values, other case, unknown value", () => {
    const e = suggestForSchema({ type: "string", enum: ["draft", "sent"] });
    expect(values(by(e, "valid"))).toEqual(["draft", "sent"]);
    expect(values(by(e, "invalid"))).toEqual(expect.arrayContaining(["DRAFT", "NOT_IN_ENUM"]));
  });

  it("arrays: item count limits, empty, duplicates, a single value", () => {
    const a = suggestForSchema({ type: "array", items: { type: "integer", minimum: 3 }, minItems: 1, maxItems: 3, uniqueItems: true });
    expect(a).toContainEqual({ kind: "boundary", value: [3], note: "minItems 1" });
    expect(a).toContainEqual({ kind: "invalid", value: [], note: "below minItems 1" });
    expect(a).toContainEqual({ kind: "invalid", value: [3, 3, 3, 3], note: "above maxItems 3" });
    expect(a).toContainEqual({ kind: "invalid", value: [3, 3], note: "duplicate items with uniqueItems" });
    expect(a).toContainEqual({ kind: "invalid", value: 3, note: "single value instead of array" });
    expect(suggestForSchema({ type: "array", items: { type: "string" } })).toContainEqual({ kind: "boundary", value: [], note: "empty array" });
  });

  it("formats and dates: a valid value and invalid ones", () => {
    const d = suggestForSchema({ type: "string", format: "date" });
    expect(values(by(d, "valid"))).toEqual(["2026-02-28"]);
    expect(values(by(d, "invalid"))).toEqual(expect.arrayContaining(["2026-02-30", "2026-13-01", "28.02.2026"]));
    const dt = suggestForSchema({ type: "string", format: "date-time" });
    expect(values(by(dt, "invalid"))).toEqual(expect.arrayContaining(["2026-02-28T25:00:00Z", "2026-02-28T12:30:00"]));
    expect(values(by(suggestForSchema({ type: "string", format: "email" }), "invalid"))).toContain("user@");
    expect(values(by(suggestForSchema({ type: "string", format: "uuid" }), "valid"))[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("booleans, nullable in 3.0 and 3.1, readOnly", () => {
    expect(values(suggestForSchema({ type: "boolean" }))).toEqual([true, false, "yes", null]);
    expect(suggestForSchema({ type: "string", nullable: true }).at(-1)).toMatchObject({ kind: "valid", value: null });
    expect(suggestForSchema({ type: ["integer", "null"] }).at(-1)).toMatchObject({ kind: "valid", value: null });
    expect(suggestForSchema({ type: "string", readOnly: true })).toContainEqual(expect.objectContaining({ note: "readOnly field sent in a request" }));
  });

  it("an operation: parameters, body fields by pointer with $ref, whole-body cases", () => {
    const doc: JsonObject = {
      openapi: "3.0.3",
      paths: {
        "/orders/{id}": {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          put: {
            operationId: "putOrder",
            parameters: [{ name: "dryRun", in: "query", required: true, schema: { type: "boolean" } }, { name: "sid", in: "cookie", schema: { type: "string" } }],
            requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } },
          },
        },
      },
      components: {
        schemas: {
          Order: {
            type: "object",
            additionalProperties: false,
            required: ["qty", "lines"],
            properties: { qty: { type: "integer", minimum: 1 }, note: { type: "string", maxLength: 3 }, lines: { type: "array", items: { $ref: "#/components/schemas/Line" } } },
          },
          Line: { type: "object", required: ["sku"], properties: { sku: { type: "string", example: "SKU-1" } } },
        },
      },
    };
    const r = suggestInputs(new SpecIndex(doc), "putOrder")!;
    expect(r.fields.map((f) => f.field)).toEqual(["path:id", "query:dryRun", "body/qty", "body/note", "body/lines", "body/lines/0/sku"]);
    expect(r.fields[0]!.values).toContainEqual({ kind: "invalid", value: "does-not-exist-0", note: "unknown id (expect 404)" });
    expect(r.fields[1]!.values).toContainEqual({ kind: "invalid", note: "omit the required parameter" });
    expect(r.fields.find((f) => f.field === "body/qty")).toMatchObject({ required: true });
    expect(r.body![0]).toEqual({ kind: "valid", value: { qty: 1, lines: [{ sku: "SKU-1" }] }, note: "required fields only" });
    expect(r.body).toContainEqual({ kind: "invalid", value: { lines: [{ sku: "SKU-1" }] }, note: "required field qty missing" });
    expect(r.body).toContainEqual(expect.objectContaining({ note: "unknown field (additionalProperties false)" }));
    expect(r.body).toContainEqual({ kind: "invalid", value: {}, note: "empty object" });
    expect(suggestInputs(new SpecIndex(doc), "nope")).toBeUndefined();
    expect(sample({ $ref: "#/components/schemas/Line" }, (s) => new SpecIndex(doc).deref(s))).toEqual({ sku: "SKU-1" });
  });
});
