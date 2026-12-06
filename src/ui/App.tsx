import { KnowledgePage } from "./pages/KnowledgePage.js";
import { ScenarioPage } from "./pages/ScenarioPage.js";
import { ReportPage } from "./pages/ReportPage.js";
import { RunPage } from "./pages/RunPage.js";
import { SuitePage } from "./pages/SuitePage.js";
import { SuitesPage } from "./pages/SuitesPage.js";
import { Link, usePath } from "./router.js";

/** Test Suites → suite run history → run detail, and scenario → preflight → replay. No dashboard. */
export function App() {
  const path = usePath();
  const suite = /^\/suites\/([^/]+)\/?$/.exec(path);
  const run = /^\/runs\/([^/]+)\/?$/.exec(path);
  const report = /^\/runs\/([^/]+)\/report\/?$/.exec(path);
  const scenario = /^\/scenarios\/([^/]+)\/?$/.exec(path);
  let page;
  if (/^\/knowledge\/?$/.test(path)) page = <KnowledgePage />;
  else if (scenario) page = <ScenarioPage key={scenario[1]} scenarioId={decodeURIComponent(scenario[1]!)} />;
  else if (report) page = <ReportPage key={report[1]} runId={decodeURIComponent(report[1]!)} />;
  else if (run) page = <RunPage key={run[1]} runId={decodeURIComponent(run[1]!)} />;
  else if (suite) page = <SuitePage key={suite[1]} suiteId={decodeURIComponent(suite[1]!)} />;
  else if (/^\/?$/.test(path)) page = <SuitesPage />;
  else
    page = (
      <section>
        <h1>Page not found</h1>
        <p className="muted">
          No page has the address <span className="mono">{path}</span>. <Link to="/">Go to the test suites</Link>.
        </p>
      </section>
    );
  return (
    <>
      <header className="top">
        <Link to="/" className="brand">
          Browser Testing
        </Link>
        <nav className="top-nav">
          <Link to="/">Test Suites</Link>
          <Link to="/knowledge">Knowledge</Link>
        </nav>
      </header>
      <main>{page}</main>
    </>
  );
}
