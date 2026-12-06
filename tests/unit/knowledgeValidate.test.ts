import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkingTree, treeFromFiles, type KnowledgeTree } from "../../src/server/knowledge/tree.js";
import { listDepthIssues, validateTree } from "../../src/server/knowledge/validate.js";

const FIXTURE = path.resolve(__dirname, "../fixtures/knowledge/valid");
const base = loadWorkingTree(FIXTURE);
const BR = "applications/shop/business-rules/orders/BR-001.md";
const UX = "applications/shop/ui-standards/tables/UX-TABLE-003.md";

/** The fixture with files replaced (string) or removed (null). */
function variant(changes: Record<string, string | null>, extra: KnowledgeTree["entries"] = []): KnowledgeTree {
  const files: Record<string, string> = {};
  for (const e of base.entries) if (e.kind === "file") files[e.path] = base.text.get(e.path) ?? "binary";
  for (const [p, c] of Object.entries(changes)) {
    if (c === null) delete files[p];
    else files[p] = c;
  }
  return treeFromFiles(files, extra);
}
const rule = (id: string, extra = "", body = "Text.", app = "shop") => `---\nid: ${id}\ntitle: T ${id}\napplication: ${app}\nkind: business\nscope: orders\n${extra}---\n\n${body}\n`;
const errorCodes = (t: KnowledgeTree) => validateTree(t).errors.map((e) => e.code);
const warningCodes = (t: KnowledgeTree) => validateTree(t).warnings.map((e) => e.code);

