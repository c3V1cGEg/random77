import type { Page } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppConfig } from "./config/index.js";
import { BrowserSessionManager, DialogManager, EvidenceRegistry, RefRegistry, type BrowserSession, type RecordingFile, type TrackedPage, type WindowFocusManager } from "./browser/index.js";
import { OperationScheduler } from "./execution/index.js";
import { findCheckTarget } from "./api/auth/check.js";
import { createApiRouter, startHttpServer, type RunningHttpServer } from "./http/index.js";
import { createMcpEndpoint, type McpEndpoint } from "./mcp/endpoint.js";
import { SERVER_INSTRUCTIONS } from "./mcp/instructions.js";
import { registerTools } from "./mcp/tools/index.js";
import type { RunBinding } from "./mcp/tools/runtime.js";
import { RunManager } from "./runs/index.js";
import { ScenarioRepository } from "./replay/repository.js";
import { applyToolsets } from "./mcp/toolsets.js";
import { ReplayRepairs } from "./replay/repairs.js";
import { ReplayEngine } from "./replay/engine.js";
import type { PendingDialog, ToolResult } from "../shared/tools.js";
import { leaksBlocked, onLeakBlocked, truncate } from "./security/index.js";
import { KnowledgeService } from "./knowledge/service.js";
import { ApiService } from "./api/service.js";
import { Vault } from "./api/auth/vault.js";
import { AuthService } from "./api/auth/service.js";

export const APP_VERSION = "0.1.0";

export interface AppOptions {
  config: AppConfig;
  uiDir: string;
  resourcesDir: string;
  /** Response limit for get_testing_skill bundles (default DEFAULT_MAX_BUNDLE_BYTES). */
  maxSkillBundleBytes?: number;
  /** How long an MCP client may be without its event stream before it counts as disconnected. */
  mcpDisconnectGraceMs?: number;
  log?: (msg: string) => void;
  /** Native window focus adapter (default: none, page-level activation only). */
  focus?: WindowFocusManager;
}

/**
 * The single, independently running local application: MCP endpoint, local API, bundled UI,
 * browser sessions and run state in one Node.js process (§2). Only shutdown() performs final cleanup.
 */
export class App {
  readonly config: AppConfig;
  readonly scheduler: OperationScheduler;
  readonly sessions: BrowserSessionManager;
  http?: RunningHttpServer;
  mcp?: McpEndpoint;
  private stopping?: Promise<void>;
  runBinding: RunBinding;
  readonly runs: RunManager;
  readonly scenarios: ScenarioRepository;
  readonly replays: ReplayEngine;
  readonly repairs: ReplayRepairs;
  readonly evidence: EvidenceRegistry;
  readonly dialogs: DialogManager;
  readonly knowledge: KnowledgeService;
  readonly api: ApiService;
  /** Credentials and sealed variables, in memory only (plan 004 §6.1). */
  readonly vault = new Vault();
  /** Auth definitions and the `env` way (plan 004 §6.2, §6.3). */
  readonly auths: AuthService;
  private unsubscribeLeaks: () => void = () => {};
  /** Final results of dialog-suspended operations, keyed by operation ID. */
  readonly suspendedOps = new Map<string, Promise<ToolResult>>();
  readonly refs = new RefRegistry();
  /** Per-page listeners installed before any action (refs, evidence, dialogs). */
  readonly pageHooks: ((session: BrowserSession, tracked: TrackedPage) => void)[] = [];
  readonly log: (msg: string) => void;

