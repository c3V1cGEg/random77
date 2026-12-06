import { useCallback, useEffect, useState } from "react";
import type { RunDetail, RunReport } from "../../shared/api.js";
import { api } from "../api.js";
import { Markdown } from "../components/Markdown.js";
import { fmtTime } from "../format.js";
import { Link } from "../router.js";

/**
 * The report of a run, built from its saved events each time the page loads: no file must be written
 * first, and an active run shows a preview. "Save report files" writes report.md and report.json into
 * the run folder for sharing.
 */
export function ReportPage({ runId }: { runId: string }) {
  const [detail, setDetail] = useState<RunDetail>();
  const [report, setReport] = useState<RunReport>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(
    () =>
      Promise.all([api.run(runId), api.report(runId)])
        .then(([d, r]) => (setDetail(d), setReport(r), setError(undefined)))
        .catch((e: Error) => setError(e.message)),
    [runId],
  );
  useEffect(() => void load(), [load]);

  const save = async () => {
    setBusy(true);
    try {
      await api.writeReport(runId);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const run = detail?.run;
  const terminal = run?.lifecycle === "completed" || run?.lifecycle === "stopped";
  const stale = report?.saved?.stale;
  return (
    <section className="report-page">
      <nav className="crumbs">
        <Link to="/">Test Suites</Link>
        {run && (
          <>
            {" "}
            › <Link to={`/suites/${encodeURIComponent(run.suiteId)}`}>{run.suiteName}</Link> › <Link to={`/runs/${encodeURIComponent(run.id)}`}>{run.name}</Link>
          </>
        )}{" "}
        › <span>Report</span>
      </nav>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {run && report && (
        <>
          <div className="toolbar no-print" role="toolbar" aria-label="Report actions">
            {terminal && (
              <button type="button" className="primary" disabled={busy} onClick={() => void save()} title="Write report.md and report.json into the run folder">
                {report.saved ? "Save report files again" : "Save report files"}
              </button>
            )}
            {report.files.map((f) => (
              <a key={f} className="button" href={api.fileUrl(runId, f)} download={f}>
                Download {f}
              </a>
            ))}
            <button type="button" onClick={() => window.print()} title="Print, or save as PDF">
              Print
            </button>
            <button type="button" onClick={() => void load()}>
              Refresh
            </button>
          </div>
          <p className="muted small no-print" role="status">
            {!terminal
              ? `Preview: the run is ${run.lifecycle}. The report shows events #1–#${report.throughSeq} and changes while the run continues.`
              : report.saved
                ? `Report files saved ${fmtTime(report.saved.at)} from events #1–#${report.saved.throughSeq}.${stale ? " Newer events exist (for example notes): save the files again to include them." : ""}`
                : "Built from the saved events. No report files are saved in the run folder yet."}
          </p>
          <article className="panel report" aria-label="Report">
            <Markdown source={report.markdown} resolve={(h) => api.fileUrl(runId, h)} />
          </article>
        </>
      )}
      {!error && !report && <p className="muted">Loading report…</p>}
    </section>
  );
}
