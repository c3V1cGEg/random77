import { PREFLIGHT_CHECKS, type PreflightCheck, type PreflightCheckId, type PreflightResult } from "../../shared/preflight.js";
import type { Scenario, Step } from "../../shared/scenario.js";
import type { App } from "../app.js";
import { isProductionUrl, isUrlAllowed, MIN_SECRET_LENGTH, safeUrlForLog } from "../security/index.js";
import { ScenarioRepoError } from "./repository.js";
import { validateScenario } from "./validator.js";

export interface PreflightInput {
  scenarioId: string;
  /** Default: the latest approved revision. */
  revision?: number;
  params?: Record<string, string>;
  data?: { seed?: string; clock?: string };
}

const MUTATING = new Set<Step["op"]>(["click", "fill", "select", "press", "dialog"]);
const SEED = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Checks everything a replay needs before its run is created: an approved revision without open
 * gaps, parameters, allowed and production origins, roles mapped to configured and free profiles,
 * secrets, reproducible-data settings, the cleanup policy, the suite and that no other run executes.
 */
export function preflight(app: App, input: PreflightInput): PreflightResult {
  const checks = new Map<PreflightCheckId, PreflightCheck>();
  const set = (id: PreflightCheckId, status: PreflightCheck["status"], message: string) => {
    const prev = checks.get(id);
    // Keep the worst status of a check; messages of the same status are joined.
    const rank = { pass: 0, warn: 1, fail: 2 } as const;
    if (!prev || rank[status] > rank[prev.status]) checks.set(id, { id, status, message });
    else if (rank[status] === rank[prev.status] && status !== "pass") prev.message = `${prev.message}; ${message}`;
  };
  const result: PreflightResult = {
    ok: false,
    scenarioId: input.scenarioId,
    environment: { origins: [], production: [] },
    roles: [],
    params: [],
    data: { generated: [], secrets: [], ...(input.data?.seed ? { seed: input.data.seed } : {}), ...(input.data?.clock ? { clock: input.data.clock } : {}) },
    checkpoints: [],
    cleanup: { policy: "none", steps: 0 },
    mutatingSteps: 0,
    gaps: [],
    checks: [],
  };
  const finish = (): PreflightResult => {
    result.checks = PREFLIGHT_CHECKS.filter((id) => checks.has(id)).map((id) => checks.get(id)!);
    result.ok = result.checks.every((c) => c.status !== "fail");
    return result;
  };

  // Scenario and revision ----------------------------------------------------------------------
  let scenario: Scenario;
  try {
    const meta = app.scenarios.meta(input.scenarioId);
    result.title = meta.title;
    result.suiteId = meta.suiteId;
    const approved = app.scenarios.latestApproved(input.scenarioId);
    const revision = input.revision ?? approved?.revision ?? meta.revisions.at(-1)!.revision;
    const r = app.scenarios.read(input.scenarioId, revision);
    scenario = r.scenario;
    result.revision = revision;
    if (scenario.sourceRun) result.sourceRun = scenario.sourceRun;
    set("scenario", "pass", `revision ${revision} of ${meta.revisions.length}`);
    if (r.revision.state === "approved") set("approval", "pass", `approved by ${r.revision.approvedBy ?? "a human"}`);
    else set("approval", "fail", input.revision === undefined ? `scenario ${input.scenarioId} has no approved revision` : `revision ${revision} is not approved`);
    // Gaps recorded with the revision, and anything the current validator finds in it now.
    const v = validateScenario(scenario);
    result.gaps = [...r.revision.gaps, ...(v.ok ? [] : v.issues.map((i) => ({ code: i.code, path: i.path, message: i.message })))];
    if (result.gaps.length) set("gaps", "fail", `${result.gaps.length} open gap(s); fix them in a new revision`);
    else set("gaps", "pass", "no open gaps");
  } catch (e) {
    if (!(e instanceof ScenarioRepoError)) throw e;
    set("scenario", "fail", e.message);
    return finish();
  }

  // Parameters ---------------------------------------------------------------------------------
  const given = input.params ?? {};
  const known = new Set(scenario.params.map((p) => p.name));
  const unknown = Object.keys(given).filter((k) => !known.has(k));
  if (unknown.length) set("params", "fail", `unknown parameter(s): ${unknown.join(", ")}`);
  for (const p of scenario.params) {
    const required = p.required !== false;
    const value = given[p.name] ?? p.default;
    const source = given[p.name] !== undefined ? "given" : p.default !== undefined ? "default" : "missing";
    result.params.push({ name: p.name, required, source, ...(value !== undefined ? { value } : {}) });
    if (value === undefined && required) set("params", "fail", `missing parameter ${p.name}`);
  }
  set("params", "pass", scenario.params.length ? `${scenario.params.length} parameter(s)` : "no parameters");

  // Steps: mutations, checkpoints, generated values and secrets ---------------------------------
  const steps = [...scenario.cases.flatMap((c) => c.steps), ...scenario.cleanup.steps];
  const secrets = new Set<string>();
  for (const st of steps) {
    if (MUTATING.has(st.op)) result.mutatingSteps++;
    if (st.op === "checkpoint") result.checkpoints.push({ stepId: st.id, instruction: st.instruction, expectedState: st.expectedState });
    walk(st, (k, v) => {
      if (k === "generate" && v && typeof v === "object") result.data.generated.push({ stepId: st.id, kind: String((v as { kind: unknown }).kind) });
      if (k === "secret" && typeof v === "string") secrets.add(v);
    });
  }
  result.data.secrets = [...secrets];

  // Environment and production rules ------------------------------------------------------------
  const { policy } = app.config;
  result.environment.origins = scenario.environment.origins;
  const blocked = scenario.environment.origins.filter((o) => !isUrlAllowed(o, policy.allowedDomains));
  if (blocked.length) set("environment", "fail", `not allowed by policy.allowedDomains: ${blocked.join(", ")}`);
  // Navigation targets known before the run (literals, parameters, literal prefixes) must be allowed
  // too; the tool refuses the others at run time.
  for (const st of steps) {
    if (st.op !== "navigate") continue;
    const v = st.url;
    const first = "concat" in v ? v.concat[0] : undefined;
    // A concatenation fixes the host only when its literal head already ends the authority.
    const prefix = first && "literal" in first ? /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+[/?#]/i.exec(first.literal)?.[0] : undefined;
    const head = "literal" in v ? v.literal : "param" in v ? (input.params?.[v.param] ?? scenario.params.find((p) => p.name === v.param)?.default) : prefix;
    if (head !== undefined && !isUrlAllowed(head, policy.allowedDomains)) set("environment", "fail", `step ${st.id} navigates to a URL not allowed by policy.allowedDomains: ${safeUrlForLog(head)}`);
  }
  set("environment", "pass", `${scenario.environment.origins.length} allowed origin(s)`);
  result.environment.production = scenario.environment.origins.filter((o) => isProductionUrl(o, policy.productionDomains));
  if (!result.environment.production.length) set("production", "pass", "no production origins");
  else if (result.mutatingSteps === 0) set("production", "warn", `production origin(s) ${result.environment.production.join(", ")}; the scenario only reads`);
  else if (!policy.allowProductionMutations)
    set("production", "fail", `${result.mutatingSteps} step(s) would change data on production origin(s) ${result.environment.production.join(", ")}; policy.allowProductionMutations is off`);
  else set("production", "warn", `${result.mutatingSteps} step(s) change data on production origin(s) ${result.environment.production.join(", ")}`);

  // Roles, profiles and sessions ------------------------------------------------------------------
  const profiles = new Map<string, string>();
  let newSessions = 0;
  for (const role of scenario.roles) {
    let available = true;
    let note: string | undefined;
    const fail = (m: string) => {
      available = false;
      note = m;
      set("roles", "fail", `role ${role.id}: ${m}`);
    };
    if (!app.config.profiles.some((p) => p.id === role.profileId)) fail(`profile ${role.profileId} is not configured`);
    else if (profiles.has(role.profileId)) fail(`profile ${role.profileId} is also mapped to role ${profiles.get(role.profileId)}; each role needs its own profile`);
    else {
      const holder = app.sessions.locks.holder(role.profileId);
      const open = app.sessions.has(role.id);
      if (open && app.sessions.get(role.id).profile.id !== role.profileId) fail(`session ${role.id} is open with profile ${app.sessions.get(role.id).profile.id}`);
      else if (holder !== undefined && holder !== role.id) fail(`profile ${role.profileId} is in use by session ${holder}`);
      else if (!open) newSessions++;
      else note = "session already open; it is reused";
    }
    profiles.set(role.profileId, role.id);
    result.roles.push({ id: role.id, profileId: role.profileId, available, ...(note ? { note } : {}) });
  }
  const openCount = app.sessions.openSessionIds().length;
  if (openCount + newSessions > app.config.browser.maxSessions)
    set("roles", "fail", `${newSessions} new session(s) needed but ${openCount} of ${app.config.browser.maxSessions} are open`);
  set("roles", "pass", scenario.roles.map((r) => `${r.id} → ${r.profileId}`).join(", "));

  // Secrets ----------------------------------------------------------------------------------------
  for (const name of secrets) {
    const value = process.env[name];
    if (!app.config.replay.secretEnv.includes(name)) set("secrets", "fail", `secret ${name} is not listed in replay.secretEnv`);
    else if (!value) set("secrets", "fail", `environment variable ${name} is not set`);
    else if (value.length < MIN_SECRET_LENGTH) set("secrets", "fail", `secret ${name} is shorter than ${MIN_SECRET_LENGTH} characters`);
  }
  set("secrets", "pass", secrets.size ? `${secrets.size} secret(s) available` : "no secrets");

  // Reproducible data --------------------------------------------------------------------------------
  if (input.data?.seed !== undefined && !SEED.test(input.data.seed)) set("data", "fail", "seed must be 8 to 64 letters, digits, '_' or '-'");
  if (input.data?.clock !== undefined && Number.isNaN(new Date(input.data.clock).getTime())) set("data", "fail", "clock must be an ISO date and time");
  set("data", "pass", `${result.data.generated.length} generated value(s)${input.data?.seed ? ", reproduced from the given seed" : ", new seed"}`);

  // Cleanup policy -----------------------------------------------------------------------------------
  result.cleanup = { policy: scenario.cleanup.policy, steps: scenario.cleanup.steps.length };
  if (scenario.cleanup.policy === "none" && (result.data.generated.length || result.mutatingSteps))
    set("cleanup", "warn", "no cleanup: data the replay creates stays in the application");
  else set("cleanup", "pass", scenario.cleanup.policy === "none" ? "no cleanup needed" : `${scenario.cleanup.policy}, ${scenario.cleanup.steps.length} step(s)`);

  // Suite and the one executing run -------------------------------------------------------------
  if (!app.runs.store.listSuites().some((s) => s.id === result.suiteId)) set("suite", "fail", `suite ${result.suiteId} does not exist`);
  else set("suite", "pass", `suite ${result.suiteId}`);
  const busy = app.runs.executingRun();
  if (busy) set("busy", "fail", `run ${busy} is executing; only one run executes at a time`);
  else set("busy", "pass", "no other run is executing");

  return finish();
}

function walk(x: unknown, fn: (key: string, value: unknown) => void): void {
  if (Array.isArray(x)) for (const y of x) walk(y, fn);
  else if (x && typeof x === "object")
    for (const [k, v] of Object.entries(x)) {
      fn(k, v);
      walk(v, fn);
    }
}
