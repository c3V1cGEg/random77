import { describe, expect, it } from "vitest";
import { compactSnapshot, extractRefs, rawRef, RefRegistry } from "../../src/server/browser/refs.js";
import { TargetSchema } from "../../src/server/browser/locators.js";

const RAW = [
  "- generic [active] [ref=e1]:",
  "  - paragraph [ref=e2]:",
  "    - text: Signed in as",
  '    - link "Sign out" [ref=e4] [cursor=pointer]:',
  "      - /url: /logout",
  "  - table [ref=f1e8]:",
  "    - rowgroup [ref=f1e9]:",
  '      - row "ORD-1001 Open" [ref=f1e10]:',
  '        - cell "ORD-1001" [ref=f1e11]',
  '        - cell "say \\"hi\\"" [ref=f1e13]',
  '        - columnheader "Status" [ref=f1e14]',
  '        - button "Cancel ORD-1001" [ref=f1e12] [cursor=pointer]',
  "  - list [ref=e20]:",
  '    - listitem [ref=e21]: "paragraph [ref=e99] stays text"',
].join("\n");

describe("compactSnapshot", () => {
  const out = compactSnapshot(RAW);
  it("drops cursor markers and refs of containers and cells only", () => {
    expect(out).not.toContain("[cursor=pointer]");
    expect(out).toContain("- generic [active]:");
    expect(out).toContain("- paragraph:");
    expect(out).toContain("- rowgroup:");
    expect(out).toContain("- list:");
    expect(out).toContain('- cell "ORD-1001"\n');
    expect(out).toContain('- columnheader "Status"\n');
    expect(out).toContain('- cell "say \\"hi\\""\n');
    expect(extractRefs(out)).toEqual(["e4", "f1e8", "f1e10", "f1e12", "e21", "e99"]);
  });
  it("tags refs with a stable scope per session/page and knows their owner", () => {
    const reg = new RefRegistry();
    const a = reg.tagSnapshot("requester", "p1", out);
    const b = reg.tagSnapshot("approver", "p1", out);
    expect(extractRefs(a).slice(0, 2)).toEqual(["s1e4", "s1f1e8"]);
    expect(extractRefs(b)[0]).toBe("s2e4");
    expect(reg.tagSnapshot("requester", "p1", "- button [ref=e7]")).toBe("- button [ref=s1e7]");
    expect(reg.ownerOf("s2e4")).toBe("approver/p1");
    expect(reg.ownerOf("e4")).toBeUndefined();
    expect(rawRef("s12f1e8")).toBe("f1e8");
    expect(out.length).toBeLessThan(RAW.length - 60);
  });
  it("keeps the line structure", () => {
    expect(out.split("\n")).toHaveLength(RAW.split("\n").length);
  });
});

describe("target role", () => {
  it("accepts known roles and rejects unknown ones without an enum in the schema", () => {
    expect(TargetSchema.safeParse({ role: "button", name: "Save" }).success).toBe(true);
    expect(TargetSchema.safeParse({ role: "buton" }).success).toBe(false);
  });
});
