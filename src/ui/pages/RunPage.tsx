import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { ControlAction, RunDetail } from "../../shared/api.js";
import type { CaseVerdict, RunComparison, StepOutcome } from "../../shared/comparison.js";
import type { RunEvent } from "../../shared/events.js";
import type { RepairView } from "../../shared/repair.js";
import type { RunRecord } from "../../shared/run.js";
import { api } from "../api.js";
import { Counts } from "../components/Counts.js";
import { Markdown } from "../components/Markdown.js";
import { duration } from "../../shared/duration.js";
import { fmtClock, fmtTime, tone } from "../format.js";
import { Link, navigate } from "../router.js";
import { useRunStream } from "../useRunStream.js";

type Act = (label: string, fn: () => Promise<unknown>) => Promise<boolean>;

export function RunPage({ runId }: { runId: string }) {
  const { events, summary, connected } = useRunStream(runId);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [selectedSeq, setSelectedSeq] = useState<number>();
  const [shown, setShown] = useState<string>("all");

  const load = useCallback(
    () =>
      api
        .run(runId)
        .then((d) => setDetail(d))
        .catch((e: Error) => setError(e.message)),
    [runId],
  );
  // Refresh structured state (plan, cases, instructions) whenever the timeline or run summary moves.
  const refresh = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (refresh.current) clearTimeout(refresh.current);
    refresh.current = setTimeout(() => void load(), detail ? 150 : 0);
    return () => clearTimeout(refresh.current);
  }, [load, events.length, summary?.control, summary?.lifecycle, summary?.plan, summary?.attached, summary?.executing]);

  const act: Act = async (label, fn) => {
    setBusy(label);
    setError(undefined);
    try {
      await fn();
      await load();
      return true;
    } catch (e) {
      setError(`${label}: ${(e as Error).message}`);
      return false;
    } finally {
      setBusy(undefined);
    }
  };

  if (!detail) {
    return (
      <section>
        <nav className="crumbs">
          <Link to="/">Test Suites</Link>
        </nav>
        {error ? <p className="error" role="alert">{error}</p> : <p className="muted">Loading run…</p>}
      </section>
    );
  }
  const run = detail.run;
  const control = summary?.control ?? run.control;
  const lifecycle = summary?.lifecycle ?? run.lifecycle;
  const executing = summary?.executing ?? detail.executing;
  const attached = summary?.attached ?? detail.attached;
  const terminal = lifecycle === "completed" || lifecycle === "stopped";
  const counts = summary?.counts ?? Object.fromEntries(["PASS", "FAIL", "BLOCKED", "SKIPPED", "NOT_RUN"].map((k) => [k, run.cases.filter((c) => c.result === k).length]));

  return (
    <section className="run">
      <nav className="crumbs">
        <Link to="/">Test Suites</Link> › <Link to={`/suites/${encodeURIComponent(run.suiteId)}`}>{run.suiteName}</Link> › <span>{run.name}</span>
      </nav>
      {/* Two compact rows: what the run is and what to do with it; then its results and facts. */}
      <header className="run-head">
        <div className="run-row">
          <div className="run-title">
            <h1>{run.name}</h1>
            <div className="badges">
              <span className={`badge ${tone(lifecycle)}`}>{lifecycle}</span>
              {/* An interrupted run has no agent; "RUNNING" would suggest that it runs. */}
              {!terminal && (lifecycle === "active" || control !== "RUNNING") && <span className={`badge ${tone(control)}`}>{control}</span>}
              {run.stepMode && !terminal && <span className="badge warn">step mode</span>}
              <span className="badge neutral">{run.mode}</span>
              {executing && <span className="badge warn" aria-live="polite">executing browser operation…</span>}
              {!terminal && <span className={`badge ${attached ? "ok" : "neutral"}`}>{attached ? "agent attached" : "no agent attached"}</span>}
              {/* A finished run does not change, so the connection state is shown only while it runs. */}
              {!terminal && <span className={`badge ${connected ? "ok" : "warn"}`} title="Live timeline connection">{connected ? "live" : "reconnecting…"}</span>}
            </div>
          </div>
          <div className="actions">
            <Link to={`/runs/${encodeURIComponent(run.id)}/report`} className="button">
              {terminal ? "Report" : "Report preview"}
            </Link>
            {terminal && <ReplayButton run={run} busy={busy} act={act} />}
            <DeleteRunButton run={run} held={attached || executing} busy={busy} act={act} />
          </div>
        </div>
        <div className="run-row">
          <p className="run-counts" aria-label="Case results">
            <Counts counts={counts} />
            {run.outcome && <span className="outcome">{run.outcome}</span>}
          </p>
          <label className="extraction" title="Only selects this run as evidence. It does not start an extraction.">
            <input
              type="checkbox"
              checked={Boolean(run.extraction)}
              disabled={busy !== undefined}
              onChange={(e) => void act("Extraction selection", () => api.extraction(run.id, e.target.checked))}
            />{" "}
            Include in knowledge extraction
          </label>
        </div>
        <p className="muted small run-meta">
          <span className="mono">{run.id}</span> · started {fmtTime(run.startedAt)}
          {run.endedAt && <> · ended {fmtTime(run.endedAt)} · took {duration(run.startedAt, run.endedAt)}</>}
          {run.environment && <> · {run.environment}</>}
          {run.knowledge && (
            <>
              {" "}
              · knowledge <span className="mono" title={run.knowledge.revision}>{run.knowledge.revision.slice(0, 7)}</span>
              {run.knowledge.state !== "ready" && <> ({run.knowledge.state})</>}
            </>
          )}
          {run.replay && (
            <>
              {" "}
              · <span className="badge neutral">replay</span> of scenario{" "}
              <Link to={`/scenarios/${encodeURIComponent(run.replay.scenarioId)}`}>
                {run.replay.scenarioId} r{run.replay.scenarioRevision}
              </Link>
              {run.replay.replayOf && (
                <>
                  {" "}
                  · source run <Link to={`/runs/${encodeURIComponent(run.replay.replayOf)}`}>{run.replay.replayOf}</Link>
                </>
              )}
            </>
          )}
        </p>
      </header>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {lifecycle === "interrupted" && run.mode !== "replay" && !attached && (
        <p className="notice warn" role="status">
          The agent session ended before the run finished. Ask the agent to resume this run, or stop it to finish it with the current results.
        </p>
      )}
      {!terminal && <Controls runId={runId} control={control} stepMode={run.stepMode} executing={executing} busy={busy} act={act} />}
      {detail.pendingDialog !== undefined && <DialogNotice dialog={detail.pendingDialog} />}
      {run.reconcileRequired && (
        <p className="notice warn" role="status">
          Reconciliation required: the agent must re-check actual state before further actions
          {run.uncertain.length > 0 && <> (uncertain: {run.uncertain.map((u) => `${u.operationId} ${u.tool}`).join(", ")})</>}.
        </p>
      )}
      {run.replay && <ReplayBlockers run={run} busy={busy} act={act} />}
      {run.replay?.checkpoint && !terminal && <CheckpointPanel run={run} busy={busy} act={act} />}
      {run.replay && terminal && <RepairsPanel run={run} busy={busy} act={act} />}
      {run.replay && terminal && <ComparisonPanel run={run} />}

      <div className="grid">
        <div className="col">
          <PlanPanel detail={detail} terminal={terminal} busy={busy} act={act} />
          <CasesPanel
            detail={detail}
            show={(caseId) => {
              setShown(caseId);
              // On a narrow screen the timeline is below the cases.
              document.querySelector(".timeline")?.scrollIntoView?.({ block: "start", behavior: "smooth" });
            }}
          />
          {run.replay && <ReplayDataPanel run={run} />}
          {!terminal && <InstructPanel detail={detail} busy={busy} act={act} />}
          {!terminal && control === "PAUSED" && !executing && <InterventionPanel detail={detail} busy={busy} act={act} />}
        </div>
        <div className="col">
          <NotePanel runId={runId} selectedSeq={selectedSeq} clear={() => setSelectedSeq(undefined)} busy={busy} act={act} />
          <Timeline runId={runId} events={events} selectedSeq={selectedSeq} select={setSelectedSeq} cases={run.cases} shown={shown} setShown={setShown} />
        </div>
      </div>
    </section>
  );
}