  constructor(readonly opts: AppOptions) {
    this.config = opts.config;
    this.log = opts.log ?? ((m) => process.stderr.write(`[browser-testing] ${m}\n`));
    this.scheduler = new OperationScheduler({
      log: this.log,
      onStuck: async (spec) => {
        // Controlled recovery: an operation that never settled leaves its session unreliable.
        if (spec.sessionId && this.sessions.has(spec.sessionId)) {
          await this.sessions.close(spec.sessionId);
          this.recordSessionEvent(spec.sessionId, `session ${spec.sessionId} was closed by recovery: operation ${spec.id} (${spec.label}) did not settle; reopen it with browser_open`);
        }
      },
    });
    this.runs = new RunManager(this.config.artifactRoot, {
      log: this.log,
      leaseMs: this.config.timeouts.attachmentLeaseMs,
      settleInFlight: (runId) => this.settleRunOperations(runId),
      suspendedInFlight: (runId) => (this.scheduler.suspendedRunId === runId ? 1 : 0),
      invalidateRefs: (ids) => {
        for (const id of ids) this.refs.invalidateSession(id);
      },
      // Read (and hash-checked) when a replay's report is generated.
      replayScenario: (id, revision) => this.scenarios.read(id, revision).scenario,
    });
    this.runs.load();
    this.scenarios = new ScenarioRepository(this.config.artifactRoot);
    const sc = this.scenarios.load();
    if (sc.skipped.length) this.log(`scenarios skipped (unreadable scenario.json): ${sc.skipped.join(", ")}`);
    this.runBinding = this.runs;
    this.replays = new ReplayEngine(this);
    this.replays.recover();
    this.repairs = new ReplayRepairs(this.runs, this.scenarios);
    this.evidence = new EvidenceRegistry(this.config.evidence.maxLogEntries);
    this.dialogs = new DialogManager(this.log);
    this.knowledge = new KnowledgeService(this.config.knowledge, this.config.dataDir, this.log);
    // A leak blocked at the last check is a filter defect: logged without the value (plan 004 §6.6, 5).
    this.unsubscribeLeaks = onLeakBlocked((where) => this.log(`LEAK_BLOCKED: a registered secret value was removed from the result of ${where}; total ${leaksBlocked()}`));
    this.api = new ApiService(this.config, (runId, refs) => {
      if (this.runs.store.has(runId)) this.runs.store.update(runId, (r) => void (r.apiSpecs = refs));
    });
    for (const r of this.runs.store.listRuns()) if (r.apiSpecs?.length) this.api.restoreRun(r.id, r.apiSpecs);
    this.runs.onEnded((runId) => this.vault.endRun(runId));
    this.auths = new AuthService(() => this.config, this.vault, process.env, this.log);
    this.pageHooks.push((session, tracked) => this.dialogs.attach(session.sessionId, tracked.pageId, tracked.page));
    // Dialogs nobody's operation triggered, and dialogs the human closed in Chrome, go on the timeline
    // of the runs using that session (triggered ones are recorded by the operation itself).
    this.dialogs.onOpened((rec) => {
      if (rec.triggerOp) return;
      for (const runId of this.runsUsingSession(rec.sessionId))
        this.runs.recordEvent(runId, {
          type: "dialog.opened",
          actor: "server",
          summary: truncate(`unexpected ${rec.type} dialog ${rec.id}: ${rec.message}`, 500),
          sessionId: rec.sessionId,
          pageId: rec.pageId,
          data: { dialogId: rec.id, dialogType: rec.type },
        });
    });
    this.dialogs.onClosedManually(({ rec, accepted }) => {
      for (const runId of this.runsUsingSession(rec.sessionId))
        this.runs.recordEvent(runId, {
          type: "dialog.resolved",
          actor: "human",
          summary: truncate(`${rec.type} dialog ${rec.id} was ${accepted ? "accepted" : "dismissed"} in the browser`, 500),
          sessionId: rec.sessionId,
          pageId: rec.pageId,
          ...(rec.triggerOp ? { operationId: rec.triggerOp } : {}),
          data: { dialogId: rec.id, dialogType: rec.type, accepted },
        });
    });
    this.pageHooks.push((session, tracked) => this.evidence.attach(session.sessionId, tracked.pageId, tracked.page));
    this.pageHooks.push((session, tracked) => {
      tracked.page.on("framenavigated", (frame) => {
        if (frame === tracked.page.mainFrame()) this.refs.invalidate(session.sessionId, tracked.pageId);
      });
    });
    this.sessions = new BrowserSessionManager(this.config, {
      log: this.log,
      ...(opts.focus ? { focus: opts.focus } : {}),
      onPage: (session, tracked) => {
        for (const h of this.pageHooks) h(session, tracked);
      },
      onRecordings: (sessionId, files) => this.storeRecordings(sessionId, files),
      onPageClosed: (sessionId, pageId) => {
        this.refs.invalidate(sessionId, pageId);
        this.dialogs.clear(sessionId, pageId);
      },
      onSessionClosed: (sessionId, reason) => {
        this.refs.invalidateSession(sessionId);
        this.dialogs.clear(sessionId);
        if (reason === "browser_closed" && !this.stopping)
          this.recordSessionEvent(sessionId, `the browser of session ${sessionId} closed outside the server (window closed or crashed); reopen it with browser_open`);
      },
    });
  }

