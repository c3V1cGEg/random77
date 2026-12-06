import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Page } from "playwright";
import { z } from "zod";
import { RunIdSchema } from "../../../shared/ids.js";
import type { ScenarioTarget, Value } from "../../../shared/scenario.js";
import type { ToolResult } from "../../../shared/tools.js";
import { compactSnapshot, maskPasswordValues, type Target } from "../../browser/index.js";
import { LocatorResolver } from "../../replay/locator.js";
import { RepairError, type RepairProbe } from "../../replay/repairs.js";
import { redact, safeUrlForLog } from "../../security/index.js";
import { defineTool, ToolError, type ToolDeps } from "./runtime.js";

const SNAPSHOT_CHARS = 3000;
const PROBE_MS = 1500;
const REPAIR_HINT = "A human approves or rejects the repair on the replay's run page; an approved repair becomes a new approved scenario revision. Replay that revision to check it.";

async function guarded(fn: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof RepairError) throw new ToolError(e.message, "ERROR", e.code);
    throw e;
  }
}

/**
 * Adaptive replay (§7): Claude Code reads why a replayed step's target was not found and proposes a
 * new target. Proposing changes nothing: a human decides in the UI. There is no approve tool.
 */
export function registerRepairTools(server: McpServer, deps: ToolDeps): void {
  const { app } = deps;
  const resolver = new LocatorResolver();

  /** Runs a read-only page inspection in a session of the replay, if that session is still open. */
  async function inspect<T>(sessionId: string | undefined, fn: (page: Page) => Promise<T>): Promise<T | { unavailable: string }> {
    if (!sessionId || !app.sessions.has(sessionId)) return { unavailable: `session ${sessionId ?? "?"} is closed; open it on the page the step ran on to inspect it` };
    const outcome = await app.scheduler.submit<T>({
      id: `repair-inspect-${sessionId}-${Date.now()}`,
      kind: "observation",
      label: "replay_repair_inspect",
      sessionId,
      timeoutMs: app.config.timeouts.actionMs + PROBE_MS,
      admit: () => (app.dialogs.current(sessionId) ? { ok: false, reason: "DIALOG_PENDING" } : { ok: true }),
      run: async () => fn(app.sessions.page(sessionId).page),
    });
    if (outcome.status === "ok") return outcome.value;
    return { unavailable: outcome.status === "error" ? redact(outcome.error.message.split("\n")[0] ?? "error") : `inspection ${outcome.status}${outcome.status === "blocked" ? `: ${outcome.reason}` : ""}` };
  }

  /** Values in `within.hasText` the probe can know without running the replay again: literals, parameters and captured variables. */
  function probeValue(runId: string, v: Value): string | undefined {
    const replay = app.runs.store.get(runId).replay!;
    if ("literal" in v) return v.literal;
    if ("param" in v) return replay.params[v.param];
    if ("var" in v) return replay.vars?.[v.var]?.value;
    return undefined;
  }

  defineTool(
    server,
    "replay_failures",
    "Replayed steps whose target was not found: intent, failure, diagnostics, evidence, page snapshot.",
    { run: RunIdSchema },
    async (a) =>
      guarded(async () => {
        const f = app.repairs.failures(a.run);
        const snapshots = new Map<string, unknown>();
        for (const x of f.repairable) {
          const s = x.role ?? app.runs.store.get(a.run).sessions[0]?.sessionId;
          if (!s || snapshots.has(s)) continue;
          snapshots.set(
            s,
            await inspect(s, async (page) => {
              const text = compactSnapshot(await maskPasswordValues(page, await page.ariaSnapshot({ mode: "default", timeout: app.config.timeouts.actionMs })));
              return { url: safeUrlForLog(page.url()), snapshot: text.length > SNAPSHOT_CHARS ? `${text.slice(0, text.lastIndexOf("\n", SNAPSHOT_CHARS))}\n…` : text };
            }),
          );
        }
        const pending = app.repairs.list(a.run).filter((r) => r.state === "proposed").map((r) => ({ id: r.id, stepId: r.stepId }));
        return {
          status: "OK",
          scenario: f.scenarioId,
          revision: f.revision,
          repairable: f.repairable.map((x) => ({ ...x, session: x.role ?? [...snapshots.keys()][0] })),
          notRepairable: f.notRepairable,
          pages: Object.fromEntries(snapshots),
          ...(pending.length ? { pending } : {}),
          hint: "Propose a semantic target (role and name, label, test ID, text or placeholder, optionally within a container) with replay_propose_repair. Do not change what a check expects.",
        };
      }),
  );

  defineTool(
    server,
    "replay_propose_repair",
    "Propose a new target for a step from replay_failures. A human approves it.",
    {
      run: RunIdSchema,
      step: z.string().min(1).max(32),
      target: z.record(z.string(), z.unknown()).describe("Scenario target, no ref or nth"),
      rationale: z.string().min(1).max(1000),
    },
    async (a) =>
      guarded(async () => {
        // Validates before probing, so an invalid target never touches the page.
        app.repairs.check(a.run, a.step, a.target);
        const t = a.target as ScenarioTarget;
        const failure = app.repairs.failures(a.run).repairable.filter((x) => x.stepId === a.step).at(-1)!;
        let probe: RepairProbe | undefined;
        let target: Target | undefined;
        try {
          const { within, ref: _ref, ...own } = t;
          let note: string | undefined;
          const hasText = within?.hasText !== undefined ? probeValue(a.run, within.hasText) : undefined;
          if (within?.hasText !== undefined && hasText === undefined) note = "within.hasText could not be evaluated outside a replay";
          if (!note) target = { ...own, ...(within ? { within: { ...within, ...(hasText !== undefined ? { hasText } : {}) } } : {}) } as Target;
          const session = failure.role ?? app.runs.store.get(a.run).sessions[0]?.sessionId;
          if (target) {
            const r = await inspect(session, async (page) => {
              const res = await resolver.resolve(page, target!, { timeoutMs: PROBE_MS, visible: failure.op !== "wait" && failure.op !== "assert" });
              return res.ok ? { matches: 1, ok: true, url: safeUrlForLog(page.url()) } : { matches: res.diagnostics.matches, ok: false, url: safeUrlForLog(page.url()), note: res.message };
            });
            probe = "unavailable" in r ? { matches: 0, ok: false, note: r.unavailable } : r;
          } else probe = { matches: 0, ok: false, note: note! };
        } catch (e) {
          probe = { matches: 0, ok: false, note: redact(String((e as Error).message ?? e).split("\n")[0]!) };
        }
        const proposedBy = "Claude Code";
        const r = app.repairs.propose(a.run, { stepId: a.step, target: a.target, rationale: a.rationale, proposedBy, probe });
        return {
          status: "OK",
          repair: r.id,
          state: r.state,
          stepId: r.stepId,
          before: r.before,
          after: r.after,
          probe,
          ...(r.changesCheck ? { warning: "this step's target is what a check reads; the human sees that the repair changes what is checked" } : {}),
          hint: REPAIR_HINT,
        };
      }),
  );
}
