import type { RunEvent } from "../../shared/events.js";
import type { RunRecord } from "../../shared/run.js";
import { CaseIdSchema, SessionIdSchema } from "../../shared/ids.js";
import { SCENARIO_SCHEMA_VERSION, type ScenarioGap, type Value } from "../../shared/scenario.js";
import { isAriaRole } from "../browser/index.js";
import { redact } from "../security/index.js";
import { validateScenario } from "./validator.js";

/**
 * Builds a draft scenario from a finished run's timeline (RD9). Only successful actions and
 * assertions become steps; everything else is listed. What cannot be replayed reliably is a gap:
 * the draft is saved, but cannot be approved until a human resolves every gap.
 */

export interface OmittedEvent {
  seq: number;
  tool?: string;
  status?: string;
  summary: string;
  reason: string;
}

export interface RecordedDraft {
  /** Scenario document without `id`, `suiteId` and `revision` (the repository assigns them). */
  doc: Record<string, unknown>;
  gaps: ScenarioGap[];
  omitted: OmittedEvent[];
  /** The run has action events without structured intent (recorded before it existed). */
  legacy: boolean;
}

type Step = Record<string, unknown> & { id: string; op: string };
type Target = Record<string, unknown>;
interface Intent {
  tool?: string;
  target?: Target;
  ref?: string;
  targetIssue?: "unresolved" | "ambiguous" | "positional";
  args?: Record<string, unknown>;
}

/** Tools that observe or manage sessions; they are not steps and are not listed. */
const NOT_STEPS = new Set([
  "browser_open",
  "browser_close",
  "browser_list",
  "browser_switch",
  "browser_focus",
  "browser_snapshot",
  "browser_screenshot",
  "browser_console_logs",
  "browser_network_errors",
]);
const STEP_EVENTS = new Set(["action", "assertion", "capture", "dialog.resolved", "uncertain"]);
const CHECKS = ["visible", "hidden", "enabled", "disabled", "checked", "unchecked", "text", "exactText", "value", "count", "url", "title", "dialog"];
const MIN_VAR_LEN = 3;
const SETUP_CASE = "setup";

export interface RecordOptions {
  /**
   * Keep assertions that ran and did not hold (status FAILED) as steps. Drafts leave them out; the
   * run comparator keeps them, so the source run's failed checks are part of what a replay is compared with.
   */
  keepFailedChecks?: boolean;
}

