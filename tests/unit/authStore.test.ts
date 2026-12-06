import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AuthStore, AuthStoreError, credentialLikeFields } from "../../src/server/api/auth/store.js";
import { applyCredential, placement, tokenUrlAllowed } from "../../src/server/api/auth/service.js";
import { testConfig } from "../helpers/config.js";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "bt-auths-"));
const def = { name: "approver", role: "approver", origin: "https://API.test.example:443/ignored", way: "env", env: { kind: "bearer", var: "ORDERS_TOKEN" }, schemes: ["bearerAuth"] };

describe("auth store", () => {
  it("saves definitions by origin with no values, replaces by name, survives a reload, deletes", () => {
    const d = dir();
    const s = new AuthStore(d, () => ["ORDERS_TOKEN", "ORDERS_KEY"]);
    const saved = s.put(def);
    expect(saved.origin).toBe("https://api.test.example");
    s.put({ ...def, role: "approver 2" });
    s.put({ name: "viewer", origin: "https://other.test", way: "paste" });
    expect(s.list("https://api.test.example")).toHaveLength(1);
    expect(s.get("https://api.test.example", "approver")?.role).toBe("approver 2");
    const file = path.join(d, "api-auths.json");
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe(process.platform === "win32" ? expect.any(String) : "600");
    const again = new AuthStore(d, () => ["ORDERS_TOKEN"]);
    expect(again.list().map((x) => x.name).sort()).toEqual(["approver", "viewer"]);
    expect(again.delete("https://api.test.example", "approver")).toBe(true);
    expect(again.delete("https://api.test.example", "approver")).toBe(false);
    expect(new AuthStore(d, () => []).list().map((x) => x.name)).toEqual(["viewer"]);
  });

  it("refuses a field that looks like a credential, a variable not in secretEnv, and invalid input", () => {
    const s = new AuthStore(dir(), () => ["ORDERS_TOKEN"]);
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlLXZhbHVl";
    const e1 = (() => {
      try {
        s.put({ ...def, role: `Bearer ${jwt}` });
      } catch (e) {
        return e as AuthStoreError;
      }
    })();
    expect(e1?.code).toBe("CREDENTIAL_IN_DEFINITION");
    expect(e1?.message).toContain("role");
    expect(e1?.message).not.toContain(jwt);
    expect(() => s.put({ ...def, oauth: { tokenUrl: `https://idp.test/token?access_token=${jwt}` } })).toThrow(/oauth.tokenUrl/);
    expect(() => s.put({ ...def, env: { kind: "bearer", var: "HOME_SECRET" } })).toThrow(expect.objectContaining({ code: "ENV_NOT_ALLOWED" }));
    expect(() => s.put({ ...def, way: "env", env: undefined })).toThrow(expect.objectContaining({ code: "INVALID_AUTH" }));
    expect(() => s.put({ ...def, token: "x" })).toThrow(expect.objectContaining({ code: "INVALID_AUTH" }));
    expect(s.list()).toEqual([]);
    expect(credentialLikeFields({ apply: { header: "Authorization", format: "Bearer {token}" } })).toEqual([]);
  });

  it("skips a stored definition that holds a credential", () => {
    const d = dir();
    fs.writeFileSync(path.join(d, "api-auths.json"), JSON.stringify({ version: 1, auths: [{ ...def, role: "password=hunter22secret" }, { name: "ok", origin: "https://a.test", way: "paste" }] }));
    const logs: string[] = [];
    expect(new AuthStore(d, () => ["ORDERS_TOKEN"], (m) => logs.push(m)).list().map((x) => x.name)).toEqual(["ok"]);
    expect(logs.join()).not.toContain("hunter22");
  });

  it("applies a credential by apply, by security scheme, or by kind", () => {
    const base = { name: "a", origin: "https://a.test", way: "paste" as const };
    expect(applyCredential(base, { kind: "bearer", value: "tok-1234" }).headers).toEqual({ Authorization: "Bearer tok-1234" });
    expect(applyCredential(base, { kind: "basic", user: "ann", value: "pw12" }).headers).toEqual({ Authorization: `Basic ${Buffer.from("ann:pw12").toString("base64")}` });
    expect(applyCredential({ ...base, schemes: ["k"] }, { kind: "apiKey", value: "key-1234" }, { k: { type: "apiKey", in: "query", name: "key" } }).query).toEqual({ key: "key-1234" });
    expect(applyCredential({ ...base, schemes: ["k"] }, { kind: "apiKey", value: "key-1234" }, { k: { type: "apiKey", in: "header", name: "X-Api-Key" } }).headers).toEqual({ "X-Api-Key": "key-1234" });
    expect(applyCredential({ ...base, apply: { cookie: "sid" } }, { kind: "cookie", value: "c-1234" }).cookies).toEqual({ sid: "c-1234" });
    expect(applyCredential({ ...base, apply: { header: "X-Token", format: "Token {token}" } }, { kind: "bearer", value: "t-1234" }).headers).toEqual({ "X-Token": "Token t-1234" });
    expect(placement(base, "apiKey")).toEqual({ header: "X-API-Key", format: "{token}" });
  });

  it("token URLs: allowed domains or an api.tokenUrls prefix", () => {
    const c = testConfig({ policy: { allowedDomains: ["app.test"] }, api: { tokenUrls: ["https://idp.test/oauth"] } });
    expect(tokenUrlAllowed("https://app.test/token", c)).toBe(true);
    expect(tokenUrlAllowed("https://idp.test/oauth/token", c)).toBe(true);
    expect(tokenUrlAllowed("https://idp.test/oauthx/token", c)).toBe(false);
    expect(tokenUrlAllowed("https://evil.test/token", c)).toBe(false);
  });
});
