import { useEffect, useState } from "react";
import type { RunSummary } from "../../shared/api.js";
import type { ScenarioMeta } from "../../shared/scenario.js";
import { api } from "../api.js";
import { fmtTime, tone } from "../format.js";
import { Counts } from "../components/Counts.js";
import { duration } from "../../shared/duration.js";
import { Link, navigate } from "../router.js";

export function SuitePage({ suiteId }: { suiteId: string }) {
  const [data, setData] = useState<{ suite: { id: string; name: string }; runs: RunSummary[]; total: number } | null>(null);
  const [limit, setLimit] = useState(50);
  const [scenarios, setScenarios] = useState<ScenarioMeta[]>([]);
  const [error, setError] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  useEffect(() => {
    void api
      .scenarios(suiteId)
      .then((r) => setScenarios(r.scenarios))
      .catch(() => setScenarios([]));
  }, [suiteId]);
  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .suite(suiteId, limit)
        .then((r) => alive && (setData(r), setError(undefined)))
        .catch((e: Error) => alive && setError(e.message));
    void load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [suiteId, limit]);
  return (
    <section>
      <nav className="crumbs">
        <Link to="/">Test Suites</Link> › <span>{data?.suite.name ?? suiteId}</span>
      </nav>
      <h1>{data?.suite.name ?? "Suite"}: Test Runs</h1>
      {data && (
        <div className="actions">
          <button
            type="button"
            className="danger"
            disabled={deleting}
            onClick={() => {
              if (!window.confirm(`Delete the suite "${data.suite.name}" with all its ${data.total} runs and their files? You cannot undo this.`)) return;
              setDeleting(true);
              api
                .deleteSuite(suiteId)
                .then(() => navigate("/"))
                .catch((e: Error) => (setError(e.message), setDeleting(false)));
            }}
          >
            Delete suite
          </button>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {data && (
        <table className="list">
          <thead>
            <tr>
              <th>Run</th>
              <th>Started</th>
              <th>Duration</th>
              <th>Status</th>
              <th>Results</th>
            </tr>
          </thead>
          <tbody>
            {data.runs.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link to={`/runs/${encodeURIComponent(r.id)}`}>{r.name}</Link> <span className="muted mono">{r.id}</span>
                  {r.replay && (
                    <div className="small">
                      <span className="badge neutral">replay</span>
                      <Link to={`/scenarios/${encodeURIComponent(r.replay.scenarioId)}`}>
                        {r.replay.scenarioId} r{r.replay.revision}
                      </Link>
                      {r.replay.replayOf && (
                        <>
                          {" "}
                          · source <Link to={`/runs/${encodeURIComponent(r.replay.replayOf)}`}>{r.replay.replayOf}</Link>
                        </>
                      )}
                    </div>
                  )}
                </td>
                <td>{fmtTime(r.startedAt)}</td>
                <td>{r.endedAt ? duration(r.startedAt, r.endedAt) : <span className="muted">—</span>}</td>
                <td>
                  <span className={`badge ${tone(r.lifecycle)}`}>{r.lifecycle}</span>
                  {r.lifecycle === "active" && <span className={`badge ${tone(r.control)}`}>{r.control}</span>}
                  {r.executing && <span className="badge warn">executing</span>}
                </td>
                <td>
                  <Counts counts={r.counts} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data && data.runs.length < data.total && (
        <p>
          <span className="muted small">
            {data.runs.length} of {data.total} runs.{" "}
          </span>
          <button type="button" onClick={() => setLimit(limit + 50)}>
            Show more
          </button>
        </p>
      )}
      {scenarios.length > 0 && (
        <>
          <h2>Scenarios</h2>
          <table className="list">
            <thead>
              <tr>
                <th>Scenario</th>
                <th>Revisions</th>
                <th>Source run</th>
              </tr>
            </thead>
            <tbody>
              {scenarios.map((sc) => {
                const approved = sc.revisions.filter((r) => r.state === "approved").map((r) => r.revision);
                return (
                  <tr key={sc.id}>
                    <td>
                      <Link to={`/scenarios/${encodeURIComponent(sc.id)}`}>{sc.title}</Link> <span className="muted mono">{sc.id}</span>
                    </td>
                    <td>
                      {sc.revisions.length} · {approved.length ? `approved r${approved.at(-1)}` : <span className="badge warn">none approved</span>}
                    </td>
                    <td>{sc.sourceRun ? <Link to={`/runs/${encodeURIComponent(sc.sourceRun)}`}>{sc.sourceRun}</Link> : <span className="muted">none</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
