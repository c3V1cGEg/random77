import { describe, expect, it } from "vitest";
import { startTestApp, connectClient } from "../helpers/app.js";

describe("MCP Streamable HTTP endpoint", () => {
  it("serves instructions, survives client disconnect/reconnect, and rejects bad tokens", async () => {
    const app = await startTestApp();
    try {
      const a = await connectClient(app);
      expect(a.client.getInstructions()).toContain("One browser operation per tool call");
      expect(app.mcp!.clientCount()).toBe(1);
      await a.close();
      expect(app.mcp!.clientCount()).toBe(0);
      // App, HTTP server and state keep running after the client leaves.
      const res = await fetch(app.url);
      expect(res.status).toBeLessThan(600);
      const b = await connectClient(app);
      expect(app.mcp!.clientCount()).toBe(1);
      await b.close();
      await expect(connectClient(app, "wrong-token-xxxxxxxxxxxx")).rejects.toThrow();
    } finally {
      await app.shutdown();
    }
  });
});
