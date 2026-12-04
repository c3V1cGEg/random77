import { describe, expect, it } from "vitest";
import { APP_NAME } from "../../src/server/main.js";

describe("skeleton", () => {
  it("exports the application name", () => {
    expect(APP_NAME).toBe("browser-testing-mcp");
  });
});
