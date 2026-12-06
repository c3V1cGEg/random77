import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/ui/styles.css"), "utf8");

describe("UI styles", () => {
  it("narrow screens: wide tables scroll inside their box, and IDs do not break", () => {
    const narrow = /@media \(max-width: 700px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(narrow).toMatch(/table\.list, \.md-table \{ display: block; overflow-x: auto; \}/);
    expect(narrow).toMatch(/\.md-table td, \.md-table th \{ overflow-wrap: break-word; \}/);
    expect(css).toMatch(/table\.list \.mono, \.md-table \.mono \{ white-space: nowrap; \}/);
  });

  it("controls in a heading have the normal weight, and a destructive action stands apart", () => {
    expect(css).toMatch(/h2 select, h2 button, h2 label \{ font-weight: normal;/);
    expect(css).toMatch(/\.actions \.danger:not\(:first-child\) \{ margin-left: 16px; \}/);
  });

  it("a case header in the timeline stays on top while its events scroll", () => {
    expect(/\.case-head \{[^}]*position: sticky; top: 0;/.test(css)).toBe(true);
  });
});
