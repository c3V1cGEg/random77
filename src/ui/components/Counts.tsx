import { tone } from "../format.js";

const ORDER = ["PASS", "FAIL", "BLOCKED", "SKIPPED", "NOT_RUN"];

/** Case results as coloured badges with their words (colour is never the only signal); zero counts are left out. */
export function Counts({ counts }: { counts: Record<string, number> }) {
  const shown = ORDER.filter((k) => (counts[k] ?? 0) > 0);
  if (!shown.length) return <span className="muted">no cases</span>;
  return (
    <span className="counts">
      {shown.map((k) => (
        <span key={k} className={`badge ${tone(k)}`}>
          {counts[k]} {k.toLowerCase().replace("_", " ")}
        </span>
      ))}
    </span>
  );
}
