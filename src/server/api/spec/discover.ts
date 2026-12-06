import type { APIRequestContext, BrowserContext, LaunchOptions, Page } from "playwright";
import { chromium } from "playwright";
import { isUrlAllowed, PolicyError, safeUrlForLog } from "../../security/policy.js";
import { loadSpec, parseSpecText, SpecError, type LoadedSpec } from "./loader.js";

/**
 * Finds the raw OpenAPI link behind a URL (plan 004 §4.1). A URL that returns a spec document is the
 * raw link. A Swagger UI page is opened in a background page; the link under the title and the
 * entries of the definition selector are read from the page, and each link is downloaded. There is
 * no guessing of paths and no reading of Swagger UI scripts. Every URL must match
 * `policy.allowedDomains`.
 */

export interface FetchedText {
  status: number;
  contentType?: string;
  text: string;
  /** The URL after redirects. */
  url: string;
}

/** A GET that applies the URL policy to every redirect hop. */
export type PolicyFetch = (url: string) => Promise<FetchedText>;

export interface SwaggerLink {
  name?: string;
  url: string;
}

/** Opens a Swagger UI page in the background and returns the raw links it shows. */
export type SwaggerReader = (url: string) => Promise<{ links: SwaggerLink[]; title?: string }>;

export interface DiscoverDeps {
  allowedDomains: readonly string[];
  fetch: PolicyFetch;
  readSwagger: SwaggerReader;
  maxChars?: number;
}

export interface DiscoveredSpec {
  /** The group name from the selector, or the spec title. */
  name: string;
  url: string;
  spec?: LoadedSpec;
  error?: { code: string; message: string };
}

export interface DiscoverResult {
  /** "raw": the URL was the spec itself; "swagger-ui": the links were read from the page. */
  kind: "raw" | "swagger-ui";
  specs: DiscoveredSpec[];
}

export class DiscoverError extends Error {
  constructor(
    message: string,
    readonly code: "NO_SPEC_LINK" | "FETCH_FAILED" | "POLICY",
  ) {
    super(message);
    this.name = "DiscoverError";
  }
}

const MAX_REDIRECTS = 5;

function looksLikeSpec(text: string, maxChars?: number): boolean {
  try {
    const doc = parseSpecText(text, maxChars);
    return !!doc && typeof doc === "object" && !Array.isArray(doc) && ("openapi" in doc || "swagger" in doc);
  } catch {
    return false;
  }
}

function looksLikeHtml(f: FetchedText): boolean {
  return /html/i.test(f.contentType ?? "") || /^\s*<(!doctype|html)/i.test(f.text);
}

async function loadFrom(link: SwaggerLink, text: string, deps: DiscoverDeps): Promise<DiscoveredSpec> {
  try {
    const spec = await loadSpec(text, {
      sourceUrl: link.url,
      allowedDomains: deps.allowedDomains,
      fetchText: async (u) => {
        const f = await deps.fetch(u);
        if (f.status >= 400) throw new SpecError(`reference ${safeUrlForLog(u)} returned HTTP ${f.status}`, "REF_NOT_FOUND");
        return f.text;
      },
      ...(deps.maxChars ? { maxChars: deps.maxChars } : {}),
    });
    return { name: link.name ?? spec.title ?? "api", url: link.url, spec };
  } catch (e) {
    const code = e instanceof SpecError ? e.code : e instanceof PolicyError ? "POLICY" : "FETCH_FAILED";
    return { name: link.name ?? "api", url: link.url, error: { code, message: (e as Error).message } };
  }
}

export async function discoverSpecs(url: string, deps: DiscoverDeps): Promise<DiscoverResult> {
  if (!isUrlAllowed(url, deps.allowedDomains) || url === "about:blank") throw new DiscoverError(`URL not allowed by policy.allowedDomains: ${safeUrlForLog(url)}`, "POLICY");
  let first: FetchedText;
  try {
    first = await deps.fetch(url);
  } catch (e) {
    if (e instanceof PolicyError) throw new DiscoverError(e.message, "POLICY");
    throw new DiscoverError(`could not read ${safeUrlForLog(url)}: ${(e as Error).message}`, "FETCH_FAILED");
  }
  if (first.status < 400 && !looksLikeHtml(first) && looksLikeSpec(first.text, deps.maxChars)) {
    return { kind: "raw", specs: [await loadFrom({ url: first.url }, first.text, deps)] };
  }
  if (first.status >= 400 && first.status !== 401 && first.status !== 403) throw new DiscoverError(`${safeUrlForLog(url)} returned HTTP ${first.status}`, "FETCH_FAILED");

  const page = await deps.readSwagger(url);
  const seen = new Set<string>();
  const links = page.links.filter((l) => (seen.has(l.url) ? false : (seen.add(l.url), true)));
  if (!links.length) throw new DiscoverError("no OpenAPI link found on this page; give the raw link", "NO_SPEC_LINK");
  const specs: DiscoveredSpec[] = [];
  for (const link of links) {
    if (!isUrlAllowed(link.url, deps.allowedDomains)) {
      specs.push({ name: link.name ?? "api", url: safeUrlForLog(link.url), error: { code: "POLICY", message: `URL not allowed by policy.allowedDomains: ${safeUrlForLog(link.url)}` } });
      continue;
    }
    try {
      const f = await deps.fetch(link.url);
      if (f.status >= 400) {
        specs.push({ name: link.name ?? "api", url: link.url, error: { code: "FETCH_FAILED", message: `HTTP ${f.status}` } });
        continue;
      }
      specs.push(await loadFrom({ ...link, url: f.url }, f.text, deps));
    } catch (e) {
      specs.push({ name: link.name ?? "api", url: link.url, error: { code: e instanceof PolicyError ? "POLICY" : "FETCH_FAILED", message: (e as Error).message } });
    }
  }
  return { kind: "swagger-ui", specs };
}

