import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";

describe("run lists over HTTP", () => {
  let app: App;
  let c: TestClient;
  let suiteId = "";
  const get = async (p: string) => (await fetch(`${app.url}api/${p}`)).json();
  beforeAll(async () => {
    app = await startTestApp();
    c = await connectClient(app, { run: false });
    for (let i = 0; i < 3; i++) {
      const r = await c.call("test_run_start", { name: `Run ${i}`, suite: "Paging", mode: "autonomous" });
      suiteId = app.runs.store.get(r.run).suiteId;
      await c.call("test_run_detach", { run: r.run });
    }
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
  });

  it("pages /api/runs with limit and offset", async () => {
    const all = await get("runs");
    expect(all.total).toBe(3);
    expect(all.runs).toHaveLength(3);
    expect(all.nextOffset).toBeUndefined();
    const first = await get("runs?limit=2");
    expect(first).toMatchObject({ total: 3, nextOffset: 2 });
    expect(first.runs).toHaveLength(2);
    const rest = await get("runs?limit=2&offset=2");
    expect(rest.runs.map((r: { id: string }) => r.id)).toEqual([all.runs[2].id]);
    expect(rest.nextOffset).toBeUndefined();
    expect((await get("runs?limit=x&offset=-4")).runs).toHaveLength(3);
  });

  it("limits the runs of a suite and gives the total", async () => {
    const s = await get(`suites/${suiteId}?limit=1`);
    expect(s.total).toBe(3);
    expect(s.runs).toHaveLength(1);
  });
});
