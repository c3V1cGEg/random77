import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, request, type APIRequestContext, type Browser } from "playwright";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";
import { testBrowserOptions } from "../helpers/browser.js";
import { discoverSpecs, policyFetch, readSwaggerLinks, type DiscoverDeps } from "../../src/server/api/spec/discover.js";

describe("spec discovery from Swagger UI", () => {
  let fx: FixtureServer;
  let browser: Browser;
  let req: APIRequestContext;
  const allowed = ["127.0.0.1"];
  let deps: DiscoverDeps;

  beforeAll(async () => {
    fx = await startFixtureServer();
    browser = await chromium.launch(testBrowserOptions());
    req = await request.newContext();
    deps = {
      allowedDomains: allowed,
      fetch: policyFetch(req, allowed, 5000),
      readSwagger: async (url) => {
        const ctx = await browser.newContext();
        try {
          return await readSwaggerLinks(await ctx.newPage(), url, allowed, 3000);
        } finally {
          await ctx.close();
        }
      },
    };
  });
  afterAll(async () => {
    await req.dispose();
    await browser.close();
    await fx.close();
  });

  it("uses a raw link as it is", async () => {
    const r = await discoverSpecs(`${fx.url}swagger/orders.json`, deps);
    expect(r.kind).toBe("raw");
    expect(r.specs).toHaveLength(1);
    expect(r.specs[0]).toMatchObject({ name: "Orders API", url: `${fx.url}swagger/orders.json` });
    expect(r.specs[0]!.spec!.version).toBe("1.0.0");
  });

  it("reads the link under the title", async () => {
    const r = await discoverSpecs(`${fx.url}swagger/one.html`, deps);
    expect(r.kind).toBe("swagger-ui");
    expect(r.specs.map((s) => [s.name, s.url])).toEqual([["Orders API", `${fx.url}swagger/orders.json`]]);
  });

  it("reads every entry of the definition selector and refuses a host that is not allowed", async () => {
    const r = await discoverSpecs(`${fx.url}swagger/multi.html`, deps);
    expect(r.specs.map((s) => s.name)).toEqual(["Orders", "Users", "Other"]);
    expect(r.specs[1]!.spec!.format).toBe("swagger-2.0");
    expect(r.specs[2]!.error!.code).toBe("POLICY");
    expect(r.specs[2]!.spec).toBeUndefined();
  });

  it("waits for a page that renders late", async () => {
    const r = await discoverSpecs(`${fx.url}swagger/late.html`, deps);
    expect(r.specs.map((s) => s.url)).toEqual([`${fx.url}swagger/users.json`]);
  });

  it("gives an error for a page without a raw link", async () => {
    await expect(discoverSpecs(`${fx.url}swagger/none.html`, { ...deps, readSwagger: (u) => readSwaggerLinksQuick(u) })).rejects.toMatchObject({ code: "NO_SPEC_LINK" });
  });

  it("refuses a URL that is not allowed and a redirect to a host that is not allowed", async () => {
    await expect(discoverSpecs("https://evil.example/swagger", deps)).rejects.toMatchObject({ code: "POLICY" });
    await expect(discoverSpecs(`${fx.url}redirect?to=${encodeURIComponent("https://evil.example/x.json")}`, deps)).rejects.toMatchObject({ code: "POLICY" });
  });

  async function readSwaggerLinksQuick(url: string) {
    const ctx = await browser.newContext();
    try {
      return await readSwaggerLinks(await ctx.newPage(), url, allowed, 500);
    } finally {
      await ctx.close();
    }
  }
});
