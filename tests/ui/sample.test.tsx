import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

describe("ui test setup", () => {
  it("renders React in jsdom", () => {
    render(<p>hello ui</p>);
    expect(screen.getByText("hello ui")).toBeTruthy();
  });
});
