import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { App, type AppOptions } from "../../src/server/app.js";
import type { AppConfig } from "../../src/server/config/index.js";
import { TOOLSET_NAMES } from "../../src/server/mcp/toolsets.js";
import { testConfig } from "./config.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

export async function startTestApp(config: AppConfig = testConfig(), extra: Partial<AppOptions> = {}): Promise<App> {
  const app = new App({ config, uiDir: path.join(ROOT, "dist/ui"), resourcesDir: path.join(ROOT, "resources"), log: () => {}, ...extra });
  await app.start();
  return app;
}

export interface TestClient {
  /** Run injected into browser_* calls that do not pass one (browser tools require a run). */
  run: string;
  client: Client;
  transport: StreamableHTTPClientTransport;
  /** Calls a tool and parses its compact JSON text result. */
  call(name: string, args?: Record<string, unknown>): Promise<Record<string, any>>;
  close(): Promise<void>;
}

/**
 * Connects an MCP client. Tests exercise every tool, so all optional toolsets are enabled unless
 * `toolsets: false` asks for what an agent sees at first (the core only).
 */
export async function connectClient(app: App, opts: { run?: string | false; toolsets?: false } = {}): Promise<TestClient> {
  const transport = new StreamableHTTPClientTransport(new URL(app.mcpUrl));
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(transport);
  if (opts.toolsets !== false) await client.callTool({ name: "tools_enable", arguments: { toolsets: TOOLSET_NAMES } });
  const parse = (r: Awaited<ReturnType<Client["callTool"]>>): Record<string, any> => {
    const text = (r.content as { type: string; text: string }[]).find((c) => c.type === "text")?.text ?? "{}";
    return JSON.parse(text);
  };
  // Browser tools require an attached run: start one for this client unless given (attached with takeover).
  const run: string =
    opts.run === false
      ? ""
      : opts.run
    ? (await client.callTool({ name: "test_run_attach", arguments: { run: opts.run, takeover: true } }), opts.run)
    : parse(await client.callTool({ name: "test_run_start", arguments: { name: "test default run", suite: "tests", mode: "autonomous" } })).run;
  return {
    run,
    client,
    transport,
    async call(name, args = {}) {
      if (run && name.startsWith("browser_") && !("run" in args)) args = { ...args, run };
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
