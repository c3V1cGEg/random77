import { SCENARIO_SCHEMA_VERSION, ScenarioSchema, type Scenario, type ScenarioTarget, type Step, type Value } from "../../shared/scenario.js";
import { isAriaRole } from "../browser/index.js";
import { compilePattern } from "../mcp/tools/capture.js";
import { redact } from "../security/index.js";

export type ScenarioIssueCode =
  | "SCHEMA"
  | "VERSION"
  | "UNKNOWN_OP"
  | "DUPLICATE_ID"
  | "UNKNOWN_ROLE"
  | "REF_TARGET"
  | "BAD_TARGET"
  | "POSITIONAL"
  | "MISSING_FIELD"
  | "UNDECLARED_PARAM"
  | "UNDECLARED_VAR"
  | "VAR_BEFORE_CAPTURE"
  | "VAR_SCOPE"
  | "CLEANUP_NOT_OWNED"
  | "LITERAL_SECRET"
  | "UNSAFE_URL"
  | "BAD_PATTERN"
  | "BAD_KEY"
  | "BAD_DIALOG";

export interface ScenarioIssue {
  path: string;
  code: ScenarioIssueCode;
  message: string;
}

/** On failure, `scenario` is present when the document is structurally valid and only whole-document rules failed. */
export type ValidationResult = { ok: true; scenario: Scenario } | { ok: false; issues: ScenarioIssue[]; scenario?: Scenario };

/** Issues a draft can never be saved with: they would put unsafe content on disk. The rest become gaps. */
export const BLOCKING_ISSUES: ReadonlySet<ScenarioIssueCode> = new Set(["SCHEMA", "VERSION", "UNKNOWN_OP", "LITERAL_SECRET", "UNSAFE_URL", "BAD_KEY", "BAD_PATTERN"]);

/** One migration per old schema version, each producing the next version. None exist yet. */
const MIGRATIONS: Record<number, (doc: Record<string, unknown>) => Record<string, unknown>> = {};

/** Brings an older scenario document to the current schema version; refuses newer or unknown versions. */
export function migrateScenario(raw: unknown): { doc?: Record<string, unknown>; issue?: ScenarioIssue } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { issue: { path: "", code: "SCHEMA", message: "a scenario is a JSON object" } };
  let doc = raw as Record<string, unknown>;
  const raw0 = doc.schemaVersion;
  if (typeof raw0 !== "number" || !Number.isInteger(raw0) || raw0 < 1) return { issue: { path: "schemaVersion", code: "VERSION", message: "schemaVersion must be a positive integer" } };
  let v: number = raw0;
  if (v > SCENARIO_SCHEMA_VERSION) return { issue: { path: "schemaVersion", code: "VERSION", message: `schemaVersion ${v} is newer than this server supports (${SCENARIO_SCHEMA_VERSION})` } };
  while (v < SCENARIO_SCHEMA_VERSION) {
    const m = MIGRATIONS[v];
    if (!m) return { issue: { path: "schemaVersion", code: "VERSION", message: `no migration from schemaVersion ${v}` } };
    doc = m(doc);
    v = doc.schemaVersion as number;
  }
  return { doc };
}

const KEY = /^[A-Za-z0-9+_\-\s]+$|^.$/;
const SAFE_SCHEMES = new Set(["http:", "https:"]);
const NEEDS_EXPECTED = new Set(["text", "exactText", "value", "count", "url", "title"]);
const PAGE_CHECKS = new Set(["url", "title"]);

/**
 * Validates a scenario document: schema, then the rules of RD2–RD10 that need the whole document.
 * Order matters for variables: steps run case by case, then cleanup.
 */