function Controls(p: { runId: string; control: string; stepMode: boolean; executing: boolean; busy?: string; act: Act }) {
  const { runId, control, stepMode, act } = p;
  const c = (action: ControlAction, label: string) => () => void act(label, () => api.control(runId, action));
  const disabled = p.busy !== undefined;
  return (
    <div className="controls" role="toolbar" aria-label="Run controls">
      <button onClick={c("pause", "Pause")} disabled={disabled || control !== "RUNNING"}>
        Pause
      </button>
      <button onClick={c("resume", "Resume")} disabled={disabled || control !== "PAUSED"}>
        Resume
      </button>
      <button onClick={c("step", "Step")} disabled={disabled || control !== "PAUSED" || p.executing} title="Allow exactly one browser operation, then pause">
        Step
      </button>
      <label className="toggle">
        <input type="checkbox" checked={stepMode} disabled={disabled || control === "STOPPED"} onChange={(e) => void act("Step mode", () => api.control(runId, e.target.checked ? "step_mode_on" : "step_mode_off"))} /> Step mode
      </label>
      <button
        className="danger"
        disabled={disabled || control === "STOPPED"}
        onClick={() => {
          if (window.confirm("Stop this run? Further agent actions are rejected; in-flight actions cannot be undone. Evidence is kept.")) c("stop", "Stop")();
        }}
      >
        Stop
      </button>
      {control === "PAUSE_REQUESTED" && <span className="muted">Pause requested: waiting for the in-flight operation to settle…</span>}
      {control === "PAUSED" && <span className="muted">Paused: no new browser actions will start.</span>}
      {control === "REPLAN_REQUIRED" && <span className="muted">A revised plan needs approval before execution continues.</span>}
    </div>
  );
}

/** Deletes the run and all its files, then goes back to its suite (or to the suite list when the suite is now empty). */
function DeleteRunButton({ run, held, busy, act }: { run: RunRecord; held: boolean; busy?: string; act: Act }) {
  const go = async () => {
    await api.deleteRun(run.id);
    const left = (await api.suites()).suites.some((s) => s.id === run.suiteId);
    navigate(left ? `/suites/${encodeURIComponent(run.suiteId)}` : "/");
  };
  return (
    <button
      type="button"
      className="danger"
      disabled={busy !== undefined || held}
      title={held ? "An agent holds this run. Stop it before you delete it." : "Delete this run and all its files"}
      onClick={() => {
        if (window.confirm(`Delete the run "${run.name}" and all its files (events, screenshots, logs, reports)? You cannot undo this.`)) void act("Delete", go);
      }}
    >
      Delete run
    </button>
  );
}

/** Replay of a finished run: opens its scenario, drafting one from the run when there is none yet. */
function ReplayButton({ run, busy, act }: { run: RunRecord; busy?: string; act: Act }) {
  const go = async () => {
    if (run.replay) return navigate(`/scenarios/${encodeURIComponent(run.replay.scenarioId)}`);
    const own = (await api.scenarios(run.suiteId)).scenarios.filter((s) => s.sourceRun === run.id).at(-1);
    const id = own?.id ?? (await api.draftFromRun(run.id)).scenario.id;
    navigate(`/scenarios/${encodeURIComponent(id)}`);
  };
  return (
    <button type="button" disabled={busy !== undefined} onClick={() => void act("Replay", go)} title="Open the preflight of a replay of this run">
      Replay…
    </button>
  );
}

