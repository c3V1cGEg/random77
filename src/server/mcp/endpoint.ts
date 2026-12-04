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
  /**
   * A client that drops its event stream (GET) and sends nothing for this long is treated as gone,
   * as if it had sent DELETE. Clients such as Claude Code keep the stream open for the whole
   * session and exit without DELETE; a brief network drop is covered by their automatic reconnect.
   */
  disconnectGraceMs?: number;
}

interface Entry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  openStreams: number;
  goneTimer?: NodeJS.Timeout;
  goneAt?: number;
}

export interface McpEndpoint {
  router: Router;
  clientCount(): number;
  /** Milliseconds until a client that dropped its event stream is treated as gone; undefined if it is not. */
  releasingIn(clientSessionId: string): number | undefined;
  closeAll(): Promise<void>;
}

/**
 * Stateful Streamable HTTP MCP endpoint. MCP client sessions are transport identities only: they are
 * independent of browser session IDs and test run IDs, and connecting or disconnecting never starts
 * or stops the application, UI or browsers.
 */
export function createMcpEndpoint(opts: McpEndpointOptions): McpEndpoint {
  const transports = new Map<string, Entry>();
  const grace = opts.disconnectGraceMs ?? 15_000;
  /** Any request on a session proves the client is still there. */
  const seen = (entry: Entry) => {
    clearTimeout(entry.goneTimer);
    entry.goneTimer = undefined;
    entry.goneAt = undefined;
  };
  const router = express.Router();
  router.use(express.json({ limit: "1mb" }));

  router.post("/", async (req, res) => {
    const sid = req.headers["mcp-session-id"];
    let entry = typeof sid === "string" ? transports.get(sid) : undefined;
    if (entry) seen(entry);
    if (!entry) {
      if (sid !== undefined || !isInitializeRequest(req.body)) {
        res.status(sid !== undefined ? 404 : 400).json({ jsonrpc: "2.0", error: { code: -32000, message: sid !== undefined ? "Unknown MCP session; reinitialize" : "Initialization required" }, id: null });
        return;
      }
      let currentId: string | undefined;
      let created: Entry | undefined;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          currentId = id;
          transports.set(id, created!);
          opts.onClientConnected?.(id);
        },
      });
      transport.onclose = () => {
        if (created) seen(created);
        if (currentId && transports.delete(currentId)) opts.onClientClosed?.(currentId);
      };
      const server = opts.createServer(() => currentId);
      created = { transport, server, openStreams: 0 };
      await server.connect(transport);
      entry = created;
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
    seen(entry);
    if (req.method === "GET") {
      const e = entry;
      e.openStreams++;
      res.on("close", () => {
        e.openStreams--;
        if (e.openStreams > 0 || !transports.has(String(sid))) return;
        clearTimeout(e.goneTimer);
        e.goneAt = Date.now() + grace;
        e.goneTimer = setTimeout(() => {
          opts.log?.(`MCP client ${String(sid).slice(0, 8)} dropped its event stream and went quiet; closing its session`);
          void e.transport.close().catch(() => {});
          void e.server.close().catch(() => {});
        }, grace);
        e.goneTimer.unref();
      });
    }
    await entry.transport.handleRequest(req, res);
  };
  router.get("/", sessionRequest);
  router.delete("/", sessionRequest);

  return {
    router,
    clientCount: () => transports.size,
    releasingIn: (id) => {
      const at = transports.get(id)?.goneAt;
      return at === undefined ? undefined : Math.max(0, at - Date.now());
    },
    closeAll: async () => {
      for (const { transport, server, goneTimer } of [...transports.values()]) {
        clearTimeout(goneTimer);
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      }
      transports.clear();
    },
  };
}