export function recordScenario(run: RunRecord, events: RunEvent[], opts: RecordOptions = {}): RecordedDraft {
  const evs = [...events].sort((a, b) => a.seq - b.seq);
  const gaps: ScenarioGap[] = [];
  const omitted: OmittedEvent[] = [];
  const gap = (code: string, message: string, ev?: { seq: number }, stepId?: string): void => void gaps.push({ code, message: message.slice(0, 500), ...(stepId ? { stepId } : {}), ...(ev ? { sourceSeq: ev.seq } : {}) });
  const omit = (e: RunEvent, reason: string) => omitted.push({ seq: e.seq, ...(e.tool ? { tool: e.tool } : {}), ...(e.status ? { status: e.status } : {}), summary: e.summary, reason });

  // Roles: the run's sessions (their names are valid session IDs).
  const roles = run.sessions.filter((s) => SessionIdSchema.safeParse(s.sessionId).success).map((s) => ({ id: s.sessionId, profileId: profileId(s.profileId) }));
  for (const e of evs)
    if (e.sessionId && SessionIdSchema.safeParse(e.sessionId).success && !roles.some((r) => r.id === e.sessionId)) roles.push({ id: e.sessionId, profileId: profileId(e.sessionId) });
  const roleOf = (e: RunEvent) => (e.sessionId && roles.some((r) => r.id === e.sessionId) ? e.sessionId : undefined);

  // The final status of each operation: a click that opened a dialog is recorded twice.
  const finalStatus = new Map<string, string>();
  for (const e of evs) if (e.operationId && STEP_EVENTS.has(e.type)) finalStatus.set(e.operationId, e.status ?? "");
  const seenOps = new Set<string>();

  const cases = new Map<string, { id: string; title: string; steps: Step[] }>();
  let current: string | undefined;
  const caseFor = (e: RunEvent) => {
    const id = e.caseId && CaseIdSchema.safeParse(e.caseId).success ? e.caseId : (current ?? SETUP_CASE);
    let c = cases.get(id);
    if (!c) {
      c = { id, title: id === SETUP_CASE ? "Setup" : (run.cases.find((x) => x.id === id)?.title ?? id), steps: [] };
      cases.set(id, c);
    }
    return c;
  };

  const origins = new Set<string>();
  for (const s of run.sessions) addOrigin(origins, s.entryUrl);
  const params: { name: string; default?: string; required?: boolean }[] = [];
  const variables: { name: string; type: string; shared?: boolean }[] = [];
  const captured: { name: string; value: string }[] = [];
  /** Variables that read a generated value back from its field; kept only when a later step uses them. */
  const readbacks = new Set<string>();
  let pendingDialog: { seq: number; expectType?: string; expectMessage?: Value } | undefined;
  let waitingState: Step | undefined;
  let legacy = false;

  const flushDialog = () => {
    if (pendingDialog) gap("DIALOG_ASSERT_UNUSED", "a dialog assertion was not followed by an answer to the dialog", pendingDialog);
    pendingDialog = undefined;
  };

  /** A recorded string as a value; captured values become variables. */
  const toValue = (s: string): Value => {
    const exact = captured.find((c) => c.value === s);
    if (exact) return { var: exact.name };
    const inner = captured.find((c) => c.value.length >= MIN_VAR_LEN && s.includes(c.value));
    if (!inner) return { literal: s };
    const parts: Value[] = [];
    s.split(inner.value).forEach((p, i) => {
      if (i > 0) parts.push({ var: inner.name });
      if (p) parts.push({ literal: p });
    });
    return parts.length === 1 ? parts[0]! : { concat: parts };
  };

  const toTarget = (t: Target, e: RunEvent, stepId: string): Target => {
    const out: Target = { ...t };
    for (const k of ["name", "label", "text", "placeholder", "testId"]) {
      const v = t[k];
      const c = typeof v === "string" ? captured.find((x) => x.value.length >= MIN_VAR_LEN && v.includes(x.value)) : undefined;
      if (c) gap("VALUE_IN_TARGET", `the target's ${k} contains the captured value of ${c.name}; scope it with within {hasText: var} instead`, e, stepId);
    }
    if (t.within && typeof t.within === "object") {
      const w = { ...(t.within as Target) };
      if (typeof w.hasText === "string") w.hasText = toValue(w.hasText);
      out.within = w;
    }
    return out;
  };

  const push = (e: RunEvent, step: Omit<Step, "id">) => {
    const c = caseFor(e);
    const role = roleOf(e);
    const s = { id: `s${e.seq}`, ...step, ...(role && !step.role ? { role } : {}), sourceSeq: e.seq } as unknown as Step;
    if (s.op !== "dialog") flushDialog();
    c.steps.push(s);
    return s;
  };

  for (const e of evs) {
    if (e.type === "case.started" && e.caseId && CaseIdSchema.safeParse(e.caseId).success) {
      flushDialog();
      const old = cases.get(e.caseId);
      if (old?.steps.length) {
        for (const s of old.steps) omitted.push({ seq: s.sourceSeq as number, summary: `${s.op} step of ${old.id}`, reason: "superseded by a retest of the case" });
        old.steps = [];
      }
      current = e.caseId;
      caseFor(e);
      continue;
    }
    if (e.type === "checkpoint") {
      const cp = (e.data?.checkpoint ?? {}) as { instruction?: string; expectedState?: string; sessionId?: string };
      push(e, { op: "checkpoint", instruction: clip(cp.instruction ?? e.summary), expectedState: clip(cp.expectedState ?? e.expected ?? "the expected state") , ...(cp.sessionId && roles.some((r) => r.id === cp.sessionId) ? { role: cp.sessionId } : {}) });
      continue;
    }
    if (e.type === "intervention") {
      waitingState = push(e, { op: "checkpoint", instruction: clip(`Manual step: ${e.summary}`), expectedState: "?" });
      continue;
    }
    if (e.type === "reconciled" && waitingState) {
      waitingState.expectedState = clip(e.summary);
      waitingState = undefined;
      continue;
    }
    if (!STEP_EVENTS.has(e.type) || !e.tool) continue;
    if (e.operationId) {
      if (seenOps.has(e.operationId)) continue;
      seenOps.add(e.operationId);
    }
    if (NOT_STEPS.has(e.tool)) continue;
    const status = (e.operationId ? finalStatus.get(e.operationId) : e.status) ?? e.status ?? "";
    const failedCheck = opts.keepFailedChecks === true && e.tool === "browser_assert" && status.startsWith("FAILED");
    if (status !== "OK" && !failedCheck) {
      omit(e, status.startsWith("BLOCKED") ? "blocked; never executed" : `did not succeed (${status || "no status"})`);
      if (e.type === "uncertain" || status === "UNCERTAIN") gap("UNCERTAIN_STEP", `${e.tool} had an uncertain outcome; check whether later steps depend on it`, e);
      continue;
    }
    if (e.type === "dialog.resolved" && e.actor === "human") {
      const accepted = (e.data as { accepted?: boolean } | undefined)?.accepted;
      push(e, { op: "checkpoint", instruction: clip(`${accepted ? "Accept" : "Dismiss"} the dialog in the browser`), expectedState: "The dialog is closed" });
      continue;
    }

    const intent = e.data?.intent as Intent | undefined;
    if (!intent) {
      legacy = true;
      fromSummary(e);
      continue;
    }
    fromIntent(e, intent);
  }
  flushDialog();
  if (waitingState) {
    gap("INTERVENTION_WITHOUT_STATE", "a manual intervention has no description of the state to continue from; write it as the checkpoint's expected state", { seq: waitingState.sourceSeq as number }, waitingState.id);
    waitingState.expectedState = "Describe the state to continue from";
  }

  function fromIntent(e: RunEvent, intent: Intent): void {
    const a = intent.args ?? {};
    const id = `s${e.seq}`;
    const target = (): Target | undefined => {
      if (intent.targetIssue === "ambiguous") gap("AMBIGUOUS_TARGET", "the recorded target matched several elements when it was described", e, id);
      if (intent.target) return toTarget(intent.target, e, id);
      if (intent.ref) return { ref: intent.ref };
      return undefined;
    };
    switch (e.tool) {
      case "browser_navigate": {
        let url = String(a.url ?? "");
        if (url.endsWith("?…")) {
          url = url.slice(0, -2);
          gap("QUERY_DROPPED", "the URL's query string was not recorded; add it if the page needs it", e, id);
        }
        if (!/^https?:\/\//i.test(url)) {
          omit(e, "navigation to a non-http URL");
          gap("UNSUPPORTED_URL", `navigation to ${url.slice(0, 60)} cannot be replayed`, e);
          return;
        }
        addOrigin(origins, url);
        push(e, { op: "navigate", url: toValue(url) });
        return;
      }
      case "browser_click":
        push(e, { op: "click", target: target(), ...(a.double ? { double: true } : {}) });
        return;
      case "browser_fill":
      case "browser_select_option": {
        const t = target();
        const raw = e.tool === "browser_fill" ? [String(a.value ?? "")] : ((a.values as unknown[]) ?? []).map(String);
        const vals = raw.map((v) => inputValue(e, id, v, a));
        if (vals.some((v) => v === null)) {
          push(e, { op: "checkpoint", instruction: clip(`Enter the sensitive value into ${describe(t)}`), expectedState: "The field is filled" });
          gap("REDACTED_VALUE", "a sensitive value was typed; declare it as a secret input or keep the checkpoint", e, id);
          return;
        }
        if (e.tool === "browser_fill") {
          push(e, { op: "fill", target: t, value: vals[0] });
          // A replay generates a new value: when later steps check the one typed here, they need the
          // new one. Read it back from the field into a variable; unused readbacks are dropped below.
          if (vals[0] && "generate" in vals[0] && raw[0]!.length >= MIN_VAR_LEN) {
            const name = `generated${e.seq}`;
            const cap = push(e, { op: "capture", name, source: "value", target: t, type: "string" });
            (cap as { id: string }).id = `s${e.seq}g`;
            variables.push({ name, type: "string" });
            captured.unshift({ name, value: raw[0]! });
            readbacks.add(name);
          }
        } else push(e, { op: "select", target: t, values: vals });
        return;
      }
      case "browser_press_key":
        push(e, { op: "press", key: String(a.key ?? ""), ...(intent.target || intent.ref ? { target: target() } : {}) });
        return;
      case "browser_assert":
      case "browser_wait_for": {
        const check = String(a.check ?? "");
        if (check === "dialog") {
          flushDialog();
          pendingDialog = { seq: e.seq, ...(a.dialogType ? { expectType: String(a.dialogType) } : {}), ...(typeof a.expected === "string" ? { expectMessage: toValue(a.expected) } : {}) };
          return;
        }
        const expected = typeof a.expected === "number" ? a.expected : typeof a.expected === "string" ? toValue(a.expected) : undefined;
        const t = intent.target || intent.ref ? target() : undefined;
        push(e, { op: e.tool === "browser_assert" ? "assert" : "wait", check, ...(t ? { target: t } : {}), ...(expected !== undefined ? { expected } : {}) });
        return;
      }
      case "browser_capture": {
        const cap = e.data?.capture as { name: string; value?: string; type: string; sealed?: boolean } | undefined;
        if (!cap || cap.value === undefined) {
          omit(e, cap?.sealed ? "sealed capture: a credential is not replayed from a page" : "capture without a value");
          return;
        }
        const value = cap.value;
        const t = intent.target || intent.ref ? target() : undefined;
        push(e, { op: "capture", name: cap.name, source: String(a.source), ...(t ? { target: t } : {}), ...(a.pattern ? { pattern: String(a.pattern) } : {}), type: cap.type });
        if (!variables.some((v) => v.name === cap.name)) variables.push({ name: cap.name, type: cap.type });
        captured.unshift({ name: cap.name, value });
        return;
      }
      case "browser_handle_dialog": {
        const action = a.action === "dismiss" ? "dismiss" : "accept";
        let promptText: Value | undefined;
        if (action === "accept" && a.promptText !== undefined) {
          if (a.redacted) {
            gap("REDACTED_VALUE", "the prompt answer was sensitive and not recorded", e, id);
            promptText = { param: declareParam(`prompt${e.seq}`) };
          } else promptText = toValue(String(a.promptText));
        }
        const pd = pendingDialog;
        pendingDialog = undefined;
        push(e, {
          op: "dialog",
          action,
          ...(promptText ? { promptText } : {}),
          ...(pd?.expectType ? { expectType: pd.expectType } : a.dialogType ? { expectType: String(a.dialogType) } : {}),
          ...(pd?.expectMessage ? { expectMessage: pd.expectMessage } : {}),
        });
        return;
      }
      default:
        omit(e, `${e.tool} is not a replay operation`);
        gap("UNSUPPORTED_TOOL", `${e.tool} cannot be replayed; turn it into a checkpoint or remove it`, e);
    }
  }

  /** A fill value by its declared input kind; null when it was redacted and has no secret name. */
  function inputValue(e: RunEvent, id: string, value: string, a: Record<string, unknown>): Value | null {
    const input = a.input as { kind: string; name?: string; rule?: string } | undefined;
    if (input?.kind === "secret" && input.name) return { secret: envName(input.name) };
    if (a.redacted) return null;
    switch (input?.kind) {
      case "param":
        return { param: declareParam(input.name!, value) };
      case "var":
        if (!captured.some((c) => c.name === input.name)) gap("UNRESOLVED_VARIABLE", `variable ${input.name} was not captured before this step`, e, id);
        return { var: input.name! };
      case "generated":
        return { generate: { kind: (input.rule ?? "text") as "text" } };
      default:
        return toValue(value);
    }
  }

  function declareParam(name: string, def?: string): string {
    if (!params.some((p) => p.name === name)) params.push({ name, ...(def !== undefined ? { default: def } : { required: true }) });
    return name;
  }

  /** Best effort for runs recorded before structured intent: parse the event summary. Every step is a gap. */
  function fromSummary(e: RunEvent): void {
    const id = `s${e.seq}`;
    const legacyGap = () => gap("LEGACY_EVENT", "reconstructed from the summary of a run recorded without structured intent; check the step", e, id);
    // The first event of an action that opened a dialog; its final outcome (OK) was checked above.
    const s = e.summary.replace(/: DIALOG_PENDING$/, ": OK");
    let m: RegExpExecArray | null;
    if ((m = /^navigate \S+ to (\S+): OK$/.exec(s))) {
      const url = m[1]!.replace(/\?…$/, "");
      if (!/^https?:\/\//i.test(url)) return void omit(e, "navigation to a non-http URL");
      addOrigin(origins, url);
      push(e, { op: "navigate", url: { literal: url } });
      return legacyGap();
    }
    if ((m = /^(click|fill|hover) (.+) \[[^\]]*\]: OK$/.exec(s))) {
      const t = parseTarget(m[2]!);
      if (m[1] === "hover" || !t) return unparseable(e);
      if (m[1] === "click") push(e, { op: "click", target: t });
      else {
        push(e, { op: "fill", target: t, value: { param: declareParam(`input${e.seq}`) } });
        gap("MISSING_VALUE", "the typed value was not recorded; set the parameter's default or a value", e, id);
      }
      return legacyGap();
    }
    if ((m = /^assert dialog (alert|confirm|prompt|beforeunload)(?: (".*"))?: OK$/.exec(s))) {
      flushDialog();
      const msg = m[2] ? json(m[2]) : undefined;
      pendingDialog = { seq: e.seq, expectType: m[1]!, ...(typeof msg === "string" ? { expectMessage: { literal: msg } } : {}) };
      return;
    }
    if ((m = /^(assert|wait for) (.+?) \[[^\]]*\]: OK$/.exec(s))) {
      const parsed = parseAssertion(m[2]!);
      if (!parsed) return unparseable(e);
      push(e, { op: m[1] === "assert" ? "assert" : "wait", ...parsed });
      return legacyGap();
    }
    if ((m = /^(accept|dismiss) dialog \S+ \((alert|confirm|prompt|beforeunload): .*\): OK$/s.exec(s))) {
      const pd = pendingDialog;
      pendingDialog = undefined;
      const accept = m[1] === "accept";
      push(e, { op: "dialog", action: m[1], expectType: pd?.expectType ?? m[2], ...(pd?.expectMessage ? { expectMessage: pd.expectMessage } : {}), ...(accept && m[2] === "prompt" ? { promptText: { param: declareParam(`prompt${e.seq}`) } } : {}) });
      if (accept && m[2] === "prompt") gap("MISSING_VALUE", "the prompt answer was not recorded; set the parameter's default", e, id);
      return legacyGap();
    }
    unparseable(e);
  }

  function unparseable(e: RunEvent): void {
    omit(e, "no structured intent and the summary could not be parsed");
    gap("UNPARSEABLE_EVENT", `${e.tool} step could not be reconstructed: ${e.summary.slice(0, 120)}`, e);
  }

  if (!origins.size) {
    gap("NO_ORIGIN", "the run never navigated; set environment.origins");
    origins.add("http://localhost");
  }

  const caseList = [...cases.values()].filter((c) => c.steps.length);
  for (const c of cases.values()) if (!c.steps.length && c.id !== SETUP_CASE) gap("EMPTY_CASE", `case ${c.id} has no replayable steps and is left out`);
  if (!caseList.length) gap("NO_STEPS", "the run has no replayable steps");
  if (!roles.length) roles.push({ id: "main", profileId: "main" });
  for (const name of readbacks) {
    const used = caseList.some((c) => c.steps.some((st) => !(st.op === "capture" && st.name === name) && JSON.stringify(st).includes(`{"var":"${name}"}`)));
    if (used) continue;
    for (const c of caseList) c.steps = c.steps.filter((st) => !(st.op === "capture" && st.name === name));
    variables.splice(variables.findIndex((v) => v.name === name), 1);
  }
  markShared(variables, caseList.flatMap((c) => c.steps), roles[0]!.id);

  const doc: Record<string, unknown> = {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    title: clip(run.name, 300),
    ...(run.task ? { description: clip(run.task, 4000) } : {}),
    sourceRun: run.id,
    ...(run.skillVersion ? { skillVersion: run.skillVersion.slice(0, 32) } : {}),
    environment: { origins: [...origins].slice(0, 20), ...(run.environment ? { notes: run.environment } : {}) },
    roles,
    params,
    variables,
    cases: caseList.length ? caseList : [{ id: "TC-01", title: "Empty", steps: [{ id: "s0", op: "checkpoint", instruction: "Nothing to replay", expectedState: "-" }] }],
    cleanup: { policy: "none", steps: [] },
  };

  // Whole-document problems (refs, positional targets, variables) become gaps as well.
  const v = validateScenario({ ...doc, id: "sc_draft000", suiteId: "s_draft000", revision: 1 });
  if (!v.ok) for (const i of v.issues) gaps.push({ code: i.code, message: i.message, path: i.path.slice(0, 200) });
  return { doc, gaps, omitted, legacy };
}