/** What stops an interrupted replay, and what the human does about it. */
function ReplayBlockers({ run, busy, act }: { run: RunRecord; busy?: string; act: Act }) {
  const [summary, setSummary] = useState("");
  const it = run.replay?.interrupted;
  if (!it && !run.reconcileRequired) return null;
  return (
    <section className="panel blockers" aria-label="Replay blockers">
      <h2>
        Replay blocked <span className="badge warn">{run.lifecycle}</span>
      </h2>
      {it && (
        <p>
          An application restart interrupted the replay at case <span className="mono">{it.caseId}</span>, step <span className="mono">{it.stepId}</span>
          {it.uncertain && <> while it changed data; its outcome is unknown and it is never retried</>}. Resuming marks that case blocked and continues with the next one.
        </p>
      )}
      {run.reconcileRequired ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act("Reconcile", () => api.reconcile(run.id, summary.trim())).then((ok) => ok && setSummary(""));
          }}
        >
          <label htmlFor="reconcile-summary">Check the application and describe its actual state</label>
          <textarea id="reconcile-summary" value={summary} maxLength={4000} onChange={(e) => setSummary(e.target.value)} placeholder="e.g. the request was not submitted; nothing to clean up" />
          <button type="submit" disabled={busy !== undefined || !summary.trim()}>
            Record reconciliation
          </button>
        </form>
      ) : (
        it && (
          <button type="button" className="primary" disabled={busy !== undefined} onClick={() => void act("Resume replay", () => api.resumeReplay(run.id))}>
            Resume replay
          </button>
        )
      )}
    </section>
  );
}

/** The checkpoint the replay waits at: the original instruction, the expected state, and the human's confirmation. */
function CheckpointPanel({ run, busy, act }: { run: RunRecord; busy?: string; act: Act }) {
  const cp = run.replay!.checkpoint!;
  const [note, setNote] = useState("");
  const [vars, setVars] = useState<Record<string, string>>({});
  const missing = cp.provides.filter((n) => !vars[n]?.trim());
  return (
    <section className="panel checkpoint" aria-label="Checkpoint">
      <h2>
        Checkpoint <span className="mono">{cp.stepId}</span> <span className="badge warn">waiting for you</span>
      </h2>
      <p>
        <strong>{cp.instruction}</strong>
      </p>
      <p>
        Expected afterwards: {cp.expectedState}
        <span className="muted small">
          {" "}
          · case {cp.caseId} · role {cp.role} · waiting since {fmtTime(cp.since)} · until {fmtTime(cp.until)}
        </span>
      </p>
      <p className="muted small">The browser stays open: do the step there, then confirm. The replay checks the session and the expected state before it continues.</p>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const values = Object.fromEntries(cp.provides.map((n) => [n, vars[n]!.trim()]));
          void act("Confirm checkpoint", () => api.confirmCheckpoint(run.id, cp.stepId, note.trim(), values)).then((ok) => ok && (setNote(""), setVars({})));
        }}
      >
        {cp.provides.map((n) => (
          <label key={n}>
            {n} <input value={vars[n] ?? ""} maxLength={200} onChange={(e) => setVars({ ...vars, [n]: e.target.value })} />
          </label>
        ))}
        <label htmlFor="checkpoint-note">What did you do?</label>
        <textarea id="checkpoint-note" value={note} maxLength={4000} onChange={(e) => setNote(e.target.value)} />
        <button type="submit" className="primary" disabled={busy !== undefined || !note.trim() || missing.length > 0}>
          Confirm checkpoint
        </button>
      </form>
    </section>
  );
}

/** Shows a generated value's shape without the value itself. */
export function redactValue(v: string): string {
  return v.length <= 4 ? "••••" : `${v.slice(0, 2)}${"•".repeat(Math.min(v.length - 2, 10))}`;
}

