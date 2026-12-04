import type { Page } from "playwright";
import { redact, safeUrlForLog, truncate } from "../security/index.js";

export interface ConsoleEntry {
  seq: number;
  level: string;
  text: string;
  at?: string;
}

export interface NetworkEntry {
  seq: number;
  method: string;
  url: string;
  status?: number;
  failure?: string;
}

/** Bounded per-page console and network-error buffers, sanitized at capture time (§6, §8). */
export class PageEvidence {
  readonly console: ConsoleEntry[] = [];
  readonly network: NetworkEntry[] = [];
  private seq = 0;
  dropped = { console: 0, network: 0 };

  constructor(private readonly max: number) {}

  private push<T>(list: T[], item: T, kind: "console" | "network"): void {
    list.push(item);
    if (list.length > this.max) {
      list.shift();
      this.dropped[kind]++;
    }
  }

  attach(page: Page): void {
    page.on("console", (m) => {
      const loc = m.location();
      this.push(this.console, { seq: ++this.seq, level: m.type(), text: truncate(redact(m.text()), 500), ...(loc.url ? { at: `${safeUrlForLog(loc.url)}:${loc.lineNumber}` } : {}) }, "console");
    });
    page.on("pageerror", (e) => this.push(this.console, { seq: ++this.seq, level: "pageerror", text: truncate(redact(e.message), 500) }, "console"));
    page.on("requestfailed", (r) => this.push(this.network, { seq: ++this.seq, method: r.method(), url: safeUrlForLog(r.url()), failure: truncate(r.failure()?.errorText ?? "failed", 200) }, "network"));
    page.on("response", (r) => {
      if (r.status() >= 400) this.push(this.network, { seq: ++this.seq, method: r.request().method(), url: safeUrlForLog(r.url()), status: r.status() }, "network");
    });
  }
}

export class EvidenceRegistry {
  private pages = new Map<string, PageEvidence>();
  constructor(private readonly max: number) {}

  attach(sessionId: string, pageId: string, page: Page): void {
    const ev = new PageEvidence(this.max);
    ev.attach(page);
    this.pages.set(`${sessionId}/${pageId}`, ev);
  }

  get(sessionId: string, pageId: string): PageEvidence | undefined {
    return this.pages.get(`${sessionId}/${pageId}`);
  }
}
