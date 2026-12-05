import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { RetiredIdSchema, RuleFrontmatterSchema } from "../../src/shared/knowledge.js";
import { loadWorkingTree } from "../../src/server/knowledge/tree.js";
import { validateTree } from "../../src/server/knowledge/validate.js";

const TEMPLATES = path.resolve(__dirname, "../../resources/knowledge-bootstrap");

describe("knowledge bootstrap templates", () => {
  const tree = loadWorkingTree(TEMPLATES);

  it("pass their own validation without warnings", () => {
    const r = validateTree(tree);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("contain zero application rules and an empty glossary", () => {
    expect(tree.entries.filter((e) => e.path.startsWith("applications/"))).toEqual([]);
    const r = validateTree(tree);
    expect(r.rules).toEqual([]);
    expect(r.glossary).toEqual([]);
    expect(r.retired).toEqual([]);
  });

  it("contain the expected files", () => {
    expect(tree.entries.map((e) => e.path)).toEqual([
      "CONTRIBUTING.md",
      "README.md",
      "glossary.md",
      "retired-ids.yaml",
      "schemas/retired-ids.schema.json",
      "schemas/rule-frontmatter.schema.json",
      "tooling/README.md",
      "tooling/validate.sh",
    ]);
  });

  it("ship JSON Schemas that match the validator's schemas", () => {
    const read = (f: string) => JSON.parse(fs.readFileSync(path.join(TEMPLATES, "schemas", f), "utf8"));
    expect(read("rule-frontmatter.schema.json")).toEqual(z.toJSONSchema(RuleFrontmatterSchema, { io: "input" }));
    expect(read("retired-ids.schema.json")).toEqual(z.toJSONSchema(z.array(RetiredIdSchema), { io: "input" }));
  });
});
