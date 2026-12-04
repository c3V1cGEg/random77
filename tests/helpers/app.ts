import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { App } from "../../src/server/app.js";
import type { AppConfig } from "../../src/server/config/index.js";
import { testConfig } from "./config.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

export async function startTestApp(config: AppConfig = testConfig()): Promise<App> {
  const app = new App({ config, uiDir: path.join(ROOT, "dist/ui"), resourcesDir: path.join(ROOT, "resources"), log: () => {} });
  await app.start();
  return app;
}

export interface TestClient {
  client: Client;
  transport: StreamableHTTPClientTransport;
  /** Calls a tool and parses its compact JSON text result. */
  call(name: string, args?: Record<string, unknown>): Promise<Record<string, any>>;
  close(): Promise<void>;
}

export async function connectClient(app: App, token = app.mcpToken): Promise<TestClient> {
  const transport = new StreamableHTTPClientTransport(new URL(app.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
      const content = r.content as { type: string; text: string }[];
      const text = content.find((c) => c.type === "text")?.text ?? "{}";
      try {
        return JSON.parse(text);
      } catch {
        return { status: "ERROR", raw: text, isError: r.isError };
      }
    },
    async close() {
      await transport.terminateSession().catch(() => {});
      await client.close();
    },
  };
}