function ReplayDataPanel({ run }: { run: RunRecord }) {
  const r = run.replay!;
  const params = Object.entries(r.params ?? {});
  const vars = Object.entries(r.vars ?? {});
  if (!r.data && !params.length && !vars.length) return null;
  return (
    <section className="panel" aria-label="Test data">
      <h2>Test data</h2>
      {params.length > 0 && (
        <p>
          Parameters:{" "}
          {params.map(([k, v]) => (
            <span key={k} className="mono">
              {k}={v}{" "}
            </span>
          ))}
        </p>
      )}
      {r.data && (
        <>
          <p className="small">
            seed <span className="mono">{r.data.seed}</span> · clock <span className="mono">{r.data.clock}</span> · namespace <span className="mono">{r.data.namespace}</span>
          </p>
          {r.data.values.length > 0 && (
            <ul className="small">
              {r.data.values.map((v) => (
                <li key={v.stepId}>
                  <span className="mono">{v.stepId}</span> {v.rule}: <span className="mono" title="redacted">{redactValue(v.value)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {vars.length > 0 && <p className="small">Captured: {vars.map(([k, v]) => `${k} (${v.stepId}${v.value === undefined ? ", rejected" : ""})`).join(", ")}</p>}
    </section>
  );
}

const VERDICT: Record<CaseVerdict, { text: string; tone: string }> = {
  fixed: { text: "fixed", tone: "ok" },
  new_failure: { text: "new failure", tone: "bad" },
  unchanged_pass: { text: "unchanged pass", tone: "ok" },
  unchanged_fail: { text: "unchanged fail", tone: "bad" },
  inconclusive: { text: "inconclusive", tone: "warn" },
  not_comparable: { text: "not comparable", tone: "warn" },
  only_in_source: { text: "only in source", tone: "neutral" },
  only_in_replay: { text: "only in replay", tone: "neutral" },
};
const OUTCOME: Record<StepOutcome, string> = { pass: "pass", fail: "fail", not_run: "not run", manual: "manual" };

/** Case and step comparison of a finished replay with its source run, or with another run of the same scenario. */
/** A target as one line: what the replay looks for. */
export function targetText(t: RepairView["before"]): string {
  const own = [t.role && `${t.role}${t.name ? ` "${t.name}"` : ""}`, t.label && `label "${t.label}"`, t.testId && `test ID "${t.testId}"`, t.text && `text "${t.text}"`, t.placeholder && `placeholder "${t.placeholder}"`].filter(Boolean).join(", ");
  const w = t.within;
  if (!w) return `${own}${t.exact ? " (exact)" : ""}`;
  const c = [w.role && `${w.role}${w.name ? ` "${w.name}"` : ""}`, w.label && `label "${w.label}"`, w.testId && `test ID "${w.testId}"`].filter(Boolean).join(", ");
  const has = w.hasText === undefined ? "" : ` with ${"literal" in w.hasText ? `"${w.hasText.literal}"` : "var" in w.hasText ? `{${w.hasText.var}}` : "param" in w.hasText ? `{param ${w.hasText.param}}` : "a computed value"}`;
  return `${own}${t.exact ? " (exact)" : ""} in ${c}${has}`;
}

/**
 * Adaptive replay: targets Claude Code proposed for steps the replay could not find. Approving one
 * saves the change as a new approved revision; nothing is applied before that.
 */
function RepairsPanel({ run, busy, act }: { run: RunRecord; busy?: string; act: Act }) {
  const [repairs, setRepairs] = useState<RepairView[]>([]);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [error, setError] = useState<string>();
  const load = useCallback(
    () =>
      api
        .repairs(run.id)
        .then((r) => (setRepairs(r.repairs), setError(undefined)))
        .catch((e: Error) => setError(e.message)),
    [run.id],
  );
  useEffect(() => void load(), [load, run.lastSeq]);
  // A replay without proposals shows nothing; a listing that failed is retried when the run moves.
  if (!repairs.length) return null;
  const decide = (label: string, fn: () => Promise<unknown>, id: number) => void act(label, fn).then((ok) => ok && (setNotes({ ...notes, [id]: "" }), void load()));
  return (
    <section className="panel repairs" aria-label="Repairs">
      <h2>Proposed repairs</h2>
      <p className="muted small">Claude Code proposed new targets for steps this replay could not find. Approving a repair saves it as a new approved revision of the scenario; replay that revision to check it.</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {repairs.map((r) => (
        <article key={r.id} className="repair" aria-label={`Repair of step ${r.stepId}`}>
          <h3>
            Step <span className="mono">{r.stepId}</span> ({r.op}) in {r.caseId} <span className={`badge ${r.state === "approved" ? "pass" : r.state === "rejected" ? "fail" : "warn"}`}>{r.state}</span>
          </h3>
          <p className="small">
            Failure {r.failure.code}: {r.failure.message}
          </p>
          <dl className="small">
            <dt>Before</dt>
            <dd className="mono">{targetText(r.before)}</dd>
            <dt>After</dt>
            <dd className="mono">{targetText(r.after)}</dd>
            <dt>Why</dt>
            <dd>{r.rationale}</dd>
            {r.probe && (
              <>
                <dt>Probe</dt>
                <dd>{r.probe.ok ? "matched exactly one element when proposed" : `did not match exactly one element (${r.probe.matches})${r.probe.note ? `: ${r.probe.note}` : ""}`}</dd>
              </>
            )}
          </dl>
          {r.changesCheck && (
            <p className="warn" role="note">
              This step's target is what a check reads: the repair changes what is checked.
            </p>
          )}
          <p className="muted small">
            Proposed by {r.proposedBy} at {fmtTime(r.proposedAt)} against r{r.baseRevision}
            {r.decidedBy && ` · ${r.state} by ${r.decidedBy} at ${fmtTime(r.decidedAt!)}`}
            {r.revision && ` · saved as r${r.revision}`}
            {r.note && ` · ${r.note}`}
          </p>
          {r.state === "proposed" && (
            <div className="row">
              <label>
                Note <input value={notes[r.id] ?? ""} maxLength={1000} onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })} />
              </label>{" "}
              <button type="button" className="primary" disabled={busy !== undefined} onClick={() => decide("Approve repair", () => api.approveRepair(run.id, r.id, notes[r.id]?.trim() || undefined), r.id)}>
                Approve repair
              </button>{" "}
              <button type="button" disabled={busy !== undefined || !notes[r.id]?.trim()} title="A rejection needs a note" onClick={() => decide("Reject repair", () => api.rejectRepair(run.id, r.id, notes[r.id]!.trim()), r.id)}>
                Reject
              </button>
            </div>
          )}
        </article>
      ))}
    </section>
  );
}

function ComparisonPanel({ run }: { run: RunRecord }) {
  const [withRun, setWithRun] = useState("");
  const [cmp, setCmp] = useState<RunComparison>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const load = async (e?: FormEvent) => {
    e?.preventDefault();
    setLoading(true);
    setError(undefined);
    try {
      setCmp((await api.compare(run.id, withRun.trim() || undefined)).comparison);
    } catch (err) {
      setCmp(undefined);
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };
  const s = cmp?.summary;
  return (
    <section className="panel comparison" aria-label="Comparison">
      <h2>Compare with an earlier run</h2>
      <form className="row" onSubmit={(e) => void load(e)}>
        <label>
          Run to compare with{" "}
          <input value={withRun} maxLength={64} placeholder={run.replay?.replayOf ?? "source run"} onChange={(e) => setWithRun(e.target.value)} />
        </label>{" "}
        <button type="submit" disabled={loading}>
          {withRun.trim() ? "Compare" : "Compare with source"}
        </button>
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {cmp && s && (
        <>
          <p>
            Against <Link to={`/runs/${encodeURIComponent(cmp.sourceRun)}`}>{cmp.sourceRun}</Link> ({cmp.baseline.kind === "recording" ? "the recorded run" : `a replay of r${cmp.baseline.revision}`}), replay of r{cmp.revision.replay}
            {cmp.revision.changed && <span className="badge warn">revision changed: {cmp.revision.changedCases.join(", ") || "other cases"}</span>}
          </p>
          <p className="small">
            {s.fixed} fixed · {s.new_failure} new failure(s) · {s.unchanged_pass + s.unchanged_fail} unchanged · {s.inconclusive} inconclusive · {s.not_comparable} not comparable · {s.skippedChecks} skipped check(s)
            {(s.interventions.source > 0 || s.interventions.replay > 0) && (
              <>
                {" "}
                · interventions {s.interventions.source} / {s.interventions.replay}
              </>
            )}
          </p>
          <table className="list compact">
            <thead>
              <tr>
                <th>Case</th>
                <th>Source</th>
                <th>Replay</th>
                <th>Verdict</th>
              </tr>
            </thead>
            <tbody>
              {cmp.cases.map((c) => (
                <tr key={c.caseId} data-case={c.caseId}>
                  <td>
                    <span className="mono">{c.caseId}</span> {c.title}
                  </td>
                  <td>{c.source ?? "—"}</td>
                  <td>{c.replay ?? "—"}</td>
                  <td>
                    <span className={`badge ${VERDICT[c.verdict].tone}`}>{VERDICT[c.verdict].text}</span>
                    {c.reasons.map((r, i) => (
                      <div key={i} className="small muted">
                        {r}
                      </div>
                    ))}
                    {c.skippedChecks.length > 0 && (
                      <div className="small">
                        Skipped checks:
                        <ul>
                          {c.skippedChecks.map((k, i) => (
                            <li key={i} className="mono">
                              {k}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {c.steps.some((st) => st.change) && (
                      <ul className="small">
                        {c.steps
                          .filter((st) => st.change)
                          .map((st) => (
                            <li key={st.index}>
                              step {st.replayStepId}: {OUTCOME[st.source]} → {OUTCOME[st.replay]} ({st.change === "fixed" ? "fixed" : "new failure"})
                            </li>
                          ))}
                      </ul>
                    )}
                    {c.interventions.source.length + c.interventions.replay.length > 0 && (
                      <div className="small">
                        Interventions: {[...c.interventions.source.map((x) => `source: ${x.summary}`), ...c.interventions.replay.map((x) => `replay: ${x.summary}`)].join("; ")}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {cmp.notes.map((n, i) => (
            <p key={i} className="muted small">
              {n}
            </p>
          ))}
        </>
      )}
    </section>
  );
}

function DialogNotice({ dialog }: { dialog: unknown }) {
  const d = (dialog ?? {}) as { type?: string; message?: string; sessionId?: string; dialogId?: string };
  return (
    <p className="notice warn" role="status">
      JavaScript {d.type ?? "dialog"} pending in session {d.sessionId ?? "?"}: “{d.message ?? ""}”. The agent must handle it, or you can respond in the browser while paused.
    </p>
  );
}

function PlanPanel({ detail, terminal, busy, act }: { detail: RunDetail; terminal: boolean; busy?: string; act: Act }) {
  const { run } = detail;
  const [comment, setComment] = useState("");
  const awaiting = run.plan.state === "awaiting_approval" && !terminal;
  return (
    <section className="panel">
      <h2>
        Plan{" "}
        <span className="muted">
          revision {run.plan.revision}
          {run.plan.approvedRevision ? ` · approved r${run.plan.approvedRevision}` : ""}
        </span>{" "}
        <span className={`badge ${tone(run.plan.state)}`}>{run.plan.state.replace(/_/g, " ")}</span>
      </h2>
      {detail.plan.trim() ? <Markdown source={detail.plan} /> : <p className="muted">No plan yet.</p>}
      {awaiting && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act("Request changes", () => api.plan(run.id, "request_changes", run.plan.revision, comment.trim() || undefined)).then((ok) => ok && setComment(""));
          }}
        >
          <button type="button" className="primary" disabled={busy !== undefined} onClick={() => void act("Approve plan", () => api.plan(run.id, "approve", run.plan.revision))}>
            Approve plan revision {run.plan.revision}
          </button>
          <textarea aria-label="Requested plan changes" placeholder="Describe the adjustments you want…" value={comment} maxLength={4000} onChange={(e) => setComment(e.target.value)} />
          <button type="submit" disabled={busy !== undefined || !comment.trim()}>
            Request changes
          </button>
        </form>
      )}
    </section>
  );
}

function CasesPanel({ detail, show }: { detail: RunDetail; show: (caseId: string) => void }) {
  const { run } = detail;
  if (!run.cases.length) return null;
  return (
    <section className="panel">
      <h2>Cases</h2>
      <table className="list compact">
        <thead>
          <tr>
            <th>ID</th>
            <th>Title</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {run.cases.map((c) => (
            <tr key={c.id} className={run.currentCaseId === c.id ? "current" : undefined}>
              <td className="mono">
                <button type="button" className="link" title={`Show only the events of ${c.id} in the timeline`} onClick={() => show(c.id)}>
                  {c.id}
                </button>
              </td>
              <td>
                {c.title}
                {c.strategy && <span className="muted"> · {c.strategy}</span>}
                <RuleIds ids={c.rules} />
                {c.note && <div className="muted small">{c.note}</div>}
              </td>
              <td>
                <span className={`badge ${tone(c.result)}`}>{run.currentCaseId === c.id && c.result === "NOT_RUN" ? "in progress" : c.result}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function InstructPanel({ detail, busy, act }: { detail: RunDetail; busy?: string; act: Act }) {
  const [text, setText] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act("Instruct agent", () => api.instruct(detail.run.id, text.trim())).then((ok) => ok && setText(""));
  };
  return (
    <section className="panel">
      <h2>Instructions to the agent</h2>
      {detail.run.instructions.length > 0 && (
        <ul className="instructions">
          {detail.run.instructions.map((i) => (
            <li key={i.id}>
              <span className={`badge ${tone(i.state)}`}>{i.state}</span> {i.text}
              <div className="muted small">
                {i.author} · {fmtTime(i.createdAt)}
                {i.response && <> · agent: {i.response}</>}
              </div>
            </li>
          ))}
        </ul>
      )}
      <form className="stack" onSubmit={submit}>
        <textarea aria-label="Instruction for the agent" placeholder="Instruct the agent (it must acknowledge before further actions)…" value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} />
        <button type="submit" disabled={busy !== undefined || !text.trim()}>
          Instruct Agent
        </button>
      </form>
    </section>
  );
}

function InterventionPanel({ detail, busy, act }: { detail: RunDetail; busy?: string; act: Act }) {
  const [text, setText] = useState("");
  const [session, setSession] = useState("");
  return (
    <section className="panel">
      <h2>Manual intervention</h2>
      <p className="muted small">The run is paused and the browser windows stay open. Describe what you changed; the agent will re-observe and reconcile before continuing.</p>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void act("Record intervention", () => api.intervene(detail.run.id, text.trim(), session || undefined)).then((ok) => ok && setText(""));
        }}
      >
        {detail.run.sessions.length > 1 && (
          <select aria-label="Affected session" value={session} onChange={(e) => setSession(e.target.value)}>
            <option value="">All sessions</option>
            {detail.run.sessions.map((s) => (
              <option key={s.sessionId} value={s.sessionId}>
                {s.sessionId} ({s.role ?? s.profileId})
              </option>
            ))}
          </select>
        )}
        <textarea aria-label="Intervention description" placeholder="e.g. Closed the cookie banner and logged in again" value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} />
        <button type="submit" disabled={busy !== undefined || !text.trim()}>
          Record intervention
        </button>
      </form>
    </section>
  );
}

function NotePanel({ runId, selectedSeq, clear, busy, act }: { runId: string; selectedSeq?: number; clear: () => void; busy?: string; act: Act }) {
  const [text, setText] = useState("");
  return (
    <section className="panel">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void act("Add note", () => api.note(runId, text.trim(), selectedSeq)).then((ok) => {
            if (ok) {
              setText("");
              clear();
            }
          });
        }}
      >
        <label>
          Add note {selectedSeq ? <>on event #{selectedSeq} <button type="button" className="link" onClick={clear}>(current position instead)</button></> : "at the current position"}
        </label>
        <textarea aria-label="Note" placeholder="Annotation for the report (not a command to the agent)…" value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} />
        <button type="submit" disabled={busy !== undefined || !text.trim()}>
          Add Note
        </button>
      </form>
    </section>
  );
}

const TYPE_LABEL: Record<string, string> = {
  action: "step",
  assertion: "assert",
  "case.result": "result",
  "case.started": "case",
  "instruction.queued": "instruction",
  "instruction.delivered": "delivered",
  "instruction.acknowledged": "acknowledged",
};

/** Events that need attention: defects, uncertain operations, and anything with a failing or warning status. */
/** A human pause or instruction is not a problem of the application under test. */
export const isProblem = (e: RunEvent) => e.actor !== "human" && (e.type === "defect" || e.type === "uncertain" || (e.status !== undefined && ["bad", "warn"].includes(tone(e.status))));

/** Which timeline events are shown: all, only problems, or the events of one case. */
type Shown = "all" | "problems" | string;

function Timeline(props: { runId: string; events: RunEvent[]; selectedSeq?: number; select: (seq?: number) => void; cases: RunRecord["cases"]; shown: Shown; setShown: (s: Shown) => void }) {
  const { runId, selectedSeq, select, cases, shown, setShown } = props;
  const problems = props.events.filter(isProblem).length;
  const events = shown === "all" ? props.events : shown === "problems" ? props.events.filter(isProblem) : props.events.filter((e) => e.caseId === shown);
  const [follow, setFollow] = useState(true);
  const [preview, setPreview] = useState<string>();
  /** Cases whose events are folded into one line. New cases start open. */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setCollapsed((old) => {
    const next = new Set(old);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const caseIds = [...new Set(events.flatMap((e) => (e.caseId ? [e.caseId] : [])))];
  const list = useRef<HTMLOListElement>(null);
  const following = useRef(follow);
  following.current = follow;
  /** Where the last automatic scroll put the list: a scroll event at or below it is not the human's. */
  const autoTop = useRef(0);
  // Scroll the list itself (not the page) to its real end. Thumbnails load later and make the list
  // taller, so each loaded image scrolls again while following.
  const toEnd = useCallback(() => {
    const el = list.current;
    if (!el || !following.current) return;
    el.scrollTop = el.scrollHeight;
    autoTop.current = el.scrollTop;
  }, []);
  useEffect(toEnd, [events.length, follow, toEnd]);
  /** Scrolling up stops following; scrolling back to the end follows again. */
  const onScroll = () => {
    const el = list.current;
    if (!el) return;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (atEnd) {
      if (!following.current) setFollow(true);
    } else if (following.current && el.scrollTop < autoTop.current - 2) setFollow(false);
  };
  return (
    <section className="panel timeline">
      <h2>
        Timeline <span className="muted">{shown === "all" ? `${events.length} events` : `${events.length} of ${props.events.length} events`}</span>
        <select aria-label="Show events" value={shown} onChange={(e) => setShown(e.target.value)}>
          <option value="all">All events</option>
          <option value="problems">Problems ({problems})</option>
          {cases.map((c) => (
            <option key={c.id} value={c.id}>
              Case {c.id}
            </option>
          ))}
        </select>
        {shown !== "all" && (
          <button type="button" className="link small" onClick={() => setShown("all")}>
            Show all
          </button>
        )}
        <label className="toggle small">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> follow
        </label>
        {caseIds.length > 0 && (
          <span className="fold-all">
            <button type="button" className="link small" disabled={collapsed.size === 0} onClick={() => setCollapsed(new Set())}>
              Expand all
            </button>
            <button type="button" className="link small" disabled={caseIds.every((id) => collapsed.has(id))} onClick={() => setCollapsed(new Set(caseIds))}>
              Collapse all
            </button>
          </span>
        )}
      </h2>
      {events.length === 0 && props.events.length > 0 && <p className="muted">No events match.</p>}
      <ol className="events" ref={list} onScroll={onScroll}>
        {segments(events).map((g) => {
          const item = (e: RunEvent) => <EventItem key={e.seq} e={e} runId={runId} selected={selectedSeq === e.seq} select={select} preview={setPreview} loaded={toEnd} inCase={Boolean(g.caseId)} />;
          if (!g.caseId) return item(g.events[0]!);
          const c = cases.find((x) => x.id === g.caseId);
          const open = !collapsed.has(g.caseId);
          const bad = g.events.filter(isProblem).length;
          return (
            <li key={`g${g.events[0]!.seq}`} className={`case-group${open ? " open" : ""}`}>
              <button type="button" className="case-head" aria-expanded={open} onClick={() => toggle(g.caseId!)}>
                <span aria-hidden="true">{open ? "▾" : "▸"}</span> <span className="mono">{g.caseId}</span> {c && <span className="case-title">{c.title}</span>}
                {c && c.result !== "NOT_RUN" && <span className={`badge ${tone(c.result)}`}>{c.result}</span>}
                {bad > 0 && <span className="badge bad">{bad} problem{bad > 1 ? "s" : ""}</span>}
                <span className="muted small">{g.events.length} event{g.events.length > 1 ? "s" : ""}</span>
              </button>
              {open && <ol className="events-in-case">{g.events.map(item)}</ol>}
            </li>
          );
        })}
      </ol>
      {preview && (/\.json$/i.test(preview) ? <ApiEvidenceView url={api.fileUrl(runId, preview)} name={preview} close={() => setPreview(undefined)} /> : <ImagePreview url={api.fileUrl(runId, preview)} name={preview} close={() => setPreview(undefined)} />)}
    </section>
  );
}

/** One timeline event; a click on its number selects it for a note. */
function EventItem({ e, runId, selected, select, preview, loaded, inCase }: { e: RunEvent; runId: string; selected: boolean; inCase?: boolean; select: (seq?: number) => void; preview: (rel: string) => void; loaded: () => void }) {
  return (
    <li className={`ev ev-${e.type.replace(/\./g, "-")} actor-${e.actor}${selected ? " selected" : ""}`} data-seq={e.seq}>
      <button type="button" className="seq" title="Attach a note to this event" onClick={() => select(selected ? undefined : e.seq)}>
        #{e.seq}
      </button>
      <span className="muted small">{fmtClock(e.ts)}</span> <span className={`actor ${e.actor}`}>{e.actor}</span> <span className="type">{TYPE_LABEL[e.type] ?? e.type}</span>
      {e.status && <span className={`badge ${tone(e.status)}`}>{e.status}</span>}
      {e.caseId && !inCase && <span className="mono small">{e.caseId}</span>}
      {e.sessionId && <span className="muted small">[{e.role ? `${e.role}/` : ""}{e.sessionId}]</span>}
      {e.refSeq && e.type === "note" && <span className="muted small">→ #{e.refSeq}</span>}
      <RuleIds ids={e.rules} />
      {httpOf(e) ? <HttpLine e={e} /> : <div className="summary">{e.summary}</div>}
      {(e.expected || e.actual) && (
        <div className="small">
          {e.expected && <div>expected: {e.expected}</div>}
          {e.actual && <div>actual: {e.actual}</div>}
        </div>
      )}
      {e.evidence?.length ? (
      <div className="evidence-list">
      {e.evidence.map((rel) =>
        /\.(png|jpe?g|webp)$/i.test(rel) ? (
          <a
            key={rel}
            href={api.fileUrl(runId, rel)}
            target="_blank"
            rel="noopener noreferrer"
            className="evidence"
            onClick={(ev) => {
              // A plain click opens the preview; Ctrl/Cmd/middle click still opens a new tab.
              if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
              ev.preventDefault();
              preview(rel);
            }}
          >
            <img src={api.fileUrl(runId, rel)} alt={rel} loading="lazy" onLoad={loaded} />
          </a>
        ) : /^api\/.*\.json$/i.test(rel) ? (
          <a
            key={rel}
            href={api.fileUrl(runId, rel)}
            target="_blank"
            rel="noopener noreferrer"
            className="evidence"
            onClick={(ev) => {
              if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
              ev.preventDefault();
              preview(rel);
            }}
          >
            request and response
          </a>
        ) : /\.zip$/i.test(rel) ? (
          // Traces are not served over HTTP: they hold full page snapshots and network data.
          <code key={rel} className="evidence" title="Open locally with npx playwright show-trace">
            {rel}
          </code>
        ) : (
          <a key={rel} href={api.fileUrl(runId, rel)} target="_blank" rel="noopener noreferrer" className="evidence">
            {rel}
          </a>
        ),
      )}
      </div>
      ) : null}
    </li>
  );
}

interface HttpData {
  method: string;
  pathTemplate: string;
  status: number;
  ms: number;
  auth?: string;
  schema?: string;
  undocumented?: boolean;
}

/** The `data.http` of an API event, when it has the fields a row needs. */
export function httpOf(e: RunEvent): HttpData | undefined {
  const h = e.data?.http as Partial<HttpData> | undefined;
  return h && typeof h.method === "string" && typeof h.pathTemplate === "string" && typeof h.status === "number" ? (h as HttpData) : undefined;
}

const statusClass = (s: number) => (s >= 500 ? "bad" : s >= 400 ? "warn" : s >= 300 ? "muted" : "ok");

/** `POST /orders → 201 · 84 ms · approver`, then what the summary adds (the checks). */
function HttpLine({ e }: { e: RunEvent }) {
  const h = httpOf(e)!;
  const rest = e.summary.replace(/^\S+ \S+ → \d{3} · \d+ ms( · )?/, "");
  return (
    <div className="summary http-line">
      <span className="mono http-method">{h.method}</span> <span className="mono http-path">{h.pathTemplate}</span> → <span className={`badge http-status ${statusClass(h.status)}`}>{h.status}</span> · {h.ms} ms
      {h.auth && <> · <span className="http-auth">{h.auth}</span></>}
      {h.schema === "invalid" && <> · <span className="badge bad">schema</span></>}
      {h.undocumented && <> · <span className="badge warn">undocumented</span></>}
      {rest && rest !== e.summary && <div className="muted small">{rest}</div>}
    </div>
  );
}

/**
 * Consecutive events of one case form a group. Events with no case (a pause, an instruction, a note)
 * stay in the group of the case that is open, until its result; run events always stand alone.
 */
type Segment = { caseId?: string; events: RunEvent[] };
export function segments(events: RunEvent[]): Segment[] {
  const out: Segment[] = [];
  let open: Segment | undefined;
  for (const e of events) {
    if (e.caseId ? open?.caseId === e.caseId : open && !e.type.startsWith("run.")) open!.events.push(e);
    else if (e.caseId) out.push((open = { caseId: e.caseId, events: [e] }));
    else {
      open = undefined;
      out.push({ events: [e] });
    }
    if (e.type === "case.result") open = undefined;
  }
  return out;
}

function ImagePreview({ url, name, close }: { url: string; name: string; close: () => void }) {
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeButton.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && close()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={name}>
        <div className="modal-bar">
          <span className="mono small">{name}</span>
          <a href={url} target="_blank" rel="noopener noreferrer">
            Open full image in new tab
          </a>
          <button type="button" ref={closeButton} onClick={close}>
            Close
          </button>
        </div>
        <img src={url} alt={name} />
      </div>
    </div>
  );
}

interface EvidenceMessage {
  method?: string;
  url?: string;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: unknown;
  bytes?: number;
  truncated?: boolean;
}

/** The redacted request and response of an API event (plan 004 §8.3); the file holds no credential. */
function ApiEvidenceView({ url, name, close }: { url: string; name: string; close: () => void }) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const [data, setData] = useState<{ request?: EvidenceMessage; response?: EvidenceMessage; redirects?: { status: number; url: string }[]; timing?: { start: string; ms: number } }>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    closeButton.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  useEffect(() => {
    let live = true;
    fetch(url)
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = JSON.parse(await r.text());
        if (live) setData(d);
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [url]);
  const part = (title: string, m: EvidenceMessage | undefined, line: string) =>
    m && (
      <section className="api-part">
        <h3>{title}</h3>
        <div className="mono api-line">{line}</div>
        {m.headers && Object.keys(m.headers).length > 0 && (
          <dl className="facts api-headers">
            {Object.entries(m.headers).map(([k, v]) => (
              <Fragment key={k}>
                <dt className="mono">{k}</dt>
                <dd className="mono">{v}</dd>
              </Fragment>
            ))}
          </dl>
        )}
        {m.body !== undefined && <pre className="api-body">{typeof m.body === "string" ? m.body : JSON.stringify(m.body, null, 2)}</pre>}
        {m.truncated && <p className="muted small">The body was larger than the size limit; {m.bytes} bytes.</p>}
      </section>
    );
  return (
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && close()}>
      <div className="modal api-evidence" role="dialog" aria-modal="true" aria-label={name}>
        <div className="modal-bar">
          <span className="mono small">{name}</span>
          <a href={url} target="_blank" rel="noopener noreferrer">
            Open as text
          </a>
          <button type="button" ref={closeButton} onClick={close}>
            Close
          </button>
        </div>
        <div className="api-evidence-body">
          {error && <p className="error">Could not read the evidence: {error}</p>}
          {!data && !error && <p className="muted">Loading…</p>}
          {data && (
            <>
              {part("Request", data.request, `${data.request?.method ?? ""} ${data.request?.url ?? ""}`)}
              {data.redirects && data.redirects.length > 0 && (
                <section className="api-part">
                  <h3>Redirects</h3>
                  <ol className="mono small">
                    {data.redirects.map((r, i) => (
                      <li key={i}>
                        {r.status} → {r.url}
                      </li>
                    ))}
                  </ol>
                </section>
              )}
              {part("Response", data.response, `${data.response?.status ?? ""} ${data.response?.statusText ?? ""}${data.timing ? ` · ${data.timing.ms} ms` : ""}`)}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Knowledge rule IDs a case, assertion or defect refers to. */
function RuleIds({ ids }: { ids?: string[] | undefined }) {
  if (!ids?.length) return null;
  return (
    <span className="rules small" title="Knowledge rules">
      {ids.map((id) => (
        <span key={id} className="mono rule-id">
          {id}
        </span>
      ))}
    </span>
  );
}
