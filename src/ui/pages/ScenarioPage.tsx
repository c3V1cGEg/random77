import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { PreflightCheck, PreflightCheckId, PreflightResult } from "../../shared/preflight.js";
import type { ScenarioMeta } from "../../shared/scenario.js";
import { api, ApiError } from "../api.js";
import { fmtTime, tone } from "../format.js";
import { Link, navigate } from "../router.js";

/** What the human can do about a failed or questionable preflight check. */
const FIX: Record<PreflightCheckId, string> = {
  scenario: "Open an existing scenario from the suite page.",
  approval: "Review the revision and approve it below, or pick an approved revision.",
  gaps: "Resolve each gap in a new revision: edit the step or turn it into a checkpoint.",
  params: "Enter a value for each missing parameter below and check again.",
  environment: "Add the origin to the scenario's environment or to the allowed origins in the configuration.",
  production: "Production origins need an explicit allowance in the configuration before a replay may change data there.",
  roles: "Configure the profile for each role, or close the browser that holds its profile.",
  secrets: "Set the environment variable and list it in replay.secretEnv in the configuration.",
  data: "Correct the seed (8 to 64 letters, digits, '_' or '-') or the clock (ISO date and time).",
  cleanup: "Mark the variables cleanup steps use as owned, or change the cleanup policy in a new revision.",
  suite: "The scenario's suite is missing; restore it or recreate the scenario.",
  busy: "Wait for the executing run to finish, or pause or stop it from its run page.",
};

