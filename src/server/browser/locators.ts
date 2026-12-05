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

const STRATEGY = (t: { ref?: unknown; role?: unknown; label?: unknown; testId?: unknown; text?: unknown; placeholder?: unknown }) =>
  [t.ref, t.role, t.label, t.testId, t.text, t.placeholder].filter((x) => x !== undefined).length === 1;

const roleField = z
  .string()
  .refine((r) => ROLE_SET.has(r), { message: "unknown ARIA role" })
  .optional();

/**
 * Container of a target, e.g. the `row` that contains an order ID: role(+name), label or test ID;
 * `hasText` keeps only containers whose text includes it. No refs, positions or free text.
 */
export const ContainerSchema = z
  .object({
    role: roleField,
    name: z.string().max(200).optional(),
    label: z.string().max(200).optional(),
    testId: z.string().max(200).optional(),
    hasText: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine(STRATEGY, { message: "within: give exactly one of role(+name), label, testId" })
  .refine((t) => t.name === undefined || t.role !== undefined, { message: "within: name requires role" });
export type Container = z.infer<typeof ContainerSchema>;

/**
 * Element target. Prefer role+name, label or testId; `ref` comes from the latest browser_snapshot of
 * the same session/page. Exactly one strategy per target; no CSS/XPath or script selectors.
 */
export const TargetSchema = z
  .object({
    ref: ElementRefSchema.optional(),
    // A validated string, not an enum: the 70-role list would be repeated in every tool schema.
    role: roleField,
    name: z.string().max(200).optional(),
    label: z.string().max(200).optional(),
    testId: z.string().max(200).optional(),
    text: z.string().max(200).optional(),
    placeholder: z.string().max(200).optional(),
    exact: z.boolean().optional(),
    nth: z.number().int().min(0).max(100).optional(),
    within: ContainerSchema.optional(),
  })
  .strict()
  .refine(STRATEGY, {
    message: "give exactly one of ref, role(+name), label, testId, text, placeholder",
  })
  .refine((t) => t.name === undefined || t.role !== undefined, { message: "name requires role" })
  .refine((t) => !(t.ref && t.within), { message: "a ref already names one element; within is not allowed with it" })
  // Listed to the model as one short line instead of the full object schema, which repeats in every
  // tool that takes a target (see compactSchema). The server still validates the full schema.
  .meta({
    listAs: {
      type: "object",
      description: "{role,name?}|{label}|{testId}|{text}|{placeholder}|{ref}; optional exact, nth (0-based), within {role,name?|label|testId,hasText?}",
    },
  });
export type Target = z.infer<typeof TargetSchema>;

function describeOne(t: Omit<Target, "within" | "nth"> | Container): string {
  if ("ref" in t && t.ref) return t.ref;
  if (t.role) return `${t.role}${t.name !== undefined ? ` "${t.name}"` : ""}`;
  if (t.label !== undefined) return `label "${t.label}"`;
  if (t.testId !== undefined) return `testId "${t.testId}"`;
  if ("text" in t && t.text !== undefined) return `text "${t.text}"`;
  return `placeholder "${(t as Target).placeholder}"`;
}

export function describeTarget(t: Target): string {
  const own = describeOne(t);
  if (!t.within) return own;
  return `${own} in ${describeOne(t.within)}${t.within.hasText !== undefined ? ` with "${t.within.hasText}"` : ""}`;
}

type Root = Page | Locator;

function locate(root: Root, t: Omit<Target, "within" | "nth" | "ref"> | Container): Locator {
  const exact = "exact" in t && t.exact !== undefined ? { exact: t.exact } : {};
  if (t.role) return root.getByRole(t.role as AriaRole, { ...(t.name !== undefined ? { name: t.name } : {}), ...exact });
  if (t.label !== undefined) return root.getByLabel(t.label, exact);
  if (t.testId !== undefined) return root.getByTestId(t.testId);
  if ("text" in t && t.text !== undefined) return root.getByText(t.text, exact);
  return root.getByPlaceholder((t as Target).placeholder!, exact);
}

/** Locator of a container; it may match several elements (the target inside must still be unique). */
export function containerLocator(page: Page, c: Container): Locator {
  const loc = locate(page, c);
  return c.hasText !== undefined ? loc.filter({ hasText: c.hasText }) : loc;
}

export function buildLocator(page: Page, t: Target): Locator {
  let loc: Locator;
  if (t.ref) loc = page.locator(`aria-ref=${rawRef(t.ref)}`);
  else loc = locate(t.within ? containerLocator(page, t.within) : page, t);
  return t.nth !== undefined ? loc.nth(t.nth) : loc;
}