/** A GET through a Playwright request context; redirects are followed by hand, with the policy per hop. */
export function policyFetch(request: APIRequestContext, allowedDomains: readonly string[], timeoutMs: number, maxBytes = 20_000_000): PolicyFetch {
  return async (url) => {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isUrlAllowed(current, allowedDomains) || current === "about:blank") throw new PolicyError(`URL not allowed by policy.allowedDomains: ${safeUrlForLog(current)}`);
      const res = await request.get(current, { maxRedirects: 0, timeout: timeoutMs, headers: { accept: "application/json, application/yaml, text/yaml, text/html;q=0.5, */*;q=0.1" } });
      const loc = res.headers()["location"];
      if (res.status() >= 300 && res.status() < 400 && loc) {
        current = new URL(loc, current).toString();
        await res.dispose();
        continue;
      }
      const body = await res.body();
      await res.dispose();
      if (body.length > maxBytes) throw new SpecError(`the document is larger than ${maxBytes} bytes`, "TOO_LARGE");
      return { status: res.status(), contentType: res.headers()["content-type"], text: body.toString("utf8"), url: current };
    }
    throw new Error(`more than ${MAX_REDIRECTS} redirects`);
  };
}

/**
 * Reads the raw links from a Swagger UI page: the link under the title (`.info a.link`), the
 * entries of the definition selector, and the URL field of the top bar. Requests to hosts that are
 * not allowed are aborted.
 */
export async function readSwaggerLinks(page: Page, url: string, allowedDomains: readonly string[], timeoutMs: number): Promise<{ links: SwaggerLink[]; title?: string }> {
  await page.route("**/*", (route) => {
    const u = route.request().url();
    if (/^(data|blob):/i.test(u) || isUrlAllowed(u, allowedDomains)) return route.continue();
    return route.abort("blockedbyclient");
  });
  await page.goto(url, { timeout: timeoutMs, waitUntil: "domcontentloaded" });
  await page
    .waitForSelector(".swagger-ui .info a.link[href], .swagger-ui .topbar select option, .swagger-ui .info .title", { timeout: timeoutMs })
    .catch(() => undefined);
  const base = page.url();
  const abs = (v: string) => new URL(v, base).toString();
  const found: { links: SwaggerLink[]; title?: string } = { links: [] };
  for (const o of await page.locator(".swagger-ui .topbar select option, select#select option").all()) {
    const value = await o.getAttribute("value", { timeout: 1000 });
    const name = ((await o.textContent({ timeout: 1000 })) ?? "").trim();
    if (value) found.links.push(name ? { name, url: abs(value) } : { url: abs(value) });
  }
  for (const a of await page.locator(".swagger-ui .info a.link[href]").all()) {
    const href = await a.getAttribute("href", { timeout: 1000 });
    if (href) found.links.push({ url: abs(href) });
  }
  const input = page.locator(".swagger-ui .topbar input.download-url-input").first();
  if (await input.count()) {
    const v = await input.inputValue({ timeout: 1000 }).catch(() => "");
    if (v) found.links.push({ url: abs(v) });
  }
  const titleEl = page.locator(".swagger-ui .info .title").first();
  if (await titleEl.count()) {
    // The title holds the version in child elements; take the first text line.
    const t = ((await titleEl.innerText({ timeout: 1000 }).catch(() => "")) ?? "").split(/\r?\n/)[0]!.trim();
    const version = titleEl.locator(".version").first();
    const v = (await version.count()) ? ((await version.innerText({ timeout: 1000 }).catch(() => "")) ?? "").trim() : "";
    const title = v && t.endsWith(v) ? t.slice(0, -v.length).trim() : t;
    if (title) found.title = title;
  }
  // Names from the selector win over the same URL from the title link.
  const named = new Map<string, SwaggerLink>();
  for (const l of found.links) if (!named.has(l.url) || (l.name && !named.get(l.url)!.name)) named.set(l.url, l.name ? { name: l.name, url: l.url } : { url: l.url });
  return { links: [...named.values()], ...(found.title ? { title: found.title } : {}) };
}

/** A Swagger reader in a temporary headless context with no stored data, or in a given context (a signed-in session). */
export function swaggerReader(allowedDomains: readonly string[], timeoutMs: number, opts: { context?: BrowserContext; launch?: LaunchOptions } = {}): SwaggerReader {
  const { context } = opts;
  return async (url) => {
    if (context) {
      const page = await context.newPage();
      try {
        return await readSwaggerLinks(page, url, allowedDomains, timeoutMs);
      } finally {
        await page.close().catch(() => {});
      }
    }
    const browser = await chromium.launch({ ...opts.launch, headless: true });
    try {
      const ctx = await browser.newContext();
      return await readSwaggerLinks(await ctx.newPage(), url, allowedDomains, timeoutMs);
    } finally {
      await browser.close().catch(() => {});
    }
  };
}