/** A scenario: its revisions, approval, and the preflight of a replay with parameters and confirmation. */
export function ScenarioPage({ scenarioId, revision: wanted }: { scenarioId: string; revision?: number }) {
  const [meta, setMeta] = useState<ScenarioMeta>();
  const [rev, setRev] = useState<number>();
  const [params, setParams] = useState<Record<string, string>>({});
  const [seed, setSeed] = useState("");
  const [clock, setClock] = useState("");
  const [pf, setPf] = useState<PreflightResult>();
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();

  const loadMeta = useCallback(
    () =>
      api
        .scenario(scenarioId)
        .then(({ scenario }) => {
          setMeta(scenario);
          setRev((r) => r ?? wanted ?? [...scenario.revisions].reverse().find((x) => x.state === "approved")?.revision ?? scenario.revisions.at(-1)!.revision);
        })
        .catch((e: Error) => setError(e.message)),
    [scenarioId, wanted],
  );
  useEffect(() => void loadMeta(), [loadMeta]);

  const request = () => {
    const data = { ...(seed.trim() ? { seed: seed.trim() } : {}), ...(clock.trim() ? { clock: clock.trim() } : {}) };
    const given = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== ""));
    return { ...(rev ? { revision: rev } : {}), ...(Object.keys(given).length ? { params: given } : {}), ...(Object.keys(data).length ? { data } : {}) };
  };
  // The preflight re-runs when the revision changes, and on demand with the parameters as currently entered.
  const latest = useRef(request);
  latest.current = request;
  const check = useCallback(async () => {
    if (!rev) return;
    try {
      setPf((await api.preflight(scenarioId, latest.current())).preflight);
      setConfirmed(false);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [scenarioId, rev]);
  useEffect(() => void check(), [check]);

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError(`${label}: ${(e as Error).message}`);
      if (e instanceof ApiError && e.preflight) setPf(e.preflight);
    } finally {
      setBusy(undefined);
    }
  };

  const start = (e: FormEvent) => {
    e.preventDefault();
    void act("Start replay", async () => {
      const { run } = await api.startReplay(scenarioId, request());
      navigate(`/runs/${encodeURIComponent(run.id)}`);
    });
  };

  const current = meta?.revisions.find((r) => r.revision === rev);
  return (
    <section className="scenario">
      <nav className="crumbs">
        <Link to="/">Test Suites</Link>
        {meta && (
          <>
            {" "}
            › <Link to={`/suites/${encodeURIComponent(meta.suiteId)}`}>{meta.suiteId}</Link> › <span>{meta.title}</span>
          </>
        )}
      </nav>
      <h1>Scenario: {meta?.title ?? scenarioId}</h1>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {meta && (
        <p className="muted">
          <span className="mono">{meta.id}</span>
          {meta.sourceRun && (
            <>
              {" "}
              · recorded in run <Link to={`/runs/${encodeURIComponent(meta.sourceRun)}`}>{meta.sourceRun}</Link>
            </>
          )}
        </p>
      )}
      <div className="grid">
        <div className="col">
          {meta && (
            <section className="panel">
              <h2>Revisions</h2>
              <table className="list compact">
                <thead>
                  <tr>
                    <th>Revision</th>
                    <th>State</th>
                    <th>Gaps</th>
                    <th>Created</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {meta.revisions.map((r) => (
                    <tr key={r.revision} className={r.revision === rev ? "current" : undefined}>
                      <td>
                        <button type="button" className="link" onClick={() => setRev(r.revision)} aria-pressed={r.revision === rev}>
                          r{r.revision}
                        </button>
                        {r.note && <div className="muted small">{r.note}</div>}
                      </td>
                      <td>
                        <span className={`badge ${tone(r.state)}`}>{r.state}</span>
                        {r.approvedBy && <span className="muted small">by {r.approvedBy}</span>}
                      </td>
                      <td>{r.gaps.length}</td>
                      <td className="small">
                        {r.createdBy} · {fmtTime(r.createdAt)}
                      </td>
                      <td>
                        {r.state === "draft" && r.gaps.length === 0 && (
                          <button type="button" disabled={busy !== undefined} onClick={() => void act("Approve", async () => (await api.approve(meta.id, r.revision), await loadMeta(), await check()))}>
                            Approve r{r.revision}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          {current && current.gaps.length > 0 && (
            <section className="panel">
              <h2>Gaps in r{current.revision}</h2>
              <ul>
                {current.gaps.map((g, i) => (
                  <li key={i}>
                    <span className="badge warn">{g.code}</span> {g.message}
                    {g.stepId && <span className="muted mono"> step {g.stepId}</span>}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        <div className="col">{pf && <Preflight pf={pf} />}</div>
      </div>
      {pf && (
        <form className="panel stack" onSubmit={start} aria-label="Start replay">
          <h2>Replay r{pf.revision ?? rev}</h2>
          {pf.params.map((p) => (
            <label key={p.name}>
              {p.name}
              {p.required && " (required)"}{" "}
              <input value={params[p.name] ?? ""} placeholder={p.source === "default" ? p.value : ""} maxLength={500} onChange={(e) => setParams({ ...params, [p.name]: e.target.value })} />
            </label>
          ))}
          <details>
            <summary>Reproduce earlier test data</summary>
            <label>
              Seed <input value={seed} maxLength={64} onChange={(e) => setSeed(e.target.value)} />
            </label>{" "}
            <label>
              Clock <input value={clock} maxLength={40} placeholder="2026-01-01T00:00:00Z" onChange={(e) => setClock(e.target.value)} />
            </label>
          </details>
          <button type="button" disabled={busy !== undefined} onClick={() => void act("Check", check)}>
            Check again
          </button>
          <label className="toggle">
            <input type="checkbox" checked={confirmed} disabled={!pf.ok} onChange={(e) => setConfirmed(e.target.checked)} /> I reviewed the preflight
            {pf.mutatingSteps > 0 && <> and accept {pf.mutatingSteps} step(s) that change data</>}
          </label>
          <button type="submit" className="primary" disabled={!pf.ok || !confirmed || busy !== undefined}>
            Start replay
          </button>
          {!pf.ok && <p className="muted">The replay cannot start until the failed checks are fixed.</p>}
        </form>
      )}
    </section>
  );
}

function Preflight({ pf }: { pf: PreflightResult }) {
  const problems = pf.checks.filter((c) => c.status !== "pass");
  return (
    <section className="panel" aria-label="Preflight">
      <h2>
        Preflight <span className={`badge ${pf.ok ? "ok" : "bad"}`}>{pf.ok ? "ready" : "blocked"}</span>
      </h2>
      {problems.length > 0 && (
        <ul className="blockers">
          {problems.map((c) => (
            <Blocker key={c.id} c={c} />
          ))}
        </ul>
      )}
      <dl className="facts">
        <dt>Source run</dt>
        <dd>{pf.sourceRun ? <Link to={`/runs/${encodeURIComponent(pf.sourceRun)}`}>{pf.sourceRun}</Link> : "none"}</dd>
        <dt>Revision</dt>
        <dd>{pf.revision ? `r${pf.revision}` : "none approved"}</dd>
        <dt>Environment</dt>
        <dd>
          {pf.environment.origins.join(", ") || "none"}
          {pf.environment.production.length > 0 && <span className="badge warn">production: {pf.environment.production.join(", ")}</span>}
        </dd>
        <dt>Roles</dt>
        <dd>
          {pf.roles.map((r) => (
            <div key={r.id}>
              {r.id} → profile {r.profileId} <span className={`badge ${r.available ? "ok" : "bad"}`}>{r.available ? "available" : "unavailable"}</span>
              {r.note && <span className="muted small"> {r.note}</span>}
            </div>
          ))}
        </dd>
        <dt>Test data</dt>
        <dd>
          {pf.data.generated.length} generated value(s){pf.data.generated.length > 0 && <> ({[...new Set(pf.data.generated.map((g) => g.kind))].join(", ")})</>}
          {pf.data.secrets.length > 0 && <> · secrets from the environment: {pf.data.secrets.join(", ")}</>}
          {pf.data.seed && <> · seed {pf.data.seed}</>}
          {pf.data.clock && <> · clock {pf.data.clock}</>}
        </dd>
        <dt>Checkpoints</dt>
        <dd>
          {pf.checkpoints.length === 0
            ? "none"
            : pf.checkpoints.map((c) => (
                <div key={c.stepId}>
                  <span className="mono">{c.stepId}</span>: {c.instruction} <span className="muted">(expected: {c.expectedState})</span>
                </div>
              ))}
        </dd>
        <dt>Risks</dt>
        <dd>
          {pf.mutatingSteps} step(s) change data · cleanup {pf.cleanup.policy.replace("_", " ")} ({pf.cleanup.steps} step(s))
        </dd>
        <dt>Gaps</dt>
        <dd>{pf.gaps.length === 0 ? "none" : pf.gaps.map((g, i) => <div key={i}>{g.code}: {g.message}</div>)}</dd>
      </dl>
    </section>
  );
}

function Blocker({ c }: { c: PreflightCheck }) {
  return (
    <li className={`blocker ${c.status}`}>
      <span className={`badge ${c.status === "fail" ? "bad" : "warn"}`}>{c.status === "fail" ? "blocked" : "check"}</span> <strong>{c.id}</strong>: {c.message}
      <div className="small">What to do: {FIX[c.id]}</div>
    </li>
  );
}
