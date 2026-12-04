import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { confinePath, isDestructiveName, isProductionUrl, isUrlAllowed, PolicyError, redact, safeUrlForLog } from "../../src/server/security/index.js";

describe("URL policy", () => {
  const allowed = ["localhost", "127.0.0.1:8080", "*.example.test"];
  it.each([
    ["http://localhost/x", true],
    ["http://localhost:3000/x", true],
    ["http://127.0.0.1:8080/", true],
    ["http://127.0.0.1:9090/", false],
    ["https://app.example.test/a", true],
    ["https://example.test/a", false],
    ["https://evil.test/?u=app.example.test", false],
    ["https://app.example.test.evil.test/", false],
    ["file:///etc/passwd", false],
    ["javascript:alert(1)", false],
    ["about:blank", true],
    ["not a url", false],
  ])("%s -> %s", (url, ok) => expect(isUrlAllowed(url, allowed)).toBe(ok));

  it("detects production domains and strips secrets from logged URLs", () => {
    expect(isProductionUrl("https://prod.example.com/x", ["prod.example.com"])).toBe(true);
    expect(isProductionUrl("https://test.example.com/x", ["prod.example.com"])).toBe(false);
    expect(safeUrlForLog("https://a.test/cb?code=secret#frag")).toBe("https://a.test/cb?…");
  });

  it("matches destructive action names", () => {
    const p = ["\\bdelete\\b", "\\bremove\\b"];
    expect(isDestructiveName("Delete record", p)).toBe(true);
    expect(isDestructiveName("Deleted items", p)).toBe(false);
    expect(isDestructiveName(undefined, p)).toBe(false);
  });
});

describe("filesystem confinement", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "btsec-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "btout-"));
  fs.writeFileSync(path.join(root, "ok.txt"), "x");
  fs.writeFileSync(path.join(outside, "secret.txt"), "x");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
  fs.symlinkSync(outside, path.join(root, "linkdir"));

  it("allows files inside the root", () => {
    expect(confinePath(root, "ok.txt")).toBe(path.join(fs.realpathSync(root), "ok.txt"));
    expect(confinePath(root, "new/../new.txt".replace("new/../", ""), { mustExist: false })).toContain("new.txt");
  });
  it.each(["/etc/passwd", "../x", "a/../../x", "link.txt", "linkdir/secret.txt", "missing.txt", "C:\\x"])("rejects %s", (p) => {
    expect(() => confinePath(root, p)).toThrow(PolicyError);
  });
  it("rejects new files under symlinked directories", () => {
    expect(() => confinePath(root, "linkdir/new.txt", { mustExist: false })).toThrow(PolicyError);
  });
});

describe("redaction", () => {
  it.each([
    ["Authorization: Bearer abcdefghijklmnop", "abcdefghijklmnop"],
    ["password=hunter2&x=1", "hunter2"],
    ['{"token":"abc123"}', "abc123"],
    ["jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4", "SflKxwRJSMeKKF2QT4"],
    ["key github_pat_11ABCDEFGHIJKLMNOPQRSTUV", "11ABCDEFGHIJKLMNOPQRSTUV"],
    ["Cookie: sid=xyz789", "xyz789"],
  ])("redacts %s", (input, secret) => {
    const out = redact(input);
    expect(out).not.toContain(secret);
    expect(out).toContain("REDACTED");
  });
  it("keeps ordinary text", () => expect(redact("Saved request R-1 for Alice")).toBe("Saved request R-1 for Alice"));
});
