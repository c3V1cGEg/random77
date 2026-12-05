import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const files = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

describe("optional traces and video", () => {
  it("are off by default", async () => {
    const fx = await startFixtureServer();
    const app = await startTestApp();
    try {
      const c = await connectClient(app);
      await c.call("browser_open", { sessionId: "s", profileId: "default", url: `${fx.url}form.html` });
      await c.call("browser_close", { sessionId: "s" });
      const dir = app.runs.store.runDir(c.run);
      expect(files(path.join(dir, "traces"))).toEqual([]);
      expect(files(path.join(dir, "videos"))).toEqual([]);
      await c.close();
    } finally {
      await app.shutdown();
      await fx.close();
    }
  });

  it("store a trace per run and a video per page in the run folder, recorded as evidence", async () => {
    const fx = await startFixtureServer();
    const config = testConfig({ evidence: { traces: true, video: true } });
    const app = await startTestApp(config);
    try {
      const c = await connectClient(app);
      const opened = await c.call("browser_open", { sessionId: "s", profileId: "default", url: `${fx.url}form.html` });
      expect(opened, JSON.stringify(opened)).toMatchObject({ status: "OK" });
      expect((await c.call("browser_fill", { sessionId: "s", target: { label: "Name" }, value: "Ann" })).status).toBe("OK");

      // Finishing the run saves its part of the trace; the session stays open for the next run.
      expect((await c.call("test_run_finish", { run: c.run })).status).toBe("OK");
      const dir1 = app.runs.store.runDir(c.run);
      const t1 = files(path.join(dir1, "traces"));
      expect(t1).toEqual([expect.stringMatching(/^s.*\.zip$/)]);
      expect(fs.statSync(path.join(dir1, "traces", t1[0]!)).size).toBeGreaterThan(1000);
      // A zip archive.
      expect(fs.readFileSync(path.join(dir1, "traces", t1[0]!)).subarray(0, 2).toString()).toBe("PK");

      const { run: run2 } = await c.call("test_run_start", { name: "Second", suite: "tests", mode: "autonomous" });
      expect((await c.call("browser_open", { run: run2, sessionId: "s", profileId: "default" })).status).toBe("OK");
      expect((await c.call("browser_click", { run: run2, sessionId: "s", target: { role: "button", name: "Submit" } })).status).toBe("OK");
      expect((await c.call("browser_close", { run: run2, sessionId: "s" })).status).toBe("OK");
      const dir2 = app.runs.store.runDir(run2);
      expect(files(path.join(dir2, "traces"))).toHaveLength(1);
      const videos = files(path.join(dir2, "videos"));
      expect(videos.length).toBeGreaterThanOrEqual(1);
      expect(videos.every((v) => v.endsWith(".webm"))).toBe(true);
      expect(fs.statSync(path.join(dir2, "videos", videos[0]!)).size).toBeGreaterThan(0);

      const ev = app.runs.store.events(run2, { types: ["evidence"] });
      expect(ev.map((e) => e.evidence?.[0])).toEqual(expect.arrayContaining([`traces/${files(path.join(dir2, "traces"))[0]}`, `videos/${videos[0]}`]));
      // Videos are served to the UI; traces (full page snapshots and network data) are not.
      const cookie = `bt_ui=${encodeURIComponent(app.uiSecret)}`;
      const v = await fetch(`${app.url}api/runs/${run2}/files/videos/${videos[0]}`, { headers: { Cookie: cookie } });
      expect(v.status).toBe(200);
      expect(v.headers.get("content-type")).toBe("video/webm");
      expect((await fetch(`${app.url}api/runs/${run2}/files/traces/${files(path.join(dir2, "traces"))[0]}`, { headers: { Cookie: cookie } })).status).toBe(415);
      // Nothing is left in the temporary folder.
      expect(files(path.join(config.dataDir, "recordings"))).toEqual([]);
      await c.close();
    } finally {
      await app.shutdown();
      await fx.close();
    }
  });
});