export function validateScenario(raw: unknown): ValidationResult {
  const m = migrateScenario(raw);
  if (m.issue) return { ok: false, issues: [m.issue] };
  const parsed = ScenarioSchema.safeParse(m.doc);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        code: i.code === "invalid_union" && (i as { discriminator?: string }).discriminator === "op" ? "UNKNOWN_OP" : "SCHEMA",
        message: i.message,
      })),
    };
  }
  const sc = parsed.data;
  const issues: ScenarioIssue[] = [];
  const add = (path: string, code: ScenarioIssueCode, message: string) => issues.push({ path, code, message });

  const secretText = (path: string, s: string | undefined) => {
    if (s !== undefined && redact(s) !== s) add(path, "LITERAL_SECRET", "looks like a credential; use a {secret} value or a checkpoint");
  };

  // Header ------------------------------------------------------------------------------------
  sc.environment.origins.forEach((o, i) => {
    if (!SAFE_SCHEMES.has(new URL(o).protocol)) add(`environment.origins.${i}`, "UNSAFE_URL", "only http and https origins");
  });
  secretText("description", sc.description);
  const roles = new Set<string>();
  sc.roles.forEach((r, i) => {
    if (roles.has(r.id)) add(`roles.${i}.id`, "DUPLICATE_ID", `role ${r.id} is declared twice`);
    roles.add(r.id);
  });
  const params = new Set<string>();
  sc.params.forEach((p, i) => {
    if (params.has(p.name)) add(`params.${i}.name`, "DUPLICATE_ID", `parameter ${p.name} is declared twice`);
    params.add(p.name);
    secretText(`params.${i}.default`, p.default);
  });
  const declaredVars = new Map(sc.variables.map((v) => [v.name, v.type]));
  const varDecl = new Map(sc.variables.map((v) => [v.name, v]));
  const defaultRole = sc.roles[0]?.id ?? "";

  // Steps -------------------------------------------------------------------------------------
  /** Variables captured so far, with the role that captured them. */
  const captured = new Map<string, string>();
  let role = defaultRole;
  const stepIds = new Set<string>();
  const caseIds = new Set<string>();

  const checkValue = (path: string, v: Value) => {
    if ("literal" in v) secretText(path, v.literal);
    else if ("param" in v) {
      if (!params.has(v.param)) add(path, "UNDECLARED_PARAM", `parameter ${v.param} is not declared`);
    } else if ("var" in v) {
      if (!declaredVars.has(v.var)) add(path, "UNDECLARED_VAR", `variable ${v.var} is not declared`);
      else if (!captured.has(v.var))
        add(path, "VAR_BEFORE_CAPTURE", `variable ${v.var} is used before a step captures it${varDecl.get(v.var)!.scope === "case" ? " in this case (it is case-scoped)" : ""}`);
      else if (captured.get(v.var) !== role && !varDecl.get(v.var)!.shared)
        add(path, "VAR_SCOPE", `variable ${v.var} was captured by role ${captured.get(v.var)}; declare it shared to use it in role ${role}`);
    } else if ("concat" in v) v.concat.forEach((p, i) => checkValue(`${path}.concat.${i}`, p));
  };

  const checkUrl = (path: string, v: Value) => {
    checkValue(path, v);
    // The scheme must be fixed in the scenario: a literal, or a concatenation that starts with one.
    const head = "literal" in v ? v.literal : "concat" in v && v.concat[0] && "literal" in v.concat[0] ? v.concat[0].literal : undefined;
    if (head === undefined) {
      if (!("param" in v)) add(path, "UNSAFE_URL", "a URL must be a literal, a parameter, or start with a literal");
      return;
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(head.trim())?.[1]?.toLowerCase();
    if (!scheme || !SAFE_SCHEMES.has(`${scheme}:`)) add(path, "UNSAFE_URL", "only absolute http and https URLs");
  };

  const strategies = (t: { role?: unknown; label?: unknown; testId?: unknown; text?: unknown; placeholder?: unknown }) =>
    [t.role, t.label, t.testId, t.text, t.placeholder].filter((x) => x !== undefined).length;

  const checkTarget = (path: string, t: ScenarioTarget, confirmed: boolean | undefined) => {
    if (t.ref !== undefined) {
      add(path, "REF_TARGET", "a snapshot ref cannot be replayed; use role and name, label, test ID, text or placeholder");
      return;
    }
    if (strategies(t) !== 1) add(path, "BAD_TARGET", "give exactly one of role(+name), label, testId, text, placeholder");
    if (t.role !== undefined && !isAriaRole(t.role)) add(`${path}.role`, "BAD_TARGET", `unknown ARIA role ${t.role}`);
    if (t.name !== undefined && t.role === undefined) add(`${path}.name`, "BAD_TARGET", "name requires role");
    if (t.nth !== undefined && !confirmed) add(`${path}.nth`, "POSITIONAL", "positional target; use within, or have a human confirm the step");
    for (const k of ["name", "label", "text", "placeholder"] as const) secretText(`${path}.${k}`, t[k]);
    if (t.within) {
      const w = t.within;
      if (strategies(w) !== 1) add(`${path}.within`, "BAD_TARGET", "within: give exactly one of role(+name), label, testId");
      if (w.role !== undefined && !isAriaRole(w.role)) add(`${path}.within.role`, "BAD_TARGET", `unknown ARIA role ${w.role}`);
      if (w.name !== undefined && w.role === undefined) add(`${path}.within.name`, "BAD_TARGET", "name requires role");
      if (w.hasText) checkValue(`${path}.within.hasText`, w.hasText);
    }
  };

  const checkStep = (path: string, s: Step) => {
    if (stepIds.has(s.id)) add(`${path}.id`, "DUPLICATE_ID", `step ${s.id} appears twice`);
    stepIds.add(s.id);
    role = s.role ?? defaultRole;
    if (s.role !== undefined && !roles.has(s.role)) add(`${path}.role`, "UNKNOWN_ROLE", `role ${s.role} is not declared`);
    secretText(`${path}.note`, s.note);
    switch (s.op) {
      case "navigate":
        checkUrl(`${path}.url`, s.url);
        break;
      case "click":
        checkTarget(`${path}.target`, s.target, s.confirmed);
        break;
      case "fill":
        checkTarget(`${path}.target`, s.target, s.confirmed);
        checkValue(`${path}.value`, s.value);
        break;
      case "select":
        checkTarget(`${path}.target`, s.target, s.confirmed);
        s.values.forEach((v, i) => checkValue(`${path}.values.${i}`, v));
        break;
      case "press":
        if (!KEY.test(s.key)) add(`${path}.key`, "BAD_KEY", "not a key or chord");
        if (s.target) checkTarget(`${path}.target`, s.target, s.confirmed);
        break;
      case "wait":
      case "assert":
        if (!PAGE_CHECKS.has(s.check) && !s.target) add(`${path}.target`, "MISSING_FIELD", `check ${s.check} needs a target`);
        if (s.target) checkTarget(`${path}.target`, s.target, s.confirmed);
        if (NEEDS_EXPECTED.has(s.check) && s.expected === undefined) add(`${path}.expected`, "MISSING_FIELD", `check ${s.check} needs expected`);
        if (s.expected !== undefined && typeof s.expected !== "number") checkValue(`${path}.expected`, s.expected);
        break;
      case "capture":
        if (s.source !== "url" && !s.target) add(`${path}.target`, "MISSING_FIELD", `source ${s.source} needs a target`);
        if (s.target) checkTarget(`${path}.target`, s.target, s.confirmed);
        if (s.pattern !== undefined) {
          try {
            compilePattern(s.pattern);
          } catch (e) {
            add(`${path}.pattern`, "BAD_PATTERN", (e as Error).message);
          }
        }
        if (!declaredVars.has(s.name)) add(`${path}.name`, "UNDECLARED_VAR", `variable ${s.name} is not declared`);
        else if (declaredVars.get(s.name) !== s.type) add(`${path}.type`, "UNDECLARED_VAR", `variable ${s.name} is declared as ${declaredVars.get(s.name)}`);
        // A capture of an already captured variable replaces it, also its owning role.
        captured.set(s.name, role);
        break;
      case "switch_session":
        if (s.role === undefined) add(`${path}.role`, "MISSING_FIELD", "switch_session needs a role");
        break;
      case "checkpoint":
        secretText(`${path}.instruction`, s.instruction);
        secretText(`${path}.expectedState`, s.expectedState);
        (s.postconditions ?? []).forEach((p, i) => {
          const pp = `${path}.postconditions.${i}`;
          if (!PAGE_CHECKS.has(p.check) && !p.target) add(`${pp}.target`, "MISSING_FIELD", `check ${p.check} needs a target`);
          if (p.target) checkTarget(`${pp}.target`, p.target, s.confirmed);
          if (NEEDS_EXPECTED.has(p.check) && p.expected === undefined) add(`${pp}.expected`, "MISSING_FIELD", `check ${p.check} needs expected`);
          if (p.expected !== undefined && typeof p.expected !== "number") checkValue(`${pp}.expected`, p.expected);
        });
        // Values the human supplies count as captured by the checkpoint's role.
        (s.provides ?? []).forEach((name, i) => {
          if (!declaredVars.has(name)) add(`${path}.provides.${i}`, "UNDECLARED_VAR", `variable ${name} is not declared`);
          captured.set(name, role);
        });
        break;
      case "dialog":
        if (s.promptText) {
          if (s.action !== "accept") add(`${path}.promptText`, "BAD_DIALOG", "promptText is only used when accepting");
          checkValue(`${path}.promptText`, s.promptText);
        }
        if (s.expectMessage) checkValue(`${path}.expectMessage`, s.expectMessage);
        break;
      case "screenshot":
        break;
    }
  };

  sc.cases.forEach((c, ci) => {
    if (caseIds.has(c.id)) add(`cases.${ci}.id`, "DUPLICATE_ID", `case ${c.id} appears twice`);
    caseIds.add(c.id);
    secretText(`cases.${ci}.title`, c.title);
    for (const v of sc.variables) if (v.scope === "case") captured.delete(v.name);
    c.steps.forEach((s, si) => checkStep(`cases.${ci}.steps.${si}`, s));
  });
  for (const v of sc.variables) if (v.scope === "case") captured.delete(v.name);
  // Cleanup only touches data the run created: a step that changes data must target an owned
  // variable's record, either in its own target or on a page opened from a URL that names one.
  const ownedPage = new Map<string, boolean>();
  sc.cleanup.steps.forEach((s, si) => {
    checkStep(`cleanup.steps.${si}`, s);
    const role = s.role ?? defaultRole;
    if (s.op === "navigate") ownedPage.set(role, ownedVars(s.url, varDecl).length > 0);
    else if (CLEANUP_MUTATING.has(s.op) && !ownedPage.get(role) && !("target" in s && s.target && ownedVars(s.target, varDecl).length))
      add(`cleanup.steps.${si}`, "CLEANUP_NOT_OWNED", "a cleanup step that changes data must target data the run created: scope its target with within.hasText of an owned variable, or navigate to a URL that contains one");
  });
  if (sc.cleanup.policy !== "none" && sc.cleanup.steps.length === 0) add("cleanup.steps", "MISSING_FIELD", `cleanup policy ${sc.cleanup.policy} needs steps`);

  return issues.length ? { ok: false, issues, scenario: sc } : { ok: true, scenario: sc };
}

/** Steps that change data in the application; dialogs answer the step before them. */
export const CLEANUP_MUTATING = new Set<Step["op"]>(["click", "fill", "select", "press"]);

/** Names of owned variables referenced anywhere in a step part. */
export function ownedVars(x: unknown, decls: ReadonlyMap<string, { owned?: boolean }>): string[] {
  const out = new Set<string>();
  const walk = (y: unknown) => {
    if (Array.isArray(y)) y.forEach(walk);
    else if (y && typeof y === "object")
      for (const [k, v] of Object.entries(y)) {
        if (k === "var" && typeof v === "string" && decls.get(v)?.owned) out.add(v);
        else walk(v);
      }
  };
  walk(x);
  return [...out];
}
