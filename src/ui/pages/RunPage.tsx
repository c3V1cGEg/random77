import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { ControlAction, RunDetail } from "../../shared/api.js";
import type { RunEvent } from "../../shared/events.js";
import { api } from "../api.js";
import { Markdown } from "../components/Markdown.js";
import { countsText, fmtClock, fmtTime, tone } from "../format.js";
import { Link } from "../router.js";
import { useRunStream } from "../useRunStream.js";

type Act = (label: string, fn: () => Promise<unknown>) => Promise<boolean>;

export function RunPage({ runId }: { runId: string }) {
  const { events, summary, connected } = useRunStream(runId);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [selectedSeq, setSelectedSeq] = useState<number>();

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
      <header className="run-head">
        <h1>{run.name}</h1>
        <div className="badges">
          <span className={`badge ${tone(lifecycle)}`}>{lifecycle}</span>
          {!terminal && <span className={`badge ${tone(control)}`}>{control}</span>}
          {run.stepMode && !terminal && <span className="badge warn">step mode</span>}
          <span className="badge neutral">{run.mode}</span>
          {executing && <span className="badge warn" aria-live="polite">executing browser operation…</span>}
          {!terminal && <span className={`badge ${attached ? "ok" : "neutral"}`}>{attached ? "agent attached" : "no agent attached"}</span>}
          <span className={`badge ${connected ? "ok" : "warn"}`} title="Live timeline connection">{connected ? "live" : "reconnecting…"}</span>
        </div>
        <p className="muted">
          <span className="mono">{run.id}</span> · started {fmtTime(run.startedAt)}
          {run.endedAt && <> · ended {fmtTime(run.endedAt)}</>} · {countsText(counts)}
          {run.environment && <> · {run.environment}</>}
        </p>
        {run.outcome && <p>Outcome: {run.outcome}</p>}
      </header>
      {error && (
        <p className="error" role="alert">
          {error}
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

      <div className="grid">
        <div className="col">
          <PlanPanel detail={detail} terminal={terminal} busy={busy} act={act} />
          <CasesPanel detail={detail} />
          {!terminal && <InstructPanel detail={detail} busy={busy} act={act} />}
          {!terminal && control === "PAUSED" && !executing && <InterventionPanel detail={detail} busy={busy} act={act} />}
        </div>
        <div className="col">
          <NotePanel runId={runId} selectedSeq={selectedSeq} clear={() => setSelectedSeq(undefined)} busy={busy} act={act} />
          <Timeline runId={runId} events={events} selectedSeq={selectedSeq} select={setSelectedSeq} />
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

function CasesPanel({ detail }: { detail: RunDetail }) {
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
              <td className="mono">{c.id}</td>
              <td>
                {c.title}
                {c.strategy && <span className="muted"> · {c.strategy}</span>}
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

function Timeline({ runId, events, selectedSeq, select }: { runId: string; events: RunEvent[]; selectedSeq?: number; select: (seq?: number) => void }) {
  const [follow, setFollow] = useState(true);
  const end = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (follow) end.current?.scrollIntoView?.({ block: "nearest" });
  }, [events.length, follow]);
  return (
    <section className="panel timeline">
      <h2>
        Timeline <span className="muted">{events.length} events</span>
        <label className="toggle small">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> follow
        </label>
      </h2>
      <ol className="events">
        {events.map((e) => (
          <li key={e.seq} className={`ev ev-${e.type.replace(/\./g, "-")} actor-${e.actor}${selectedSeq === e.seq ? " selected" : ""}`} data-seq={e.seq}>
            <button type="button" className="seq" title="Attach a note to this event" onClick={() => select(selectedSeq === e.seq ? undefined : e.seq)}>
              #{e.seq}
            </button>
            <span className="muted small">{fmtClock(e.ts)}</span> <span className={`actor ${e.actor}`}>{e.actor}</span> <span className="type">{TYPE_LABEL[e.type] ?? e.type}</span>
            {e.status && <span className={`badge ${tone(e.status)}`}>{e.status}</span>}
            {e.caseId && <span className="mono small">{e.caseId}</span>}
            {e.sessionId && <span className="muted small">[{e.role ? `${e.role}/` : ""}{e.sessionId}]</span>}
            {e.refSeq && e.type === "note" && <span className="muted small">→ #{e.refSeq}</span>}
            <div className="summary">{e.summary}</div>
            {(e.expected || e.actual) && (
              <div className="small">
                {e.expected && <div>expected: {e.expected}</div>}
                {e.actual && <div>actual: {e.actual}</div>}
              </div>
            )}
            {e.evidence?.map((rel) =>
              /\.(png|jpe?g|webp)$/i.test(rel) ? (
                <a key={rel} href={api.fileUrl(runId, rel)} target="_blank" rel="noopener noreferrer" className="evidence">
                  <img src={api.fileUrl(runId, rel)} alt={rel} loading="lazy" />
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
          </li>
        ))}
        <li ref={end} aria-hidden="true" />
      </ol>
    </section>
  );
}
