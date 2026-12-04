import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const APP_NAME = "browser-testing-mcp";
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function main(): Promise<void> {
  const app = express();
  app.use(express.static(path.join(PACKAGE_ROOT, "dist/ui")));
  const server = app.listen(Number(process.env.PORT ?? 47821), "127.0.0.1", () => {
    const addr = server.address();
    if (addr && typeof addr === "object") process.stderr.write(`UI: http://127.0.0.1:${addr.port}/\n`);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  void main();
}
