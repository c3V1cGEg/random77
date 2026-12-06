import type { Page } from "playwright";

const MASK = "••••";

/** Current values of `input[type=password]` in every frame of the page. Frames that cannot be read are skipped. */
async function passwordValues(page: Page): Promise<string[]> {
  const out = new Set<string>();
  for (const frame of page.frames()) {
    const values = await frame
      .locator("input[type=password]")
      .evaluateAll((els) => els.map((e) => (e as unknown as { value: string }).value))
      .catch(() => [] as string[]);
    for (const v of values) if (v) out.add(v);
  }
  return [...out];
}

function unquote(s: string): string {
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s;
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replaceAll("''", "'");
  return s;
}

/**
 * Plan 004 §6.8: an aria snapshot shows the value of a textbox, also of a password field. The value of
 * each password field is replaced with a mask on its textbox line, and longer values also anywhere else.
 */
export async function maskPasswordValues(page: Page, snapshot: string): Promise<string> {
  const values = await passwordValues(page);
  if (!values.length) return snapshot;
  const set = new Set(values);
  let text = snapshot.replace(/^(\s*- textbox\b[^\n]*?: )(.+)$/gm, (m, head: string, value: string) => (set.has(unquote(value.trim())) || set.has(value.trim()) ? `${head}${MASK}` : m));
  for (const v of values) if (v.length >= 6) text = text.replaceAll(v, MASK).replaceAll(JSON.stringify(v).slice(1, -1), MASK);
  return text;
}