describe("knowledge validator", () => {
  it("accepts the valid fixture", () => {
    const r = validateTree(base);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.rules.map((x) => x.frontmatter.id)).toEqual(["BR-001", "UX-TABLE-003"]);
    expect(r.glossary).toHaveLength(2);
    expect(r.retired).toHaveLength(1);
  });

  it("accepts an empty repository with a warning for the missing glossary", () => {
    const r = validateTree(treeFromFiles({ "README.md": "# KB\n" }));
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.code)).toEqual(["NO_GLOSSARY"]);
  });

  it.each<[string, Record<string, string | null>, string]>([
    ["missing metadata", { [BR]: rule("BR-001").replace(/title:.*\n/, "") }, "FRONTMATTER_SCHEMA"],
    ["a rule without frontmatter", { [BR]: "# BR-001\n" }, "NO_FRONTMATTER"],
    ["a duplicate ID", { "applications/shop/business-rules/orders/BR-001b.md": rule("BR-001") }, "DUPLICATE_ID"],
    ["an unresolved reference", { [BR]: rule("BR-001", "related: [{ id: BR-404, type: depends_on }]\n") }, "UNRESOLVED_REFERENCE"],
    ["a reference to a retired ID", { [UX]: rule("UX-TABLE-003", "related: [{ id: BR-000, type: refines }]\n") }, "RETIRED_REFERENCE"],
    ["a retired ID used again", { [UX]: rule("BR-000") }, "RETIRED_ID"],
    ["a replacement that does not exist", { "retired-ids.yaml": "- { id: BR-000, replacedBy: BR-999, reason: x }\n" }, "UNRESOLVED_REFERENCE"],
    ["an exception without a reason", { [UX]: rule("UX-TABLE-003", "related: [{ id: BR-001, type: exception_to }]\n") }, "FRONTMATTER_SCHEMA"],
    ["an application that does not match its folder", { [UX]: rule("UX-TABLE-003", "", "Text.", "crm") }, "APPLICATION_MISMATCH"],
    ["a three-level list", { [BR]: rule("BR-001", "", "- a\n  - b\n    - c\n") }, "LIST_DEPTH"],
    ["a file outside the allowed paths", { "index/index.json": "{}" }, "PATH_NOT_ALLOWED"],
    ["an unknown root file", { "notes.md": "# Notes\n" }, "PATH_NOT_ALLOWED"],
    ["a bad application folder", { "applications/Shop/README.md": "# x\n" }, "PATH_NOT_ALLOWED"],
    ["a non-Markdown file in an application", { "applications/shop/data.json": "{}" }, "PATH_NOT_ALLOWED"],
    ["an image outside assets", { "applications/shop/business-rules/shot.png": "x" }, "PATH_NOT_ALLOWED"],
    ["an absolute link", { [UX]: rule("UX-TABLE-003", "", "See [x](/etc/passwd).") }, "ABSOLUTE_LINK"],
    ["a Windows path link", { [UX]: rule("UX-TABLE-003", "", "See [x](C:\\runs\\shot.png).") }, "ABSOLUTE_LINK"],
    ["a file URL", { [UX]: rule("UX-TABLE-003", "", "See [x](file:///tmp/a.md).") }, "ABSOLUTE_LINK"],
    ["a link that leaves the repository", { [UX]: rule("UX-TABLE-003", "", "See [x](../../../../../secret.md).") }, "PATH_TRAVERSAL"],
    ["a broken link", { "README.md": "[x](missing.md)\n" }, "BROKEN_LINK"],
    ["a remote image", { [UX]: rule("UX-TABLE-003", "", "![x](https://example.test/a.png)") }, "ASSET_LINK"],
    ["a missing image", { [UX]: rule("UX-TABLE-003", "", "![x](../../assets/none.png)") }, "ASSET_LINK"],
    ["a rule image from another application", { "applications/crm/assets/a.svg": "x", [UX]: rule("UX-TABLE-003", "", "![x](../../../crm/assets/a.svg)") }, "ASSET_LINK"],
    ["a glossary without a table", { "glossary.md": "# Glossary\n" }, "GLOSSARY_NO_TABLE"],
    ["a bad glossary row", { "glossary.md": `${base.text.get("glossary.md")}| Item |\n` }, "GLOSSARY_ROW"],
    ["a duplicate term in one scope", { "glossary.md": `${base.text.get("glossary.md")}| order | Again. |  | orders |\n` }, "DUPLICATE_TERM"],
    ["a bad retired-ids file", { "retired-ids.yaml": "- id: BR-000\n" }, "RETIRED_IDS_SCHEMA"],
  ])("reports %s", (_name, changes, code) => {
    const t = variant(changes);
    expect(errorCodes(t)).toContain(code);
    expect(validateTree(t).ok).toBe(false);
  });

  it("reports symlinks, special files and large files", () => {
    expect(errorCodes(variant({}, [{ path: "applications/shop/link.md", kind: "symlink", size: 0 }]))).toContain("SYMLINK");
    expect(errorCodes(variant({}, [{ path: "tooling/sub", kind: "other", size: 0 }]))).toContain("NOT_A_FILE");
    expect(errorCodes(variant({}, [{ path: "applications/shop/big.md", kind: "file", size: 300_000 }]))).toContain("FILE_TOO_LARGE");
  });

  it("finds a real symlink in a working tree", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-kb-link-"));
    try {
      fs.mkdirSync(path.join(dir, "applications/shop"), { recursive: true });
      fs.symlinkSync(os.tmpdir(), path.join(dir, "applications/shop/escape"));
      fs.mkdirSync(path.join(dir, ".git"));
      fs.writeFileSync(path.join(dir, ".git/config"), "");
      const t = loadWorkingTree(dir);
      expect(t.entries.map((e) => [e.path, e.kind])).toEqual([["applications/shop/escape", "symlink"]]);
      expect(errorCodes(t)).toContain("SYMLINK");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each<[string, Record<string, string | null>, string]>([
    ["a long rule", { [UX]: rule("UX-TABLE-003", "", "word ".repeat(260)) }, "RULE_TOO_LONG"],
    ["a non-preferred term", { [UX]: rule("UX-TABLE-003", "", "Each Purchase has a total.") }, "NON_PREFERRED_TERM"],
    ["conflicting definitions across scopes", { "glossary.md": `${base.text.get("glossary.md")}| Order | A sort direction. |  | tables |\n` }, "CONFLICTING_DEFINITION"],
    ["an alias that is a preferred term", { "glossary.md": `${base.text.get("glossary.md")}| Client | A buyer. | customer | application |\n` }, "CONFLICTING_DEFINITION"],
    ["an image without alt text", { [UX]: rule("UX-TABLE-003", "", "![](../../assets/order-total.svg)") }, "MISSING_ALT"],
  ])("warns about %s", (_name, changes, code) => {
    const t = variant(changes);
    expect(warningCodes(t)).toContain(code);
    expect(validateTree(t).ok).toBe(true);
  });

  it("does not flag aliases inside words or code", () => {
    expect(warningCodes(variant({ [UX]: rule("UX-TABLE-003", "", "Repurchased items. Use `purchase` here.") }))).toEqual([]);
  });

  describe("terms in another language", () => {
    const G = `${base.text.get("glossary.md")}| \`Kinnitatud\` | English: confirmed. The approver accepted the \`Tellimus\`. |  | orders |\n| \`Tellimus\` | English: order. The order document. |  | orders |\n`;
    const warnings = (body: string, glossary = G) => validateTree(variant({ "glossary.md": glossary, [UX]: rule("UX-TABLE-003", "", body) })).warnings;

    it("reads a term in backticks as literal application text, without the backticks", () => {
      const g = validateTree(variant({ "glossary.md": G })).glossary;
      expect(g.find((e) => e.term === "Kinnitatud")).toMatchObject({ literal: true, definition: "English: confirmed. The approver accepted the `Tellimus`." });
      expect(g.find((e) => e.term === "Order")!.literal).toBeUndefined();
      expect(validateTree(variant({ "glossary.md": G })).warnings).toEqual([]);
    });

    it("accepts English text with the terms in backticks, in the title too", () => {
      expect(warnings("When the status is `Kinnitatud` (confirmed), the user cannot change the `Tellimus`. See [the list](https://example.com/tellimused/ülevaade).")).toEqual([]);
      const t = variant({ "glossary.md": G, [UX]: rule("UX-TABLE-003").replace("title: T UX-TABLE-003", 'title: "`Kinnitatud` orders are read-only"') });
      expect(validateTree(t).warnings).toEqual([]);
    });

    it("warns about a glossary term in another language that is not marked in a rule", () => {
      expect(warnings("When the status is Kinnitatud, the user cannot change the tellimus.").map((w) => [w.code, w.message])).toEqual([
        ["UNMARKED_TERM", expect.stringContaining("`Kinnitatud`")],
        ["UNMARKED_TERM", expect.stringContaining("`Tellimus`")],
      ]);
    });

    it("warns about words that are not English outside backticks, in the rule and the title", () => {
      const w = warnings("Kui tellimus on kinnitatud, the user cannot change it. Müüja sees the `Tühistatud` status.");
      expect(w.map((x) => x.code)).toContain("NON_ENGLISH_TEXT");
      expect(w.find((x) => x.code === "NON_ENGLISH_TEXT")!.message).toContain("Müüja");
      expect(w.find((x) => x.code === "NON_ENGLISH_TEXT")!.message).not.toContain("Tühistatud");
      const t = variant({ [UX]: rule("UX-TABLE-003").replace("title: T UX-TABLE-003", "title: Tühistatud orders") });
      expect(validateTree(t).warnings.map((x) => x.code)).toEqual(["NON_ENGLISH_TEXT"]);
    });

    it("warns about glossary entries without a mark, a translation or an English definition", () => {
      const g = (row: string) => validateTree(variant({ "glossary.md": `${base.text.get("glossary.md")}${row}\n` })).warnings.map((w) => w.code);
      expect(g("| Kinnitatud tellimus | English: confirmed order. Accepted. |  | orders |")).toEqual([]);
      expect(g("| Müük | English: sale. A sale. |  | orders |")).toEqual(["UNMARKED_TERM"]);
      expect(g("| `Müük` | A sale. |  | orders |")).toEqual(["NO_TRANSLATION"]);
      expect(g("| `Müük` | English: sale. Kõik müügid. |  | orders |")).toEqual(["NON_ENGLISH_TEXT"]);
    });
  });

  it("gives the same result for the same input", () => {
    expect(JSON.stringify(validateTree(variant({ [BR]: null })))).toBe(JSON.stringify(validateTree(variant({ [BR]: null }))));
  });
});

describe("list depth", () => {
  it("allows two levels, ordered lists and code", () => {
    expect(listDepthIssues("- a\n  - b\n- c\n\n1. x\n   - y\n\n```\n- a\n  - b\n    - c\n```\n", "f.md")).toEqual([]);
  });
  it("reports the line of the third level", () => {
    expect(listDepthIssues("Intro\n\n1. a\n   1. b\n      1. c\n", "f.md", 5)).toEqual([{ code: "LIST_DEPTH", message: expect.any(String), file: "f.md", line: 9 }]);
  });
});