// Helpers -----------------------------------------------------------------------------------------

/** Free text copied from a run; anything that looks like a credential is redacted so the draft can be saved. */
function clip(s: string, max = 500): string {
  const t = redact(s).trim();
  return (t.length > max ? `${t.slice(0, max - 1)}…` : t) || "-";
}

function profileId(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+/, "").slice(0, 32) || "main";
}

function envName(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 64);
}

function addOrigin(set: Set<string>, url: string | undefined): void {
  if (!url) return;
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") set.add(u.origin);
  } catch {
    /* not a URL */
  }
}

function json(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function describe(t: Target | undefined): string {
  if (!t) return "the field";
  const [k, v] = Object.entries(t).find(([k]) => k !== "exact" && k !== "within") ?? ["field", ""];
  return `${k} "${String(v)}"`;
}

/** Parses describeTarget output: `button "Save"`, `label "Item"`, `testId "x"`, `text "y"`, `placeholder "z"`, a role alone, or a ref. */
export function parseTarget(s: string): Target | undefined {
  let m = /^(label|testId|text|placeholder) "(.*)"$/s.exec(s);
  if (m) return { [m[1]!]: m[2]! };
  if (/^(?:[a-z]\d+)+e\d+$/.test(s)) return { ref: s };
  m = /^([a-z]+)(?: "(.*)")?$/s.exec(s);
  if (m && isAriaRole(m[1]!)) return { role: m[1]!, ...(m[2] !== undefined ? { name: m[2] } : {}) };
  return undefined;
}

/** Parses `<target> <check> <JSON expected>` from an assertion summary, trying each split. */
export function parseAssertion(s: string): { check: string; target?: Target; expected?: Value | number } | undefined {
  const re = new RegExp(`(?:^| )(${CHECKS.join("|")})(?: (.+))?$`, "g");
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const before = s.slice(0, m.index).trim();
    const check = m[1]!;
    const rest = m[2];
    const target = before ? parseTarget(before) : undefined;
    if (before && !target) {
      re.lastIndex = m.index + 1;
      continue;
    }
    const exp = rest === undefined ? undefined : json(rest);
    if (rest !== undefined && typeof exp !== "string" && typeof exp !== "number") {
      re.lastIndex = m.index + 1;
      continue;
    }
    return { check, ...(target ? { target } : {}), ...(typeof exp === "string" ? { expected: { literal: exp } } : typeof exp === "number" ? { expected: exp } : {}) };
  }
  return undefined;
}

/** A variable the recorded run used in a session other than the one that captured it is declared shared. */
function markShared(variables: { name: string; shared?: boolean }[], steps: readonly Step[], defaultRole: string): void {
  const owner = new Map<string, string>();
  const refs = (x: unknown, out: Set<string>): Set<string> => {
    if (Array.isArray(x)) x.forEach((y) => refs(y, out));
    else if (x && typeof x === "object") {
      for (const [k, v] of Object.entries(x)) {
        if (k === "var" && typeof v === "string") out.add(v);
        else refs(v, out);
      }
    }
    return out;
  };
  for (const st of steps) {
    const role = String(st.role ?? defaultRole);
    for (const name of refs(st, new Set())) {
      const o = owner.get(name);
      if (o !== undefined && o !== role) {
        const v = variables.find((x) => x.name === name);
        if (v) v.shared = true;
      }
    }
    if (st.op === "capture") owner.set(String(st.name), role);
  }
}
