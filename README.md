# Browser Testing MCP

A local Node.js application that lets a coding agent (Claude Code) test web applications in visible, persistent Chrome sessions while a human watches and controls the run. One process serves the MCP endpoint, a local API and a React UI.

## Requirements

- Node.js 24 or later (`.nvmrc` pins 26) and npm 11 or later
- Google Chrome. For development or CI, set `browser.executablePath` to another Chromium build instead.

## Install and build

```bash
npm ci
npm run build
```

## Start the application

```bash
npm start            # or: node dist/server/main.js [--config path/to/browser-testing.config.json]
```

Startup prints these:

```
Browser testing UI:  http://127.0.0.1:47821/
MCP endpoint:        http://127.0.0.1:47821/mcp
MCP token file:      <dataDir>/mcp-token
```

The application listens on loopback only. It keeps running on its own: connecting or disconnecting an agent never starts or stops it, and never closes the browsers.

Configuration is read from `--config`, from the `BROWSER_TESTING_CONFIG` env var, or from `browser-testing.config.json` in the current directory. Without a file the defaults apply. Every key is described in `docs/configuration.md`; the main ones:

```json
{
  "profiles": [{ "id": "requester", "role": "Requester" }, { "id": "approver", "role": "Approver" }],
  "policy": { "allowedDomains": ["localhost", "test.app.example"], "productionDomains": ["app.example"] },
  "evidence": { "traces": false, "video": false }
}
```

## Connect Claude Code

The repository's `.mcp.json` points Claude Code at the running endpoint. It does not spawn a server:

```json
{ "mcpServers": { "browser-testing": { "type": "http", "url": "http://127.0.0.1:47821/mcp",
  "headers": { "Authorization": "Bearer ${BROWSER_TESTING_MCP_TOKEN}" } } } }
```

Export the per-installation token before starting Claude Code. The token is created on first start with mode 0600:

```bash
export BROWSER_TESTING_MCP_TOKEN="$(cat .browser-testing/mcp-token)"
claude
```

On Windows PowerShell, use `$env:BROWSER_TESTING_MCP_TOKEN = Get-Content .browser-testing\mcp-token`.

If you changed `server.port`, update the URL in `.mcp.json` to match. Approve the project MCP server when Claude Code asks, then check it with `/mcp`.

## Disconnect the agent

Quit Claude Code or disable the server in `/mcp`. Runs, browser sessions and the UI keep running. A reconnecting agent gets a new MCP session and continues through the run tools.

## Stop the application

Press Ctrl+C, or send SIGTERM. Shutdown rejects new work and lets in-flight operations settle (bounded). It then closes every Chrome session, releases the profile locks and stops the HTTP server. Pressing Ctrl+C a second time forces the exit.

## Troubleshooting

`docs/troubleshooting.md` covers start-up errors, connecting Claude Code, browser sessions, and the codes the agent reports (`BLOCKED`, `UNCERTAIN`, `DIALOG_PENDING` and others).

## Set up a project for testing

- `resources/templates/CLAUDE.md` — template for the tested project's `CLAUDE.md`: environments, authentication, roles and sessions, business rules, test data, permitted operations, evidence rules.
- `resources/templates/browser-testing.config.json` — example application configuration (profiles per role, allowed and production domains, limits).
- `docs/authentication.md` — signing in to sessions, expiry, several roles at once.
- `docs/execution-workflow.md` — from task to report: plan approval, human controls, results, reconnecting.
- `docs/example-prompts.md` — example testing prompts.
- `docs/skill-installation.md` — how the agent installs and updates the browser-testing skill.

## Reference

- `docs/configuration.md` — every configuration key, with defaults.
- `docs/security.md` — security boundaries, how they are enforced, and their tests.
- `docs/decisions.md` — technical decisions, including recovery, dialogs, traces and video.
- `docs/deployment.md` — assumptions, open items, dependencies and what a corporate environment has to approve.
- `docs/acceptance.md` — every acceptance criterion of the plan with its evidence, and what is still open.

## Development

```bash
npm run typecheck
npm test               # unit + integration (integration needs a display; use npm run test:browser on headless Linux)
npm run dev
```

End-to-end validation with a real Claude Code client, done by a person (`docs/manual-testing.md`, material in `examples/e2e/`). Earlier recorded runs:

- `docs/e2e-validation.md` — one session, one user.
- `docs/e2e-multi-user.md` — two users in two windows (requester and approver), with a restart of the testing application during the run.
- `docs/token-efficiency.md` — context cost per call and per run.
- `docs/window-focus.md` — `browser_focus`, platform limitations, and how to verify window focus on Windows and macOS.
