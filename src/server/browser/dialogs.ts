import type { Dialog } from "playwright";
import { ID_PREFIX, newId } from "../../shared/ids.js";
import type { PendingDialog } from "../../shared/tools.js";
import { redact, truncate } from "../security/index.js";

export type TriggerStatus = PendingDialog["triggerStatus"];

export interface DialogRecord {
  id: string;
  sessionId: string;
  pageId: string;
  type: PendingDialog["type"];
  message: string;
  defaultValue?: string;
  triggerOp?: string;
  openedAt: number;
  dialog: Dialog;
  /** Set while browser_handle_dialog answers it, so the close is not mistaken for a manual one. */
  handling?: boolean;
}

export interface ClosedDialog {
  rec: DialogRecord;
  /** True when it was accepted (OK), false when dismissed (Cancel, Escape, the close button). */
  accepted: boolean;
}

interface Watch {
  op: string;
  onDialog: (rec: DialogRecord) => void;
}

/**
 * Tracks JavaScript dialogs (§5). A listener on every page prevents Playwright's default
 * auto-dismissal; each dialog gets a stable ID and stays pending until handled through
 * browser_handle_dialog (or manually in the browser). The operation that triggered it is
 * suspended rather than holding the queue.
 */
export class DialogManager {
  private pending = new Map<string, DialogRecord>();
  private watches = new Map<string, Watch>();
  private listeners = new Set<(rec: DialogRecord) => void>();
  private triggerStatus = new Map<string, TriggerStatus>();
  private closedListeners = new Set<(c: ClosedDialog) => void>();

  constructor(private readonly log?: (msg: string) => void) {}

  /** Installed via the session manager's onPage hook, before any action on the page. */
  attach(sessionId: string, pageId: string, page: import("playwright").Page): void {
    page.on("dialog", (dialog) => this.onDialog(sessionId, pageId, dialog));
    // Playwright does not report a dialog that the human closed in Chrome. Chrome does, over CDP;
    // without this the session would stay blocked on a dialog that no longer exists.
    void (async () => {
      const cdp = await page.context().newCDPSession(page);
      cdp.on("Page.javascriptDialogClosed", (e: { result?: boolean }) => this.onClosedInBrowser(sessionId, pageId, e.result === true));
      await cdp.send("Page.enable");
    })().catch((e: unknown) => this.log?.(`dialog close watch unavailable for ${sessionId}/${pageId}: ${(e as Error).message.split("\n")[0]}`));
  }

  private onClosedInBrowser(sessionId: string, pageId: string, accepted: boolean): void {
    // Chrome shows one dialog per page at a time: the oldest pending one is the one that closed.
    const rec = this.list().find((d) => d.sessionId === sessionId && d.pageId === pageId);
    if (!rec || rec.handling) return;
    this.pending.delete(rec.id);
    this.log?.(`dialog ${rec.id} on ${sessionId}/${pageId} was closed in the browser (${accepted ? "accepted" : "dismissed"})`);
    for (const l of this.closedListeners) l({ rec, accepted });
  }

  /** Dialogs closed outside browser_handle_dialog, normally by the human in Chrome. */
  onClosedManually(listener: (c: ClosedDialog) => void): () => void {
    this.closedListeners.add(listener);
    return () => this.closedListeners.delete(listener);
  }

  private onDialog(sessionId: string, pageId: string, dialog: Dialog): void {
    const watch = this.watches.get(sessionId);
    const type = dialog.type() as DialogRecord["type"];
    const def = type === "prompt" ? dialog.defaultValue() : "";
    const rec: DialogRecord = {
      id: newId(ID_PREFIX.dialog),
      sessionId,
      pageId,
      type,
      message: truncate(redact(dialog.message()), 500),
      ...(def ? { defaultValue: truncate(redact(def), 200) } : {}),
      ...(watch ? { triggerOp: watch.op } : {}),
      openedAt: Date.now(),
      dialog,
    };
    this.pending.set(rec.id, rec);
    this.log?.(`dialog ${rec.id} (${type}) on ${sessionId}/${pageId}${watch ? ` during ${watch.op}` : " (unexpected)"}`);
    watch?.onDialog(rec);
    for (const l of this.listeners) l(rec);
  }

  /** While an operation runs on a session, dialogs from that session are attributed to it. */
  watch(sessionId: string, op: string, onDialog: (rec: DialogRecord) => void): () => void {
    const w = { op, onDialog };
    this.watches.set(sessionId, w);
    return () => {
      if (this.watches.get(sessionId) === w) this.watches.delete(sessionId);
    };
  }

  onOpened(listener: (rec: DialogRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setTriggerStatus(op: string, status: TriggerStatus): void {
    this.triggerStatus.set(op, status);
  }

  list(): DialogRecord[] {
    return [...this.pending.values()];
  }

  get(id: string): DialogRecord | undefined {
    return this.pending.get(id);
  }

  /** Pending dialogs of one session (oldest first). */
  forSession(sessionId: string): DialogRecord[] {
    return this.list().filter((d) => d.sessionId === sessionId);
  }

  current(sessionId?: string): DialogRecord | undefined {
    return (sessionId ? this.forSession(sessionId) : this.list())[0];
  }

  resolve(id: string): void {
    this.pending.delete(id);
  }

  /** Drops dialogs of closed pages/sessions or ones resolved manually by the human. */
  clear(sessionId: string, pageId?: string): void {
    for (const d of this.list()) if (d.sessionId === sessionId && (!pageId || d.pageId === pageId)) this.pending.delete(d.id);
  }

  toPayload(rec: DialogRecord): PendingDialog {
    return {
      dialog: rec.id,
      session: rec.sessionId,
      page: rec.pageId,
      type: rec.type,
      message: rec.message,
      ...(rec.defaultValue ? { defaultValue: rec.defaultValue } : {}),
      triggerOp: rec.triggerOp ?? "none",
      triggerStatus: rec.triggerOp ? (this.triggerStatus.get(rec.triggerOp) ?? "suspended") : "completed",
    };
  }
}
