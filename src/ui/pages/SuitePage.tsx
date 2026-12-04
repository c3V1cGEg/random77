import { useEffect, useState } from "react";
import type { RunSummary } from "../../shared/api.js";
import { api } from "../api.js";
import { countsText, fmtTime, tone } from "../format.js";
import { Link } from "../router.js";

export function SuitePage({ suiteId }: { suiteId: string }) {
  const [data, setData] = useState<{ suite: { id: string; name: string }; runs: RunSummary[] } | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .suite(suiteId)
        .then((r) => alive && (setData(r), setError(undefined)))
        .catch((e: Error) => alive && setError(e.message));
    void load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [suiteId]);
  return (
    <section>
      <nav className="crumbs">
        <Link to="/">Test Suites</Link> › <span>{data?.suite.name ?? suiteId}</span>
      </nav>
      <h1>{data?.suite.name ?? "Suite"}: Test Runs</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {data && (
        <table className="list">
          <thead>
            <tr>
              <th>Run</th>
              <th>Started</th>
              <th>Status</th>
              <th>Results</th>
            </tr>
          </thead>
          <tbody>
            {data.runs.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link to={`/runs/${encodeURIComponent(r.id)}`}>{r.name}</Link> <span className="muted mono">{r.id}</span>
                </td>
                <td>{fmtTime(r.startedAt)}</td>
                <td>
                  <span className={`badge ${tone(r.lifecycle)}`}>{r.lifecycle}</span>
                  {r.lifecycle === "active" && <span className={`badge ${tone(r.control)}`}>{r.control}</span>}
                  {r.executing && <span className="badge warn">executing</span>}
                </td>
                <td>{countsText(r.counts)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
