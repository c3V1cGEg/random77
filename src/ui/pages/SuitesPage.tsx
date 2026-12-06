import { useEffect, useState } from "react";
import type { SuiteSummary } from "../../shared/api.js";
import { api } from "../api.js";
import { fmtTime, tone } from "../format.js";
import { Link } from "../router.js";
import { Counts } from "../components/Counts.js";

export function SuitesPage() {
  const [suites, setSuites] = useState<SuiteSummary[] | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .suites()
        .then((r) => alive && (setSuites(r.suites), setError(undefined)))
        .catch((e: Error) => alive && setError(e.message));
    void load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  return (
    <section>
      <h1>Test Suites</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {suites === null ? (
        <p className="muted">Loading…</p>
      ) : suites.length === 0 ? (
        <p className="muted">No test runs yet. Ask the agent to start one.</p>
      ) : (
        <table className="list">
          <thead>
            <tr>
              <th>Suite</th>
              <th>Latest run</th>
              <th>Latest results</th>
              <th>Last run</th>
              <th>Runs</th>
            </tr>
          </thead>
          <tbody>
            {suites.map((s) => (
              <tr key={s.id}>
                <td>
                  <Link to={`/suites/${encodeURIComponent(s.id)}`}>{s.name}</Link>
                </td>
                <td>
                  {s.latestRunId ? (
                    <Link to={`/runs/${encodeURIComponent(s.latestRunId)}`} className="badge-link">
                      <span className={`badge ${tone(s.latestStatus)}`}>{s.latestStatus}</span>
                    </Link>
                  ) : (
                    <span className={`badge ${tone(s.latestStatus)}`}>{s.latestStatus}</span>
                  )}
                </td>
                <td>{s.latestCounts && <Counts counts={s.latestCounts} />}</td>
                <td>{fmtTime(s.lastRunAt)}</td>
                <td>{s.runCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
