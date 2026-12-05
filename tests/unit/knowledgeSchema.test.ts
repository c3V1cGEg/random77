import { describe, expect, it } from "vitest";
import { parseGlossary, parseRetiredIds, parseRuleDocument } from "../../src/shared/knowledge.js";

const rule = (fm: string, body = "\n# Title\n\nThe order total includes VAT.\n") => `---\n${fm}\n---\n${body}`;
const base = "id: BR-008.05.02\ntitle: Order total includes VAT\napplication: shop\nkind: business\nscope: orders";
const codes = (r: { issues: { code: string }[] }) => r.issues.map((i) => i.code);

describe("rule documents", () => {
  it("parses a valid rule with defaults", () => {
    const r = parseRuleDocument(rule(base), "applications/shop/rules/orders.md");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.frontmatter).toEqual({ id: "BR-008.05.02", title: "Order total includes VAT", application: "shop", kind: "business", scope: "orders", tags: [], related: [] });
    expect(r.value.body).toContain("includes VAT");
    expect(r.value.bodyLine).toBe(8);
  });

  it("accepts CRLF, a BOM, tags and relations", () => {
    const fm = `${base}\ntags: [vat, totals]\nrelated:\n  - { id: UX-TABLE-003, type: relates_to }\n  - { id: BR-001, type: exception_to, reason: Exempt customers pay no VAT }`;
    const r = parseRuleDocument(`﻿${rule(fm)}`.replace(/\n/g, "\r\n"));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.frontmatter.related).toHaveLength(2);
  });

  it.each([
    ["no frontmatter", "# Just text\n", "NO_FRONTMATTER"],
    ["unclosed frontmatter", `---\n${base}\n`, "NO_FRONTMATTER"],
    ["invalid YAML", rule(`${base}\ntags: [a`), "FRONTMATTER_YAML"],
    ["duplicate key", rule(`${base}\nid: BR-2`), "FRONTMATTER_YAML"],
    ["YAML alias", rule(`${base}\ntags: &t [a]\nrelated: *t`), "FRONTMATTER_YAML"],
    ["a list instead of a mapping", rule("- a\n- b"), "FRONTMATTER_YAML"],
    ["missing title", rule(base.replace(/title:.*\n/, "")), "FRONTMATTER_SCHEMA"],
    ["lower-case id", rule(base.replace("BR-008.05.02", "br-1")), "FRONTMATTER_SCHEMA"],
    ["unknown kind", rule(base.replace("business", "policy")), "FRONTMATTER_SCHEMA"],
    ["unknown field", rule(`${base}\nowner: me`), "FRONTMATTER_SCHEMA"],
    ["long title", rule(base.replace("Order total includes VAT", "x".repeat(121))), "FRONTMATTER_SCHEMA"],
    ["upper-case tag", rule(`${base}\ntags: [VAT]`), "FRONTMATTER_SCHEMA"],
    ["duplicate tag", rule(`${base}\ntags: [vat, vat]`), "FRONTMATTER_SCHEMA"],
    ["unknown relation type", rule(`${base}\nrelated: [{ id: BR-1, type: blocks }]`), "FRONTMATTER_SCHEMA"],
    ["exception without reason", rule(`${base}\nrelated: [{ id: BR-1, type: exception_to }]`), "FRONTMATTER_SCHEMA"],
    ["self relation", rule(`${base}\nrelated: [{ id: BR-008.05.02, type: refines }]`), "FRONTMATTER_SCHEMA"],
    ["duplicate relation", rule(`${base}\nrelated: [{ id: BR-1, type: refines }, { id: BR-1, type: refines }]`), "FRONTMATTER_SCHEMA"],
    ["empty body", rule(base, "\n  \n"), "EMPTY_BODY"],
  ])("refuses %s", (_name, text, code) => {
    const r = parseRuleDocument(text, "a.md");
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain(code);
    expect(r.issues[0]!.file).toBe("a.md");
  });

  it("names the field of a schema issue", () => {
    const r = parseRuleDocument(rule(base.replace("business", "policy")));
    expect(r.issues[0]).toMatchObject({ code: "FRONTMATTER_SCHEMA", field: "kind" });
  });
});

describe("glossary", () => {
  const table = "# Glossary\n\n| Term | Definition | Aliases | Scope |\n|---|---|---|---|\n";
  it("parses an empty table", () => {
    expect(parseGlossary(table)).toEqual({ ok: true, value: [], issues: [] });
  });
  it("parses entries with aliases and escaped bars", () => {
    const r = parseGlossary(`${table}| Order | A purchase \\| request | purchase, basket order | orders |\n| Customer | The buyer |  | application |\n\nText after.\n`);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual([
      { term: "Order", definition: "A purchase | request", aliases: ["purchase", "basket order"], scope: "orders", line: 5 },
      { term: "Customer", definition: "The buyer", aliases: [], scope: "application", line: 6 },
    ]);
  });
  it("reports bad rows and keeps good ones", () => {
    const r = parseGlossary(`${table}| Order | A purchase |\n|  | No term |  |  |\n| Item | A line |  | orders |\n`);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.map((e) => e.term)).toEqual(["Item"]);
    expect(r.issues.map((i) => [i.code, i.line])).toEqual([
      ["GLOSSARY_ROW", 5],
      ["GLOSSARY_ROW", 6],
    ]);
  });
  it("refuses a file without the table", () => {
    expect(codes(parseGlossary("# Glossary\n"))).toEqual(["GLOSSARY_NO_TABLE"]);
    expect(codes(parseGlossary("| Term | Definition | Aliases | Scope |\n| x |\n"))).toEqual(["GLOSSARY_NO_TABLE"]);
  });
});

describe("retired IDs", () => {
  it("parses an empty file and a list", () => {
    expect(parseRetiredIds("")).toEqual({ ok: true, value: [], issues: [] });
    const r = parseRetiredIds("- id: BR-001\n  replacedBy: BR-002\n  reason: Merged\n");
    expect(r.ok && r.value).toEqual([{ id: "BR-001", replacedBy: "BR-002", reason: "Merged" }]);
  });
  it("refuses entries without a reason and bad YAML", () => {
    expect(codes(parseRetiredIds("- id: BR-001\n"))).toEqual(["RETIRED_IDS_SCHEMA"]);
    expect(codes(parseRetiredIds("- [a"))).toEqual(["RETIRED_IDS_YAML"]);
  });
});
