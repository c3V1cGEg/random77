import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseRuleDocument } from "../../src/shared/knowledge.js";
import { buildIndex } from "../../src/server/knowledge/indexer.js";
import { KnowledgeService, type Snapshot } from "../../src/server/knowledge/service.js";
import { loadWorkingTree, treeFromFiles } from "../../src/server/knowledge/tree.js";
import { validateTree } from "../../src/server/knowledge/validate.js";
import { testConfig } from "../helpers/config.js";

const base = loadWorkingTree(path.resolve(__dirname, "../fixtures/knowledge/valid"));
const files = (): Record<string, string> => Object.fromEntries(base.entries.map((e) => [e.path, base.text.get(e.path) ?? "binary"]));
const API = "applications/shop/api-standards/errors/API-ERR-001.md";
const apiRule = (extra = "", kind = "api-standard") =>
  `---\nid: API-ERR-001\ntitle: Errors use problem details\napplication: shop\nkind: ${kind}\nscope: application\ntags: [errors]\n${extra}---\n\nEvery 4xx and 5xx response has an application/problem+json body with type, title and status.\n`;
const OPS = "operations:\n  - spec: orders-api\n    operationId: createOrder\n  - spec: orders@api.example.test\n    operationId: getOrder\n";

/** Plan 004 §11: api-standard rules, their folder and references to API operations. */
describe("api-standard rules", () => {
  it("validate in the api-standards folder with operation references, and are indexed with them", () => {
    const v = validateTree(treeFromFiles({ ...files(), [API]: apiRule(OPS) }));
    expect(v.errors).toEqual([]);
    const i = buildIndex(v);
    expect(i.rules["API-ERR-001"]).toMatchObject({ path: API, kind: "api-standard", operations: ["orders-api#createOrder", "orders@api.example.test#getOrder"] });
    expect(i.rules["BR-001"]!.operations).toBeUndefined();
  });

  it("refuses the wrong folder, another kind in the folder, bad and duplicate operation references", () => {
    const codes = (f: Record<string, string>) => validateTree(treeFromFiles({ ...files(), ...f })).errors.map((e) => e.code);
    expect(codes({ "applications/shop/errors/API-ERR-001.md": apiRule() })).toContain("KIND_FOLDER_MISMATCH");
    expect(codes({ [API]: apiRule("", "business") })).toContain("KIND_FOLDER_MISMATCH");
    const bad = (ops: string) => parseRuleDocument(apiRule(ops), API);
    expect(bad("operations:\n  - spec: Orders API\n    operationId: createOrder\n").ok).toBe(false);
    expect(bad("operations:\n  - spec: orders-api\n    operationId: create order\n").ok).toBe(false);
    expect(bad("operations:\n  - spec: orders-api\n    operationId: x\n    path: /orders\n").ok).toBe(false);
    const dup = bad("operations:\n  - spec: orders-api\n    operationId: x\n  - spec: orders-api\n    operationId: x\n");
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.issues.map((x) => x.message).join()).toContain("duplicate operation orders-api#x");
  });

  it("search filters by kind and operation and finds the operationId as a word", () => {
    const tree = treeFromFiles({ ...files(), [API]: apiRule(OPS) });
    const validation = validateTree(tree);
    const s = { status: { state: "ready" }, tree, validation, index: buildIndex(validation) } as unknown as Snapshot;
    const k = new KnowledgeService(testConfig().knowledge, "/nonexistent");
    const ids = (q: Parameters<KnowledgeService["search"]>[1]) => k.search(s, q).rules.map((r) => r.id);
    expect(ids({ kind: "api-standard" })).toEqual(["API-ERR-001"]);
    expect(ids({ operation: "createOrder" })).toEqual(["API-ERR-001"]);
    expect(ids({ operation: "orders@api.example.test#getOrder" })).toEqual(["API-ERR-001"]);
    expect(ids({ operation: "orders-api#getOrder" })).toEqual([]);
    expect(ids({ query: "createOrder" })).toEqual(["API-ERR-001"]);
    expect(k.search(s, { query: "problem details" }).rules[0]).toMatchObject({ id: "API-ERR-001", kind: "api-standard", operations: ["orders-api#createOrder", "orders@api.example.test#getOrder"] });
  });
});
