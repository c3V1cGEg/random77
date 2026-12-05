import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildIndex, serializeIndex, summarize } from "../../src/server/knowledge/indexer.js";
import { loadWorkingTree, treeFromFiles } from "../../src/server/knowledge/tree.js";
import { validateTree } from "../../src/server/knowledge/validate.js";

const base = loadWorkingTree(path.resolve(__dirname, "../fixtures/knowledge/valid"));
const files = (): Record<string, string> => Object.fromEntries(base.entries.map((e) => [e.path, base.text.get(e.path) ?? "binary"]));
const index = (f: Record<string, string>, rev?: string) => buildIndex(validateTree(treeFromFiles(f)), rev);
const BR = "applications/shop/business-rules/orders/BR-001.md";
const UX = "applications/shop/ui-standards/tables/UX-TABLE-003.md";

describe("knowledge index", () => {
  it("maps IDs to paths with forward and reverse relations", () => {
    const i = index(files(), "abc");
    expect(i.revision).toBe("abc");
    expect(i.ruleCount).toBe(2);
    expect(i.rules["BR-001"]).toMatchObject({ path: BR, title: "Order total includes VAT", kind: "business", scope: "orders", tags: ["totals", "vat"], summary: "The order total includes VAT.", related: [{ id: "UX-TABLE-003", type: "relates_to" }], referencedBy: [] });
    expect(i.rules["UX-TABLE-003"]!.referencedBy).toEqual([{ id: "BR-001", type: "relates_to" }]);
    expect(i.glossary.map((g) => g.term)).toEqual(["Customer", "Order"]);
    expect(i.unresolved).toEqual([]);
  });

  it("gives the same bytes for the same input, in any file order", () => {
    const f = files();
    const reversed = Object.fromEntries(Object.entries(f).reverse());
    expect(serializeIndex(index(f, "abc"))).toBe(serializeIndex(index(reversed, "abc")));
    expect(serializeIndex(index(f))).toMatch(/\n$/);
  });

  it("resolves a reference after the target file moves", () => {
    const f = files();
    const moved: Record<string, string> = { ...f, "applications/shop/tables/sorting.md": f[UX]! };
    delete moved[UX];
    const i = index(moved);
    expect(i.rules["UX-TABLE-003"]!.path).toBe("applications/shop/tables/sorting.md");
    expect(i.rules["UX-TABLE-003"]!.referencedBy).toEqual([{ id: "BR-001", type: "relates_to" }]);
    expect(i.unresolved).toEqual([]);
  });

  it("lists unresolved references and counts issues", () => {
    const f = files();
    const i = index({ ...f, [BR]: f[BR]!.replace("UX-TABLE-003", "UX-GONE") });
    expect(i.unresolved).toEqual([{ from: "BR-001", id: "UX-GONE", type: "relates_to" }]);
    expect(i.errors).toBe(1);
    expect(i.rules["UX-TABLE-003"]!.referencedBy).toEqual([]);
  });

  it("indexes an empty repository as zero rules", () => {
    expect(index({ "README.md": "# KB\n" })).toMatchObject({ ruleCount: 0, rules: {}, unresolved: [], errors: 0 });
  });

  it("summarizes the first paragraph", () => {
    expect(summarize("\n# Head\n\nFirst  line\nsecond.\n\nMore.")).toBe("First line second.");
    expect(summarize("x ".repeat(200))).toHaveLength(300);
  });
});
