import express, { type Router } from "express";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

export interface McpEndpointOptions {
  /** Creates a fresh McpServer (with tools registered) for each MCP client session. */
  createServer: (clientSessionId: () => string | undefined) => McpServer;
  onClientConnected?: (clientSessionId: string) => void;
  onClientClosed?: (clientSessionId: string) => void;
  log?: (msg: string) => void;
}

export interface McpEndpoint {
  router: Router;
  clientCount(): number;
  closeAll(): Promise<void>;
}

/**
 * Stateful Streamable HTTP MCP endpoint. MCP client sessions are transport identities only: they are
 * independent of browser session IDs and test run IDs, and connecting or disconnecting never starts
 * or stops the application, UI or browsers.
 */
export function createMcpEndpoint(opts: McpEndpointOptions): McpEndpoint {
  const transports = new Map<string, { transport: StreamableHTTPServerTransport; server: McpServer }>();
  const router = express.Router();
  router.use(express.json({ limit: "1mb" }));

  router.post("/", async (req, res) => {
    const sid = req.headers["mcp-session-id"];
    let entry = typeof sid === "string" ? transports.get(sid) : undefined;
    if (!entry) {
      if (sid !== undefined || !isInitializeRequest(req.body)) {
        res.status(sid !== undefined ? 404 : 400).json({ jsonrpc: "2.0", error: { code: -32000, message: sid !== undefined ? "Unknown MCP session; reinitialize" : "Initialization required" }, id: null });
        return;
      }
      let currentId: string | undefined;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          currentId = id;
          transports.set(id, { transport, server });
          opts.onClientConnected?.(id);
        },
      });
      transport.onclose = () => {
        if (currentId && transports.delete(currentId)) opts.onClientClosed?.(currentId);
      };
      const server = opts.createServer(() => currentId);
      await server.connect(transport);
      entry = { transport, server };
    }
    await entry.transport.handleRequest(req, res, req.body);
  });

  const sessionRequest = async (req: express.Request, res: express.Response) => {
    const sid = req.headers["mcp-session-id"];
    const entry = typeof sid === "string" ? transports.get(sid) : undefined;
    if (!entry) {
      res.status(404).json({ jsonrpc: "2.0", error: { code: -32000, message: "Unknown MCP session" }, id: null });
      return;
    }
    await entry.transport.handleRequest(req, res);
  };
  router.get("/", sessionRequest);
  router.delete("/", sessionRequest);

  return {
    router,
    clientCount: () => transports.size,
    closeAll: async () => {
      for (const { transport, server } of [...transports.values()]) {
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      }
      transports.clear();
    },
  };
}
