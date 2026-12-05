import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { KnowledgeSearchResult, KnowledgeView } from "../../shared/api.js";
import { api } from "../api.js";
import { countsText, fmtTime } from "../format.js";
import { Link } from "../router.js";

const STATE_TONE: Record<string, string> = {
  ready: "ok",
  empty: "neutral",
  unavailable: "neutral",
  "not-a-clone": "bad",
  "no-default-branch": "warn",
  "fetch-failed": "warn",
  invalid: "bad",
};

/**
 * Knowledge base (plan 003 §12): the configured clone and approved revision, the checked-out branch
 * with its changes and PR description draft, rule search, and the runs selected as evidence.
 * Read-only except for removing a run from the selection; the user commits and opens the PR.
 */
export function KnowledgePage() {
  const [view, setView] = useState<KnowledgeView | null>(null);
  const [error, setError] = useState<string>();
  const load = () =>
    api
      .knowledge()
      .then((v) => (setView(v), setError(undefined)))
      .catch((e: Error) => setError(e.message));
  useEffect(() => {
    void load();
  }, []);

  const more = async () => {
    if (!view?.selected.next) return;
    try {
      const p = await api.knowledgeSelected(view.selected.next);
      setView({
        ...view,
        selected: {
          total: p.total,
          runs: [...view.selected.runs, ...p.runs],
          ...(p.next !== undefined ? { next: p.next } : {}),
        },
      });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const unselect = async (id: string) => {
    try {
      await api.extraction(id, false);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <section>
      <nav className="crumbs">
        <Link to="/">Test Suites</Link> › <span>Knowledge</span>
      </nav>
      <h1>Knowledge</h1>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {view && (
        <div className="col">
          <Repository view={view} onRefresh={load} />
          {view.rules !== undefined && <Search />}
          {view.branch && (
            <Branch branch={view.branch} approvedRef={view.approvedRef} />
          )}
          <Selection
            selected={view.selected}
            onRemove={unselect}
            onMore={more}
          />
        </div>
      )}
    </section>
  );
}

function Repository({
  view,
  onRefresh,
}: {
  view: KnowledgeView;
  onRefresh: () => void;
}) {
  return (
    <div className="panel" aria-label="Knowledge repository">
      <h2>
        Repository{" "}
        <span className={`badge ${STATE_TONE[view.state] ?? "neutral"}`}>
          {view.state}
        </span>{" "}
        <button type="button" onClick={onRefresh}>
          Refresh
        </button>
      </h2>
      <dl className="facts">
        <dt>Path</dt>
        <dd className="mono">
          {view.repoPath ?? "not configured (knowledge.repoPath)"}
        </dd>
        {view.approvedRef && (
          <>
            <dt>Approved</dt>
            <dd className="mono">
              {view.approvedRef}
              {view.revision ? ` @ ${view.revision}` : ""}
            </dd>
          </>
        )}
        {view.rules !== undefined && (
          <>
            <dt>Rules</dt>
            <dd>{view.rules}</dd>
          </>
        )}
        {view.application && (
          <>
            <dt>Application</dt>
            <dd>{view.application}</dd>
          </>
        )}
      </dl>
      {view.reason && <p className="muted">{view.reason}</p>}
      {view.note && <p className="notice warn">{view.note}</p>}
      {view.errors && (
        <ul className="error">
          {view.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Branch({
  branch: b,
  approvedRef,
}: {
  branch: NonNullable<KnowledgeView["branch"]>;
  approvedRef?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard
      ?.writeText(b.prDescription)
      .then(() => setCopied(true));
  };
  return (
    <div className="panel" aria-label="Knowledge branch">
      <h2>
        Branch <span className="mono">{b.name ?? "detached HEAD"}</span>{" "}
        {b.writable ? (
          <span className="badge ok">writable</span>
        ) : (
          <span className="badge warn">read only</span>
        )}
      </h2>
      {b.writeRefused && <p className="notice warn">{b.writeRefused}</p>}
      {b.upstream && (
        <p className="notice warn" role="status">
          {b.upstream.hint ??
            `${approvedRef ?? "The approved branch"} has ${b.upstream.behind} new commit(s).`}
          {b.upstream.overlapping.length > 0 && (
            <> Overlapping files: {b.upstream.overlapping.join(", ")}.</>
          )}
        </p>
      )}
      {!b.validation.ok && (
        <ul className="error" aria-label="Validation errors">
          {b.validation.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {b.rules.length === 0 ? (
        <>
          <h3>Changed rules</h3>
          <p className="muted">No rule changes on this branch.</p>
        </>
      ) : (
        <Fold title="Changed rules" count={b.rules.length}>
          <table className="list compact">
            <tbody>
              {b.rules.map((r) => (
                <tr key={r.id}>
                  <td className="mono">{r.id}</td>
                  <td>{r.title}</td>
                  <td>
                    <span className="badge neutral">{r.change}</span>
                  </td>
                  <td className="mono small">
                    {r.from ? `${r.from} → ${r.path}` : r.path}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Fold>
      )}
      {b.affected.length > 0 && (
        <Fold title="Affected rules" count={b.affected.length}>
          <ul>
            {b.affected.map((a) => (
              <li key={a.id}>
                <span className="mono">{a.id}</span>{" "}
                {a.links.map((l) => `${l.type} ${l.to}`).join(", ")}
              </li>
            ))}
          </ul>
        </Fold>
      )}
      {b.uncommitted.length === 0 ? (
        <>
          <h3>Uncommitted files</h3>
          <p className="muted">None.</p>
        </>
      ) : (
        <Fold title="Uncommitted files" count={b.uncommitted.length}>
          <ul className="mono small">
            {b.uncommitted.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
        </Fold>
      )}
      <h3>
        Pull request description draft{" "}
        <button type="button" onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </h3>
      <pre className="draft" aria-label="Pull request description draft">
        {b.prDescription}
      </pre>
      <p className="muted small">
        You review the working tree, commit, push and open the pull request.
      </p>
    </div>
  );
}

function Search() {
  const [q, setQ] = useState("");
  const [result, setResult] = useState<KnowledgeSearchResult>();
  const [error, setError] = useState<string>();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    api
      .knowledgeSearch(q)
      .then((r) => (setResult(r), setError(undefined)))
      .catch((x: Error) => setError(x.message));
  };
  return (
    <div className="panel" aria-label="Rule search">
      <h2>Rules</h2>
      <form onSubmit={submit} className="toggle">
        <input
          aria-label="Search rules"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="words, ID or term"
        />
        <button type="submit">Search</button>
      </form>
      {error && <p className="error">{error}</p>}
      {result && (
        <>
          <p className="muted small">
            {result.total} approved rule(s) found
            {result.allWords !== undefined
              ? `, ${result.allWords} with all words`
              : ""}
            .
          </p>
          <ul>
            {result.rules.map((r) => (
              <li key={r.id}>
                <span className="mono">{r.id}</span> <strong>{r.title}</strong>{" "}
                <span className="badge neutral">{r.kind}</span>
                <span className="muted small"> {r.scope}</span>
                <div className="small">{r.summary}</div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function Selection({
  selected,
  onRemove,
  onMore,
}: {
  selected: KnowledgeView["selected"];
  onRemove: (id: string) => void;
  onMore: () => void;
}) {
  return (
    <div className="panel" aria-label="Evidence selection">
      <h2>
        Runs selected for knowledge extraction{" "}
        {selected.total > 0 && (
          <span className="muted small">
            {selected.runs.length < selected.total
              ? `${selected.runs.length} of ${selected.total}`
              : selected.total}
          </span>
        )}
      </h2>
      {selected.total === 0 ? (
        <p className="muted">
          No runs are selected. Select a run with “Include in knowledge
          extraction” on its page.
        </p>
      ) : (
        <table className="list compact">
          <tbody>
            {selected.runs.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link to={`/runs/${encodeURIComponent(r.id)}`}>{r.name}</Link>{" "}
                  <span className="muted small">{r.suite}</span>
                </td>
                <td>{r.outcome ?? countsText(r.counts)}</td>
                <td className="small">{fmtTime(r.selectedAt)}</td>
                <td>
                  <button type="button" onClick={() => onRemove(r.id)}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {selected.next !== undefined && (
        <button type="button" onClick={onMore}>
          Show more
        </button>
      )}
      <p className="muted small">
        Ask the agent to run the knowledge extraction skill on the selected
        runs. Selecting a run starts nothing.
      </p>
    </div>
  );
}

/** A titled list with its size; long lists start closed so the page stays short. */
function Fold({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <details className="fold" open={count <= 10}>
      <summary>
        <h3>
          {title} <span className="muted small">{count}</span>
        </h3>
      </summary>
      {children}
    </details>
  );
}
