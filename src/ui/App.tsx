import { ScenarioPage } from "./pages/ScenarioPage.js";
import { RunPage } from "./pages/RunPage.js";
import { SuitePage } from "./pages/SuitePage.js";
import { SuitesPage } from "./pages/SuitesPage.js";
import { Link, usePath } from "./router.js";

/** Test Suites → suite run history → run detail, and scenario → preflight → replay. No dashboard. */
export function App() {
  const path = usePath();
  const suite = /^\/suites\/([^/]+)\/?$/.exec(path);
  const run = /^\/runs\/([^/]+)\/?$/.exec(path);
  const scenario = /^\/scenarios\/([^/]+)\/?$/.exec(path);
  let page;
  if (scenario) page = <ScenarioPage key={scenario[1]} scenarioId={decodeURIComponent(scenario[1]!)} />;
  else if (run) page = <RunPage key={run[1]} runId={decodeURIComponent(run[1]!)} />;
  else if (suite) page = <SuitePage key={suite[1]} suiteId={decodeURIComponent(suite[1]!)} />;
  else page = <SuitesPage />;
  return (
    <>
      <header className="top">
        <Link to="/" className="brand">
          Browser Testing
        </Link>
      </header>
      <main>{page}</main>
    </>
  );
}
