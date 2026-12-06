import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadSpec } from "../../src/server/api/spec/loader.js";
import { SpecStore, specIdFor } from "../../src/server/api/spec/store.js";

const doc = (version: string | undefined, extra = "") =>
  JSON.stringify({ openapi: "3.0.3", info: { title: "Orders API", ...(version ? { version } : {}) }, paths: {}, ...(extra ? { "x-extra": extra } : {}) });
const load = (text: string) => loadSpec(text, { allowedDomains: [] });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "specstore-"));

describe("spec store", () => {
  it("makes spec IDs from a name and the host", () => {
    expect(specIdFor("Orders API", "https://test.app.example/v3/api-docs")).toBe("orders-api@test.app.example");
    expect(specIdFor("orders", "http://localhost:3000/x")).toBe("orders@localhost-3000");
    expect(specIdFor("Ünïcode Näme")).toBe("unicode-name");
  });

  it("keeps a revision per info.version and returns the same revision for the same content", async () => {
    const s = new SpecStore(tmp(), 20);
    const a = s.save("orders@h", await load(doc("1.0.0")), "https://h/a");
    expect(a).toMatchObject({ isNew: true, revision: { revision: "1.0.0" }, notices: [] });
    const again = s.save("orders@h", await load(doc("1.0.0")));
    expect(again.isNew).toBe(false);
    expect(again.revision.revision).toBe("1.0.0");
    const b = s.save("orders@h", await load(doc("1.1.0")));
    expect(b.revision.revision).toBe("1.1.0");
    expect(s.meta("orders@h")!.latest).toBe("1.1.0");
    expect(s.get("orders@h", "1.0.0")!.document.info).toEqual({ title: "Orders API", version: "1.0.0" });
    expect(s.list().map((m) => m.id)).toEqual(["orders@h"]);
  });

  it("stores a change without a version change as version+hash, with a notice", async () => {
    const s = new SpecStore(tmp(), 20);
    s.save("orders@h", await load(doc("1.4.2")));
    const c = s.save("orders@h", await load(doc("1.4.2", "changed")));
    expect(c.isNew).toBe(true);
    expect(c.revision.revision).toMatch(/^1\.4\.2\+[0-9a-f]{6}$/);
    expect(c.revision.changedWithoutVersion).toBe(true);
    expect(c.notices[0]).toContain("changed without a version change");
  });

  it("uses the hash when there is no version", async () => {
    const s = new SpecStore(tmp(), 20);
    const r = s.save("orders@h", await load(doc(undefined)));
    expect(r.revision.revision).toMatch(/^[0-9a-f]{6}$/);
    expect(r.revision.noVersion).toBe(true);
    expect(r.notices[0]).toContain("no info.version");
  });

  it("prunes old revisions but keeps the ones in use", async () => {
    const root = tmp();
    const s = new SpecStore(root, 2, () => new Set(["1"]));
    for (const v of ["1", "2", "3", "4"]) s.save("orders@h", await load(doc(v)));
    expect(s.meta("orders@h")!.revisions.map((r) => r.revision)).toEqual(["1", "4"]);
    expect(fs.existsSync(path.join(root, "orders@h", "2.json"))).toBe(false);
    expect(s.original("orders@h", "1")).toBeTruthy();
  });

  it("refuses an invalid spec ID", async () => {
    const s = new SpecStore(tmp(), 2);
    expect(() => s.save("../x", { document: {}, original: {}, format: "openapi-3.0", warnings: [] })).toThrow("invalid spec id");
  });
});