  createMcpServer(clientSessionId: () => string | undefined): McpServer {
    const server = new McpServer({ name: "browser-testing", version: APP_VERSION }, { instructions: SERVER_INSTRUCTIONS });
    const done = applyToolsets(server, this.config.mcp.toolsets);
    registerTools(server, { app: this, clientSessionId });
    done();
    return server;
  }

  /** Waits (bounded) until no admitted operation of `runId` is active in the scheduler. */
  async settleRunOperations(runId: string): Promise<void> {
    const deadline = Date.now() + this.config.timeouts.operationMs + 35_000;
    while (this.scheduler.activeOperation?.runId === runId && Date.now() < deadline) {
      await Promise.race([this.scheduler.whenIdle(), new Promise((r) => setTimeout(r, 50))]);
    }
  }

  get url(): string {
    if (!this.http) throw new Error("app not started");
    return this.http.url;
  }

  get mcpUrl(): string {
    return `${this.url}mcp`;
  }

  async start(): Promise<void> {
    this.runs.startSweeper();
    this.mcp = createMcpEndpoint({
      createServer: (id) => this.createMcpServer(id),
      ...(this.opts.mcpDisconnectGraceMs !== undefined ? { disconnectGraceMs: this.opts.mcpDisconnectGraceMs } : {}),
      onClientConnected: (id) => this.log(`MCP client connected (${id.slice(0, 8)})`),
      onClientClosed: (id) => {
        this.log(`MCP client disconnected (${id.slice(0, 8)})`);
        void this.runs.clientGone(id);
      },
      log: this.log,
    });
    this.http = await startHttpServer({
      host: this.config.server.host,
      port: this.config.server.port,
      uiDir: this.opts.uiDir,
      mcpRouter: this.mcp.router,
      apiRouter: createApiRouter({
        runs: this.runs,
        knowledge: this.knowledge,
        scenarios: this.scenarios,
        executing: (runId) => this.scheduler.activeOperation?.runId === runId || this.runs.gate(runId).snapshot().inFlight > 0,
        pendingDialog: (runId) => this.pendingDialog(runId),
        preflight: (input) => this.replays.preflight(input),
        replays: this.replays,
        repairs: this.repairs,
        auths: {
          service: this.auths,
          checkTarget: (def) => findCheckTarget(this.api, def, this.config.policy.allowedDomains),
          send: async (url, headers, operation) => {
            const r = await this.api.client.send({ method: "GET", url, headers, operationName: operation });
            return { status: r.status, body: r.body.toString("utf8") };
          },
        },
      }),
      log: this.log,
    });
  }

  /** The oldest dialog pending on one of a run's sessions, as reported to agents and the UI. */
  pendingDialog(runId: string): PendingDialog | undefined {
    if (!this.runs.store.has(runId)) return undefined;
    const sessions = new Set(this.runs.store.get(runId).sessions.map((s) => s.sessionId));
    const d = this.dialogs.list().find((x) => sessions.has(x.sessionId));
    return d ? this.dialogs.toPayload(d) : undefined;
  }

