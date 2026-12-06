import { afterEach, describe, expect, it } from "vitest";
import { filterBody, filterJson, filterResponseHeaders, isTokenEndpoint, schemaSensitivePaths, TOKEN_ENDPOINT_BODY } from "../../src/server/api/filter.js";
import { Vault } from "../../src/server/api/auth/vault.js";
import { clearSecretValues } from "../../src/server/security/index.js";
import type { JsonObject } from "../../src/server/api/spec/loader.js";

const doc: JsonObject = {
  components: {
    schemas: {
      Pw: { type: "string", format: "password" },
      User: {
        allOf: [
          { type: "object", properties: { name: { type: "string" }, pin: { $ref: "#/components/schemas/Pw" } } },
          { type: "object", properties: { hidden: { type: "string", writeOnly: true }, note: { type: "string", "x-sensitive": true } } },
        ],
      },
      List: { type: "object", properties: { users: { type: "array", items: { $ref: "#/components/schemas/User" } }, extra: { type: "object", additionalProperties: { type: "string", format: "password" } } } },
    },
  },
};
const schema = { $ref: "#/components/schemas/List" };

describe("egress filter", () => {
  afterEach(() => clearSecretValues());

  it("1. headers: allow-list; credential headers by name only; others by name", () => {
    const h = filterResponseHeaders({ "content-type": "application/json", "set-cookie": "sid=abc\nb=c", authorization: "Bearer x", "x-secret-thing": "v", "x-ratelimit-remaining": "9", location: "https://a.test/cb?code=XYZ#access_token=T", "proxy-authenticate": "Basic" }, { returnHeaders: ["x-extra"] });
    expect(h.headers).toEqual({ "content-type": "application/json", "x-ratelimit-remaining": "9", location: expect.not.stringContaining("XYZ") });
    expect(h.headers.location).not.toContain("access_token");
    expect(h.credentials.sort()).toEqual(["authorization", "proxy-authenticate", "set-cookie (2)"]);
    expect(h.other).toEqual(["x-secret-thing"]);
  });

  it("2. body fields by schema mark (format password, writeOnly, x-sensitive; through $ref, allOf, items, additionalProperties)", () => {
    const body = { users: [{ name: "ann", pin: "1234", hidden: "h-val", note: "n-val" }], extra: { a: "pw-a" } };
    expect([...schemaSensitivePaths(doc, schema, body)].sort()).toEqual(["/extra/a", "/users/0/hidden", "/users/0/note", "/users/0/pin"]);
    const removed = new Set<string>();
    expect(filterJson(body, { schema: { document: doc, node: schema } }, removed)).toEqual({ users: [{ name: "ann", pin: "[REDACTED]", hidden: "[REDACTED]", note: "[REDACTED]" }], extra: { a: "[REDACTED]" } });
    expect([...removed].sort()).toEqual(["extra.a", "users.0.hidden", "users.0.note", "users.0.pin"]);
  });

  it("2. body fields by name, built-in and configured; empty values stay", () => {
    expect(filterJson({ access_token: "t1", id_token: "t2", refresh_token: "t3", session: "s", code: "c", user_password: "p", nested: { mySecretField: "v", empty: "" }, token: "" }, { sensitiveFields: ["mySecretField"] })).toEqual({
      access_token: "[REDACTED]",
      id_token: "[REDACTED]",
      refresh_token: "[REDACTED]",
      session: "[REDACTED]",
      code: "[REDACTED]",
      user_password: "[REDACTED]",
      nested: { mySecretField: "[REDACTED]", empty: "" },
      token: "",
    });
  });

  it("2. token endpoint: the whole body", () => {
    expect(filterJson({ access_token: "x", expires_in: 3600, note: "fine" }, { tokenEndpoint: true })).toEqual(TOKEN_ENDPOINT_BODY);
    expect(filterBody(Buffer.from("access_token=x&expires_in=1"), "application/x-www-form-urlencoded", { tokenEndpoint: true })).toEqual({ kind: "json", value: TOKEN_ENDPOINT_BODY });
    expect(isTokenEndpoint("https://idp.test/token?x=1", ["https://idp.test/token/"])).toBe(true);
    expect(isTokenEndpoint("https://idp.test/token2", ["https://idp.test/token"])).toBe(false);
  });

  it("3. values: redact() patterns and registered vault values in any string", () => {
    new Vault().put("https://a.test", "a", { kind: "bearer", value: "vault-VALUE-77" });
    const out = JSON.stringify(filterJson({ msg: "your token vault-VALUE-77 expired", jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlLXZhbHVl", list: [`b64 ${Buffer.from("vault-VALUE-77").toString("base64")}`] }));
    expect(out).not.toContain("vault-VALUE-77");
    expect(out).not.toContain(Buffer.from("vault-VALUE-77").toString("base64"));
    expect(out).not.toContain("c2lnbmF0dXJlLXZhbHVl");
  });

  it("4. non-JSON: text redacted and shortened, binary as type and size, empty", () => {
    new Vault().put("https://a.test", "a", { kind: "bearer", value: "vault-TEXT-88" });
    const t = filterBody(Buffer.from(`<p>token vault-TEXT-88</p>${"x".repeat(2000)}`), "text/html", { maxText: 100 });
    expect(t.kind).toBe("text");
    expect(t.kind === "text" && t.value.length).toBeLessThanOrEqual(100);
    expect(JSON.stringify(t)).not.toContain("vault-TEXT-88");
    expect(filterBody(Buffer.from([0, 1, 2, 3]), "image/png")).toEqual({ kind: "binary", value: "[image/png 4 bytes]" });
    expect(filterBody(Buffer.alloc(0), "text/plain")).toEqual({ kind: "empty" });
    expect(filterBody(Buffer.from('{"password":"p"}'), undefined)).toEqual({ kind: "json", value: { password: "[REDACTED]" } });
  });
});
