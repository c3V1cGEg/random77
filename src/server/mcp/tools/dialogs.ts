import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DialogIdSchema } from "../../../shared/ids.js";
import type { ToolResult } from "../../../shared/tools.js";
import type { DialogRecord } from "../../browser/index.js";
import { defineTool, execute, ToolError, type ToolDeps } from "./runtime.js";
import { runArg } from "./common.js";

type Settled = { kind: "trigger"; result: ToolResult } | { kind: "dialog"; rec: DialogRecord } | { kind: "timeout" };

export function registerDialogTools(server: McpServer, deps: ToolDeps): void {
  const { app } = deps;

  defineTool(
    server,
    "browser_handle_dialog",
    "Accept or dismiss the pending JavaScript dialog with the exact dialog ID from DIALOG_PENDING. Returns the final result of the suspended triggering operation, or the next dialog if another one opened.",
    {
      run: runArg,
      dialogId: DialogIdSchema,
      action: z.enum(["accept", "dismiss"]),
      promptText: z.string().max(1000).optional().describe("Text for prompt() dialogs when accepting."),
    },
    async (a) => {
      const rec0 = app.dialogs.get(a.dialogId);
      return execute(deps, {
        tool: "browser_handle_dialog",
        kind: "dialog",
        ...(a.run ? { runId: a.run } : {}),
        ...(rec0 ? { sessionId: rec0.sessionId, pageId: rec0.pageId } : {}),
        timeoutMs: app.config.timeouts.actionMs * 2 + 5_000,
        run: async () => {
          const rec = app.dialogs.get(a.dialogId);
          const current = rec ? app.dialogs.current(rec.sessionId) : app.dialogs.current();
          if (!rec || current?.id !== rec.id)
            throw new ToolError(
              `dialog ${a.dialogId} is not the current pending dialog`,
              "ERROR",
              "STALE_DIALOG",
              current ? `The current dialog is ${current.id} (${current.type}) on ${current.sessionId}/${current.pageId}.` : "No dialog is pending; inspect the page.",
            );
          if (a.promptText !== undefined && rec.type !== "prompt") throw new ToolError("promptText is only valid for prompt dialogs", "ERROR", "INVALID_ARGS");
          // After a stop the page may only be released, not driven: accepting could commit an effect.
          if (a.action === "accept" && a.run && app.runs.store.has(a.run) && app.runs.store.get(a.run).lifecycle === "stopped")
            throw new ToolError("the run is stopped: the dialog can only be dismissed", "BLOCKED", "STOPPED", "Dismiss it with action \"dismiss\", or leave it to the human.", "STOPPED");
          rec.handling = true;

          let stopFollow = () => {};
          const followUp = new Promise<Settled>((resolve) => {
            stopFollow = app.dialogs.onOpened((d) => {
              if (d.sessionId === rec.sessionId) resolve({ kind: "dialog", rec: d });
            });
          });
          try {
            if (a.action === "accept") await rec.dialog.accept(a.promptText);
            else await rec.dialog.dismiss();
          } catch (e) {
            app.dialogs.resolve(rec.id);
            stopFollow();
            throw new ToolError(`dialog ${rec.id} could not be handled (it may have been closed manually): ${(e as Error).message.split("\n")[0]}`, "ERROR", "STALE_DIALOG", "Inspect the page with browser_snapshot.");
          }
          app.dialogs.resolve(rec.id);

          const trigger = rec.triggerOp ? app.suspendedOps.get(rec.triggerOp) : undefined;
          if (!trigger) {
            stopFollow();
            return { handled: rec.id, action: a.action };
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const settled = await Promise.race<Settled>([
            trigger.then((result) => ({ kind: "trigger", result }) as Settled),
            followUp,
            new Promise<Settled>((r) => (timer = setTimeout(() => r({ kind: "timeout" }), app.config.timeouts.actionMs))),
          ]);
          clearTimeout(timer);
          stopFollow();
          if (settled.kind === "trigger") app.suspendedOps.delete(rec.triggerOp!);
          return { handled: rec.id, action: a.action, triggerOp: rec.triggerOp, settled };
        },
        ok: (v) => {
          const base = { handled: v.handled, action: v.action };
          if (!("settled" in v) || !v.settled) return base;
          const st = v.settled;
          if (st.kind === "trigger") {
            const { op: _op, ...rest } = st.result;
            return { ...base, trigger: { op: v.triggerOp, ...rest } };
          }
          if (st.kind === "dialog")
            return { ...base, status: "DIALOG_PENDING", ...app.dialogs.toPayload(st.rec), hint: "Another dialog opened. Handle it with browser_handle_dialog; do not repeat the triggering action." };
          return { ...base, trigger: { op: v.triggerOp, status: "RUNNING" }, hint: "The triggering operation has not finished yet; inspect the page before further mutations." };
        },
        summary: (_v, st) => `${a.action} dialog ${a.dialogId}${rec0 ? ` (${rec0.type}: ${rec0.message.slice(0, 80)})` : ""}: ${st}`,
      });
    },
  );
}
