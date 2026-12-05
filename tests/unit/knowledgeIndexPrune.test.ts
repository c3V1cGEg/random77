import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneIndexes } from "../../src/server/knowledge/service.js";

describe("index cache", () => {
  let dir = "";
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("keeps the newest index files and other files", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-index-"));
    const now = Date.now() / 1000;
    for (let i = 0; i < 5; i++) {
      const f = path.join(dir, `index-${String(i).repeat(40)}.json`);
      fs.writeFileSync(f, "{}");
      fs.utimesSync(f, now - 100 + i, now - 100 + i);
    }
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    pruneIndexes(dir, 3);
    expect(fs.readdirSync(dir).sort()).toEqual([`index-${"2".repeat(40)}.json`, `index-${"3".repeat(40)}.json`, `index-${"4".repeat(40)}.json`, "notes.txt"]);
  });
});
