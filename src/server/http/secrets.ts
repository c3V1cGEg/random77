import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/** Stable per-installation MCP bearer token (decision D2), stored with mode 0600 in the data dir. */
export function loadOrCreateMcpToken(dataDir: string, envToken = process.env.BROWSER_TESTING_MCP_TOKEN): { token: string; file: string } {
  const file = path.join(dataDir, "mcp-token");
  if (envToken && envToken.length >= 16) return { token: envToken, file };
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) {
    const t = fs.readFileSync(file, "utf8").trim();
    if (t.length >= 16) return { token: t, file };
  }
  const token = randomToken();
  fs.writeFileSync(file, token + "\n", { mode: 0o600 });
  return { token, file };
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