  /**
   * Controlled recovery after an operation timed out with its input already sent: when the page no
   * longer answers a trivial script within a second, the session is closed so that later operations
   * fail fast instead of each running into the same timeout. Runs inside the operation queue.
   */
  async recoverIfUnresponsive(sessionId: string, pageId: string | undefined, operation: string): Promise<void> {
    let page: Page;
    try {
      page = this.sessions.page(sessionId, pageId).page;
    } catch {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const alive = await Promise.race([
      page.evaluate(() => 1).then(() => true, () => true),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(false), 1000))),
    ]);
    clearTimeout(timer);
    if (alive) return;
    this.log(`session ${sessionId}: page stopped responding after ${operation}; closing the session`);
    await this.sessions.close(sessionId).catch((e: unknown) => this.log(`recovery close of ${sessionId} failed: ${(e as Error).message}`));
    this.recordSessionEvent(sessionId, `session ${sessionId} was closed by recovery: its page stopped responding after operation ${operation}; reopen it with browser_open`);
  }

  private recordSessionEvent(sessionId: string, summary: string): void {
    for (const runId of this.runsUsingSession(sessionId)) this.runs.recordEvent(runId, { type: "session.closed", actor: "server", summary: truncate(summary, 500), sessionId });
  }

  /**
   * Moves finished trace and video files of a session into the run that used it: the run given,
   * else the unfinished run using the session, else the latest run that used it. Records one
   * evidence event per file.
   */
  private storeRecordings(sessionId: string, files: RecordingFile[], runId?: string): void {
    const using = (r: { sessions: { sessionId: string }[] }) => r.sessions.some((x) => x.sessionId === sessionId);
    const target =
      runId ??
      this.runsUsingSession(sessionId).at(-1) ??
      this.runs.store
        .listRuns()
        .filter(using)
        .sort((a, b) => (a.endedAt ?? a.startedAt).localeCompare(b.endedAt ?? b.startedAt))
        .at(-1)?.id;
    for (const f of files) {
      if (!target) {
        fs.rmSync(f.file, { force: true });
        continue;
      }
      try {
        const ext = path.extname(f.file).slice(1);
        const { file, rel } = this.runs.store.artifactPath(target, f.kind, sessionId, ext);
        fs.renameSync(f.file, file);
        this.runs.recordEvent(target, {
          type: "evidence",
          actor: "server",
          sessionId,
          summary: f.kind === "traces" ? `Playwright trace of session ${sessionId}: ${rel} (open with npx playwright show-trace)` : `video of session ${sessionId}: ${rel}`,
          evidence: [rel],
        });
      } catch (e) {
        this.log(`recording ${f.file} could not be stored: ${(e as Error).message}`);
      }
    }
    // Each session's videos have their own temporary folder; remove it once empty.
    for (const f of files)
      if (f.kind === "videos")
        try {
          fs.rmdirSync(path.dirname(f.file));
        } catch {
          // not empty (another page's video is still being written) or already gone
        }
  }

  /** Saves the trace recorded so far for every open session of the run (before it finishes). */
  async saveRecordings(runId: string): Promise<void> {
    if (!this.config.evidence.traces) return;
    const rec = this.runs.store.get(runId);
    for (const { sessionId } of rec.sessions) {
      const s = this.sessions.has(sessionId) ? this.sessions.get(sessionId) : undefined;
      if (!s || s.status === "closed" || !s.tracing) continue;
      const trace = await this.sessions.flushTrace(sessionId);
      if (trace) this.storeRecordings(sessionId, [trace], runId);
    }
  }

  private runsUsingSession(sessionId: string): string[] {
    return this.runs.store
      .listRuns()
      .filter((r) => (r.lifecycle === "active" || r.lifecycle === "stopped") && r.sessions.some((x) => x.sessionId === sessionId))
      .map((r) => r.id);
  }

  /** Explicit application shutdown: reject new work, settle operations, close browsers, stop HTTP. */
  shutdown(): Promise<void> {
    this.stopping ??= (async () => {
      this.runs.stopSweeper();
      this.replays.cancelAll();
      await this.scheduler.shutdown(this.config.timeouts.operationMs);
      await this.sessions.shutdown();
      await this.api.dispose();
      this.vault.clear();
      this.unsubscribeLeaks();
      await this.mcp?.closeAll();
      await this.http?.close();
    })();
    return this.stopping;
  }
}

export function defaultDirs(packageRoot: string): { uiDir: string; resourcesDir: string } {
  return { uiDir: path.join(packageRoot, "dist/ui"), resourcesDir: path.join(packageRoot, "resources") };
}
