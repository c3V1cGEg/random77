import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/server/cli.js";

const FIXTURE = path.resolve(__dirname, "../fixtures/knowledge/valid");
const TEMPLATES = path.resolve(__dirname, "../../resources/knowledge-bootstrap");

function cli(argv: string[], cwd = FIXTURE) {
  let out = "";
  let err = "";
  const code = runCli(argv, { out: (s) => (out += s), err: (s) => (err += s), cwd });
  return { code, out, err };
}

/** A copy of the fixture with one file changed. */
function broken(rel: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-kb-cli-"));
  fs.cpSync(FIXTURE, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
  return dir;
}

describe("browser-testing knowledge CLI", () => {
  it("validates a valid repository with exit code 0", () => {
    const r = cli(["knowledge", "validate"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("2 rules, 0 errors, 0 warnings\n");
    expect(cli(["knowledge", "validate", TEMPLATES], "/").code).toBe(0);
  });

  it.each([
    ["a duplicate ID", "applications/shop/dup.md", "---\nid: BR-001\ntitle: x\napplication: shop\nkind: business\nscope: orders\n---\n\nx\n", "DUPLICATE_ID"],
    ["an unresolved reference", "applications/shop/x.md", "---\nid: BR-009\ntitle: x\napplication: shop\nkind: business\nscope: orders\nrelated: [{ id: BR-404, type: refines }]\n---\n\nx\n", "UNRESOLVED_REFERENCE"],
    ["a file outside the allowed paths", "notes.txt", "x", "PATH_NOT_ALLOWED"],
    ["a broken link", "README.md", "[x](nope.md)\n", "BROKEN_LINK"],
    ["a bad glossary", "glossary.md", "# none\n", "GLOSSARY_NO_TABLE"],
  ])("returns exit code 1 for %s", (_n, rel, content, code) => {
    const dir = broken(rel, content);
    try {
      const r = cli(["knowledge", "validate", dir]);
      expect(r.code).toBe(1);
      expect(r.out).toContain(code);
      expect(r.out).toMatch(/: error /);
      const j = cli(["knowledge", "validate", dir, "--json"]);
      expect(j.code).toBe(1);
      expect(JSON.parse(j.out).errors.map((e: { code: string }) => e.code)).toContain(code);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps exit code 0 for warnings", () => {
    const dir = broken("applications/shop/x.md", "---\nid: BR-009\ntitle: x\napplication: shop\nkind: business\nscope: orders\n---\n\nEach purchase is final.\n");
    try {
      const r = cli(["knowledge", "validate", dir]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("warning NON_PREFERRED_TERM");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes the same index twice", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-kb-idx-"));
    try {
      const a = cli(["knowledge", "index", "--out", path.join(dir, "a.json")]);
      const b = cli(["knowledge", "index", FIXTURE, "--out", path.join(dir, "b.json")], "/");
      expect([a.code, b.code]).toEqual([0, 0]);
      expect(fs.readFileSync(path.join(dir, "a.json"), "utf8")).toBe(fs.readFileSync(path.join(dir, "b.json"), "utf8"));
      expect(JSON.parse(cli(["knowledge", "index"]).out).ruleCount).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([[[]], [["knowledge"]], [["knowledge", "check"]], [["knowledge", "validate", "a", "b"]], [["knowledge", "validate", "--out", "x"]], [["knowledge", "index", "--out"]], [["knowledge", "validate", "--fast"]]])(
    "returns exit code 2 for bad usage %j",
    (argv) => {
      const r = cli(argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain("Usage:");
    },
  );

  it("returns exit code 2 for a missing folder and 0 for help", () => {
    expect(cli(["knowledge", "validate", "/no/such/folder"]).code).toBe(2);
    expect(cli(["--help"]).code).toBe(0);
  });
});
