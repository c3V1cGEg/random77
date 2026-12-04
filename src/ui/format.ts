export function fmtTime(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function fmtClock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString();
}

export function countsText(c: Record<string, number>): string {
  return ["PASS", "FAIL", "BLOCKED", "SKIPPED", "NOT_RUN"]
    .filter((k) => (c[k] ?? 0) > 0)
    .map((k) => `${c[k]} ${k.toLowerCase().replace("_", " ")}`)
    .join(", ") || "no cases";
}

/** Status keyword → CSS modifier (no colour-only meaning: the text is always shown too). */
export function tone(status: string | undefined): string {
  const s = (status ?? "").toUpperCase();
  if (/^(PASS|OK|APPROVED|COMPLETED|RUNNING|ACKNOWLEDGED|RECONCILED)/.test(s)) return "ok";
  if (/^(FAIL|DEFECT|ERROR|STOPPED)/.test(s)) return "bad";
  if (/^(BLOCKED|PAUSE|TIMEOUT|UNCERTAIN|INTERRUPTED|AWAITING|CHANGES|REPLAN|QUEUED|DELIVERED|DIALOG)/.test(s)) return "warn";
  return "neutral";
}
