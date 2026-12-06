import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { loadSpec, parseSpecText, resolvePointer, SpecError } from "../../src/server/api/spec/loader.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/api");
const read = (f: string) => fs.readFileSync(path.join(dir, f), "utf8");
const fileUrl = (f: string) => pathToFileURL(path.join(dir, f)).toString();
const fileFetch = async (u: string) => fs.readFileSync(fileURLToPath(u), "utf8");
const allowed = ["test.app.example", "localhost"];

describe("spec loader", () => {
  it("reads OpenAPI 3.0 YAML and inlines an external reference from a file", async () => {
    const s = await loadSpec(read("orders-3.0.yaml"), { sourceUrl: fileUrl("orders-3.0.yaml"), allowedDomains: allowed, fetchText: fileFetch });
    expect(s.format).toBe("openapi-3.0");
    expect(s.version).toBe("1.4.2");
    expect(s.title).toBe("Orders API");
    const problem = resolvePointer(s.document, "/paths/~1orders/post/responses/400") as Record<string, unknown>;
    expect(problem.description).toBe("A problem");
    // The cycle inside the external document is kept as a reference.
    const cause = resolvePointer(s.document, "/paths/~1orders/post/responses/400/content/application~1problem+json/schema/properties/cause") as Record<string, unknown>;
    expect(cause.$ref).toContain("#/components/schemas/Problem");
    expect(s.warnings.some((w) => w.startsWith("cyclic reference kept"))).toBe(true);
    // Root references stay references, including the root-level cycle Order.parent → Order.
    expect(resolvePointer(s.document, "/components/schemas/Order/allOf/1/properties/parent")).toEqual({ $ref: "#/components/schemas/Order" });
  });

  it("reads OpenAPI 3.1 JSON", async () => {
    const s = await loadSpec(read("users-3.1.json"), { allowedDomains: allowed });
    expect(s.format).toBe("openapi-3.1");
    expect(s.version).toBe("2.0.0");
  });

  it("converts Swagger 2.0 to OpenAPI 3.0", async () => {
    const s = await loadSpec(read("pets-2.0.json"), { allowedDomains: allowed });
    const d = s.document as Record<string, any>;
    expect(s.format).toBe("swagger-2.0");
    expect(d.openapi).toBe("3.0.3");
    expect(d.servers).toEqual([{ url: "https://pets.test.example/v1" }]);
    expect(d.components.schemas.Pet.properties.tag.nullable).toBe(true);
    expect(d.components.schemas.Pet.discriminator).toEqual({ propertyName: "kind" });
    expect(d.components.securitySchemes.basic).toEqual({ type: "http", scheme: "basic" });
    expect(d.components.securitySchemes.oauth.flows.authorizationCode.tokenUrl).toBe("https://idp.test.example/token");
    expect(d.components.requestBodies.PetBody.content["application/json"].schema).toEqual({ $ref: "#/components/schemas/Pet" });
    expect(d.paths["/pets"].post.requestBody).toEqual({ $ref: "#/components/requestBodies/PetBody" });
    expect(d.paths["/pets"].post.parameters ?? []).toEqual([]);
    expect(d.paths["/pets"].get.parameters[0]).toMatchObject({ name: "tags", in: "query", style: "form", explode: false, schema: { type: "array", items: { type: "string" } } });
    expect(d.paths["/pets"].get.responses["200"].content["application/json"].schema.items).toEqual({ $ref: "#/components/schemas/Pet" });
    expect(d.paths["/pets/{petId}"].parameters).toEqual([{ $ref: "#/components/parameters/PetId" }]);
    expect(d.components.parameters.PetId.schema).toEqual({ type: "integer" });
    const form = d.paths["/pets/{petId}/photo"].post.requestBody.content["multipart/form-data"].schema;
    expect(form.properties.file).toEqual({ type: "string", format: "binary" });
    expect(form.required).toEqual(["file"]);
    expect(s.original.swagger).toBe("2.0");
  });

  it("refuses a remote reference to a host that is not allowed, without reading it", async () => {
    let fetched = 0;
    const doc = JSON.stringify({ openapi: "3.0.3", info: { title: "x", version: "1" }, paths: { "/a": { $ref: "https://evil.example/paths.json#/a" } } });
    const p = loadSpec(doc, { sourceUrl: "https://test.app.example/v3/api-docs", allowedDomains: allowed, fetchText: async () => (fetched++, "{}") });
    await expect(p).rejects.toMatchObject({ code: "REF_NOT_ALLOWED" });
    expect(fetched).toBe(0);
  });

  it("resolves a relative reference on the same allowed host", async () => {
    const doc = JSON.stringify({ openapi: "3.0.3", info: { title: "x", version: "1" }, paths: { "/a": { $ref: "parts.json#/a" } } });
    const seen: string[] = [];
    const s = await loadSpec(doc, {
      sourceUrl: "https://test.app.example/v3/api-docs",
      allowedDomains: allowed,
      fetchText: async (u) => (seen.push(u), JSON.stringify({ a: { get: { responses: { "200": { description: "ok" } } } } })),
    });
    expect(seen).toEqual(["https://test.app.example/v3/parts.json"]);
    expect((s.document.paths as any)["/a"].get.responses["200"].description).toBe("ok");
  });

  it("refuses a local file reference from a spec read over http", async () => {
    const doc = JSON.stringify({ openapi: "3.0.3", info: { title: "x", version: "1" }, paths: { "/a": { $ref: "file:///etc/passwd#/a" } } });
    await expect(loadSpec(doc, { sourceUrl: "https://test.app.example/x", allowedDomains: allowed, fetchText: async () => "{}" })).rejects.toMatchObject({ code: "REF_NOT_ALLOWED" });
  });

  it.each([
    ["not a spec", '{"hello": 1}', "NOT_A_SPEC"],
    ["openapi 4", '{"openapi": "4.0.0"}', "NOT_A_SPEC"],
    ["bad yaml", "a: [", "PARSE_ERROR"],
  ])("rejects %s", async (_n, text, code) => {
    await expect(loadSpec(text, { allowedDomains: allowed })).rejects.toMatchObject({ code });
  });

  it("limits YAML aliases and document size", () => {
    const bomb = ["a: &a [x, x, x, x, x, x, x, x, x, x]", ...Array.from({ length: 8 }, (_, i) => `${"b".repeat(i + 1)}: &${"b".repeat(i + 1)} [${Array(10).fill(i ? "*" + "b".repeat(i) : "*a").join(", ")}]`)].join("\n");
    expect(() => parseSpecText(bomb)).toThrow(SpecError);
    expect(() => parseSpecText("x".repeat(20), 10)).toThrow(/larger/);
  });

  it("warns about an unresolved local reference", async () => {
    const doc = JSON.stringify({ openapi: "3.0.3", info: { title: "x", version: "1" }, paths: { "/a": { get: { responses: { "200": { $ref: "#/components/responses/Missing" } } } } } });
    const s = await loadSpec(doc, { allowedDomains: allowed });
    expect(s.warnings).toContain("unresolved reference #/components/responses/Missing");
  });
});
