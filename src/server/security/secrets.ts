/**
 * Values of secrets a replay resolved from the environment (RD7). They are scrubbed from every text
 * that goes through `redact()` and from every persisted event line, for the life of the process.
 * Values are kept only in memory and never written anywhere.
 */
const secretValues = new Set<string>();

/** Shortest value that can be scrubbed without destroying ordinary text. */
export const MIN_SECRET_LENGTH = 4;
export const SECRET_PLACEHOLDER = "[REDACTED_SECRET]";

export function registerSecretValue(value: string): void {
  if (value.length < MIN_SECRET_LENGTH) throw new Error(`secret values shorter than ${MIN_SECRET_LENGTH} characters cannot be redacted reliably`);
  secretValues.add(value);
  // The JSON-escaped form, as it appears inside persisted JSON lines.
  const escaped = JSON.stringify(value).slice(1, -1);
  if (escaped !== value) secretValues.add(escaped);
}

export function scrubSecrets(text: string): string {
  if (!secretValues.size || !text) return text;
  let out = text;
  for (const v of [...secretValues].sort((a, b) => b.length - a.length)) if (out.includes(v)) out = out.split(v).join(SECRET_PLACEHOLDER);
  return out;
}

/**
 * The last check before a tool result reaches the agent (plan 004 §6.6, 5). A registered value found
 * here is a defect of a filter earlier on: it is replaced, counted and reported without the value.
 */
let leaks = 0;
const leakListeners = new Set<(where: string) => void>();

export function scrubOutgoing(text: string, where: string): string {
  const out = scrubSecrets(text);
  if (out !== text) {
    leaks++;
    for (const l of leakListeners) l(where);
  }
  return out;
}

export function leaksBlocked(): number {
  return leaks;
}

export function onLeakBlocked(listener: (where: string) => void): () => void {
  leakListeners.add(listener);
  return () => leakListeners.delete(listener);
}

/** For tests. */
export function clearSecretValues(): void {
  secretValues.clear();
}
