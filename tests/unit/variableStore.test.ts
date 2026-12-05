import { describe, expect, it } from "vitest";
import { VariableStore } from "../../src/server/replay/variables.js";

const at = (role: string, caseId: string | undefined = "TC-01", stepId = "s1") => ({ role, caseId, stepId });

describe("VariableStore", () => {
  const decls = [
    { name: "orderId", type: "id" as const, scope: "run" as const, shared: true, owned: false },
    { name: "count", type: "integer" as const, scope: "case" as const, shared: false, owned: false },
    { name: "title", type: "string" as const, scope: "run" as const, shared: false, owned: false },
  ];

  it("starts empty, so no value from an earlier run is used", () => {
    const first = new VariableStore(decls);
    first.set("orderId", "ORD-1", at("main"));
    const next = new VariableStore(decls);
    expect(() => next.get("orderId", at("main"))).toThrow(expect.objectContaining({ code: "VAR_MISSING" }));
    expect(next.values()).toEqual({});
  });

  it("accepts a valid capture and shares it with other roles only when declared shared", () => {
    const v = new VariableStore(decls);
    expect(v.set("orderId", "ORD-1042", at("requester"))).toBeUndefined();
    expect(v.set("title", "Trip to Oslo", at("requester"))).toBeUndefined();
    expect(v.get("orderId", at("approver", "TC-02"))).toBe("ORD-1042");
    expect(v.get("title", at("requester", "TC-02"))).toBe("Trip to Oslo");
    expect(() => v.get("title", at("approver"))).toThrow(expect.objectContaining({ code: "VAR_SCOPE" }));
  });

  it("validates the type again and blocks dependents of an invalid or failed capture with the reason", () => {
    const v = new VariableStore(decls);
    expect(v.set("count", "12 items", at("main", "TC-01", "s4"))).toMatch(/not a valid integer/);
    expect(() => v.get("count", at("main"))).toThrow(expect.objectContaining({ code: "VAR_INVALID", message: expect.stringMatching(/capture in step s4 failed/) }));
    expect(v.set("orderId", "password=hunter2", at("main"))).toMatch(/credential|not a valid id/);
    v.fail("title", "pattern did not match", at("main", "TC-01", "s7"));
    expect(() => v.get("title", at("main"))).toThrow(expect.objectContaining({ code: "VAR_INVALID", message: expect.stringMatching(/s7 failed \(pattern did not match\)/) }));
    expect(v.set("undeclared", "x", at("main"))).toMatch(/not declared/);
    // A later valid capture replaces the invalid one.
    expect(v.set("title", "Fixed", at("main"))).toBeUndefined();
    expect(v.get("title", at("main"))).toBe("Fixed");
  });

  it("forgets case-scoped variables when their case ends", () => {
    const v = new VariableStore(decls);
    v.set("count", "3", at("main"));
    v.set("orderId", "ORD-1", at("main"));
    expect(v.get("count", at("main"))).toBe("3");
    v.endCase();
    expect(() => v.get("count", at("main", "TC-02"))).toThrow(expect.objectContaining({ code: "VAR_MISSING" }));
    expect(v.get("orderId", at("main", undefined))).toBe("ORD-1");
  });
});
