import type { Locator, Page } from "playwright";
import { z } from "zod";
import { ElementRefSchema } from "../../shared/ids.js";
import { rawRef } from "./refs.js";

const ARIA_ROLES = [
  "alert", "alertdialog", "button", "checkbox", "cell", "columnheader", "combobox", "dialog", "grid", "gridcell", "heading", "img", "link", "list", "listbox", "listitem", "main", "menu", "menubar", "menuitem", "menuitemcheckbox", "menuitemradio", "navigation", "option", "progressbar", "radio", "radiogroup", "region", "row", "rowheader", "scrollbar", "searchbox", "separator", "slider", "spinbutton", "status", "switch", "tab", "table", "tablist", "tabpanel", "textbox", "toolbar", "tooltip", "tree", "treeitem", "banner", "contentinfo", "form", "article", "group", "paragraph", "complementary", "search", "figure", "term", "definition", "rowgroup", "timer", "log", "marquee", "note", "math", "document", "application", "feed",
] as const;
const ROLE_SET: ReadonlySet<string> = new Set(ARIA_ROLES);
type AriaRole = (typeof ARIA_ROLES)[number];
export const isAriaRole = (r: string): boolean => ROLE_SET.has(r);

/**
 * Element target. Prefer role+name, label or testId; `ref` comes from the latest browser_snapshot of
 * the same session/page. Exactly one strategy per target; no CSS/XPath or script selectors.
 */
export const TargetSchema = z
  .object({
    ref: ElementRefSchema.optional().describe("Element ref from the latest snapshot of this session/page."),
    // A validated string, not an enum: the 70-role list would be repeated in every tool schema.
    role: z
      .string()
      .refine((r) => ROLE_SET.has(r), { message: "unknown ARIA role" })
      .optional()
      .describe("ARIA role, e.g. button, link, textbox, checkbox, combobox, heading, row, cell, dialog, alert."),
    name: z.string().max(200).optional().describe("Accessible name (with role)."),
    label: z.string().max(200).optional(),
    testId: z.string().max(200).optional(),
    text: z.string().max(200).optional(),
    placeholder: z.string().max(200).optional(),
    exact: z.boolean().optional(),
    nth: z.number().int().min(0).max(100).optional().describe("Pick the nth match (0-based) when several elements match."),
  })
  .strict()
  .refine((t) => [t.ref, t.role, t.label, t.testId, t.text, t.placeholder].filter((x) => x !== undefined).length === 1, {
    message: "give exactly one of ref, role(+name), label, testId, text, placeholder",
  })
  .refine((t) => t.name === undefined || t.role !== undefined, { message: "name requires role" });
export type Target = z.infer<typeof TargetSchema>;

export function describeTarget(t: Target): string {
  if (t.ref) return t.ref;
  if (t.role) return `${t.role}${t.name !== undefined ? ` "${t.name}"` : ""}`;
  if (t.label !== undefined) return `label "${t.label}"`;
  if (t.testId !== undefined) return `testId "${t.testId}"`;
  if (t.text !== undefined) return `text "${t.text}"`;
  return `placeholder "${t.placeholder}"`;
}

export function buildLocator(page: Page, t: Target): Locator {
  const exact = t.exact !== undefined ? { exact: t.exact } : {};
  let loc: Locator;
  if (t.ref) loc = page.locator(`aria-ref=${rawRef(t.ref)}`);
  else if (t.role) loc = page.getByRole(t.role as AriaRole, { ...(t.name !== undefined ? { name: t.name } : {}), ...exact });
  else if (t.label !== undefined) loc = page.getByLabel(t.label, exact);
  else if (t.testId !== undefined) loc = page.getByTestId(t.testId);
  else if (t.text !== undefined) loc = page.getByText(t.text, exact);
  else loc = page.getByPlaceholder(t.placeholder!, exact);
  return t.nth !== undefined ? loc.nth(t.nth) : loc;
}
