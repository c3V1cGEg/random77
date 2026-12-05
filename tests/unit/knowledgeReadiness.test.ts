import { createHash } from "node:crypto";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { checkShareable, prDescription } from "../../src/server/knowledge/readiness.js";

const ctx = (images: string[] = []) => ({
  roots: ["/srv/bt/test-runs", "/srv/bt/data"],
  home: "/home/tester",
  runImageHashes: () => new Set(images.map((i) => createHash("sha256").update(i).digest("hex"))),
});
const R = "applications/shop/business-rules/orders/BR-001.md";
const code = (rel: string, content: string, c = ctx()) => {
  try {
    checkShareable(rel, content, c);
    return "OK";
  } catch (e) {
    return `${(e as { code: string }).code}: ${(e as Error).message}`;
  }
};

describe("shareable content", () => {
  it("allows rule text with URLs and relative links", () => {
    expect(code(R, "The total is shown. See https://shop.test/orders/1 and [img](../../assets/total.svg).\n")).toBe("OK");
  });
  it.each([
    ["a secret", "Log in with password=hunter22.", /secret/],
    ["a token", "Authorization: Bearer abcdefghijklmnop1234567890", /secret/],
    ["a run ID", "Seen in run r_ab12cd34.", /run ID r_ab12cd34/],
    ["the artifact folder", "Evidence: /srv/bt/test-runs/x.png", /run or data folder/],
    ["the data folder (Windows separators)", "See \\srv\\bt\\data\\knowledge", /run or data folder|local path/],
    ["a path in the home folder", "Copied from /home/tester/notes/rule.md", /home folder/],
    ["the home folder (Windows separators)", "See \\home\\tester\\x.md", /home folder/],
    ["a path below ~", "Copied from ~/notes/rule.md", /local path/],
    ["a Windows path", "Copied from C:\\Users\\tester\\rule.md", /local path/],
  ])("refuses %s", (_n, text, re) => {
    expect(code(R, text)).toMatch(/^UNSHAREABLE/);
    expect(code(R, text)).toMatch(re);
  });
  it.each([
    "POST /api/v2/customers/{id}/orders/{orderId}/items returns 201.",
    "Open /orders/new, then /orders/{id}/edit.",
    "GET /api/v1/orders?status=open&page=2 lists open orders.",
    "The route /admin/settings/billing/invoices/2026/export/csv downloads a file.",
    "Calls /api/v1/orders and /home/dashboard and /Users/{id}/profile.",
    "The tester folder /home/testers/x is not the home folder.",
  ])("allows application routes and API paths: %s", (text) => {
    expect(code(R, text)).toBe("OK");
  });
  it("refuses images outside assets and copies of run screenshots", () => {
    expect(code("applications/shop/business-rules/x.png", "png")).toMatch(/assets/);
    expect(code("schemas/x.svg", "<svg/>")).toMatch(/assets/);
    expect(code("applications/shop/assets/total.png", "shot", ctx(["shot"]))).toMatch(/copy of a run screenshot/);
    expect(code("applications/shop/assets/total.png", "drawn", ctx(["shot"]))).toBe("OK");
    expect(code("applications/shop/assets/total.svg", "<svg><!-- r_ab12cd34 --></svg>")).toMatch(/run ID/);
  });
});

describe("pull request description draft", () => {
  it("lists the changes and cleans the agent's text", () => {
    const md = prDescription(
      {
        rules: [{ id: "BR-011", path: "p", change: "modified", title: "Discount total" }],
        affected: [{ id: "BR-010", links: [{ to: "BR-011", type: "relates_to" }] }],
        files: [{ path: "glossary.md", change: "modified" }],
      },
      { learned: [`The total shows the discount (seen in r_ab12cd34 at ${os.homedir()}/x.md and C:\\Users\\t\\y.md, route /api/v1/orders).`], questions: ["Does it round?"] },
    );
    for (const h of ["## What was learned", "## Why it is a requirement", "## Changed rules", "## Affected rules", "## Glossary", "## Open questions"]) expect(md).toContain(h);
    expect(md).toContain("- BR-011 Discount total: modified");
    expect(md).toContain("- BR-010: relates_to BR-011");
    expect(md).toContain("- glossary.md modified.");
    expect(md).toContain("- Does it round?");
    expect(md).toContain("TODO: the shareable source");
    expect(md).not.toContain("r_ab12cd34");
    expect(md).not.toContain(os.homedir());
    expect(md).not.toContain("C:\\Users");
    expect(md).toContain("route /api/v1/orders");
  });
});
