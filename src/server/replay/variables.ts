import type { ReplayVar } from "../../shared/run.js";
import type { ScenarioVariable } from "../../shared/scenario.js";
import { isCaptureType } from "../mcp/tools/capture.js";
import { redact } from "../security/index.js";
import { DataError } from "./data.js";

/** Where a variable is set or used: the case (undefined during cleanup) and the role's session. */
export interface VarSite {
  caseId: string | undefined;
  role: string;
  stepId: string;
}

type Entry =
  | { state: "valid"; value: string; role: string; caseId: string | undefined; stepId: string }
  | { state: "invalid"; reason: string; role: string; caseId: string | undefined; stepId: string };

/**
 * The variables of one replay. It starts empty, so a value from an earlier run is never used. A
 * value enters only from a capture step whose tool reported it as read and validated from the page,
 * and is validated again against the declared type. A case-scoped variable is forgotten when its case
 * ends; a variable is used only by the role that captured it unless declared shared. A missing or
 * invalid variable blocks every step that depends on it, with the reason.
 */
export class VariableStore {
  private readonly decls: Map<string, ScenarioVariable>;
  private readonly entries = new Map<string, Entry>();

  private listener: ((vars: Record<string, ReplayVar>) => void) | undefined;

  constructor(decls: readonly ScenarioVariable[]) {
    this.decls = new Map(decls.map((d) => [d.name, d]));
  }

  /** Called on every change, so the variables can be persisted with the run. */
  onChange(fn: (vars: Record<string, ReplayVar>) => void): void {
    this.listener = fn;
  }

  /** The variables as persisted with the run. */
  export(): Record<string, ReplayVar> {
    const out: Record<string, ReplayVar> = {};
    for (const [n, e] of this.entries)
      out[n] = { ...(e.state === "valid" ? { value: e.value } : { reason: e.reason }), role: e.role, ...(e.caseId ? { caseId: e.caseId } : {}), stepId: e.stepId };
    return out;
  }

  /**
   * Restores variables a replay captured before it was interrupted. Each value is validated again;
   * variables scoped to an unfinished case (`dropCase`) are not restored.
   */
  restore(vars: Record<string, ReplayVar>, dropCase?: string): void {
    for (const [name, v] of Object.entries(vars)) {
      const d = this.decls.get(name);
      if (!d || (d.scope === "case" && v.caseId !== undefined && v.caseId === dropCase)) continue;
      const at = { caseId: v.caseId, role: v.role, stepId: v.stepId };
      if (v.value === undefined) this.reject(name, v.reason ?? "capture failed", at);
      else this.set(name, v.value, at);
    }
    this.listener?.(this.export());
  }

  /** Records a value a capture step read. Returns the reason when the value is rejected. */
  set(name: string, value: string, at: VarSite): string | undefined {
    const d = this.decls.get(name);
    if (!d) return this.reject(name, `variable ${name} is not declared by the scenario`, at);
    if (!isCaptureType(d.type, value)) return this.reject(name, `captured value is not a valid ${d.type}`, at);
    if (redact(value) !== value) return this.reject(name, "captured value looks like a credential", at);
    this.entries.set(name, { state: "valid", value, role: at.role, caseId: at.caseId, stepId: at.stepId });
    this.listener?.(this.export());
    return undefined;
  }

  /** Records that a capture failed; steps that use the variable are blocked with this reason. */
  fail(name: string, reason: string, at: VarSite): void {
    this.reject(name, reason, at);
  }

  private reject(name: string, reason: string, at: VarSite): string {
    this.entries.set(name, { state: "invalid", reason, role: at.role, caseId: at.caseId, stepId: at.stepId });
    this.listener?.(this.export());
    return reason;
  }

  /** The value for a step; throws a DataError naming why the step cannot use it. */
  get(name: string, at: VarSite): string {
    const e = this.entries.get(name);
    const d = this.decls.get(name);
    if (!e || !d) throw new DataError(`variable ${name} was not captured in this replay`, "VAR_MISSING");
    if (e.state === "invalid") throw new DataError(`variable ${name} is invalid: its capture in step ${e.stepId} failed (${e.reason})`, "VAR_INVALID");
    if (e.role !== at.role && !d.shared) throw new DataError(`variable ${name} was captured by role ${e.role} and is not shared with role ${at.role}`, "VAR_SCOPE");
    return e.value;
  }

  /** Forgets case-scoped variables when a case ends. */
  endCase(): void {
    let changed = false;
    for (const [name, d] of this.decls) if (d.scope === "case") changed = this.entries.delete(name) || changed;
    if (changed) this.listener?.(this.export());
  }

  /** Valid values by name (for diagnostics and the run record). */
  values(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [n, e] of this.entries) if (e.state === "valid") out[n] = e.value;
    return out;
  }
}
