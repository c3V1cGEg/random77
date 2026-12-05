# Assumptions, open dependencies and corporate approval

The application was built and tested on an ordinary development computer (Linux under WSL2, Chrome for Testing under Xvfb), as the plan intends. Corporate validation comes later, before deployment. This page lists what was assumed, what is still open, and what a corporate environment has to approve. Nothing here was invented for a specific organization: registry URLs, proxies and approvals have to come from its own policies.

## Assumptions

- **One user, one computer.** The application, Chrome and the agent run on the same computer, for one person. It is not a shared service and listens on loopback only.
- **Google Chrome is installed** and may be automated with Playwright through the Chrome DevTools Protocol. Chromium-based browsers only; other engines are out of scope.
- **Sign-in follows the user's instructions.** The human signs in in the visible window (SSO, MFA), or lets the agent type credentials the user gives. The application never stores credentials: password fields and values that look like credentials are redacted in run files and recordings. Profiles keep the sign-in as long as the site and corporate policy allow.
- **Test environments only.** The agent works on test and staging environments listed in `policy.allowedDomains`. Production is read-only (`policy.productionDomains`) and normally not listed at all.
- **Test accounts.** The accounts used in profiles are test accounts. Traces and videos, when turned on, contain whatever those accounts see.
- **The agent is Claude Code** with Streamable HTTP MCP support and the browser-testing skill. Other MCP clients should work but were not tested.
- **Node.js 24 or later** is available, and `npm ci` can install the locked dependencies.
- **A single-user workstation.** The server has no authentication (decision D2): it is a local tool for the person who starts it. Do not run it on a shared host.

## Decisions

The technical decisions are in `docs/decisions.md`. The security boundaries and their tests are in `docs/security.md`.

## Open items

| Item | State | What is needed |
|---|---|---|
| Native window focus on Windows | Adapter written and unit-tested with an in-memory Win32 API; not run on a real Windows computer. | Run `examples/focus-check/focus-check.mjs` on Windows 10/11 and record the result in `docs/window-focus.md`. |
| Native window focus on macOS | Same: unit-tested, not run on a Mac. | Run the same script on macOS with the Accessibility permission. |
| Persistence, recovery and run control on Windows and macOS | Tested on Linux only. Paths, profile locks, process handling and signals differ by platform. | Run the test suite (`npm run test:browser` or `npm test` with a display) and the scenarios in `docs/e2e-multi-user.md` on both platforms. |
| Corporate npm registry | Not configured. `package-lock.json` resolves from the public npm registry. | Registry configuration, regenerated lock file, see below. |
| Downloads | The browser accepts downloads when `policy.downloadDir` is set, but there is no tool to inspect them. | A download tool in a later version, if needed. |
| Tab management | Only the primary page and tracked popups. | Deferred by the plan (D8). |

## Runtime dependencies

These are installed by `npm ci`. Versions are locked in `package-lock.json` (103 packages in the production tree).

| Package | Version | License | Purpose | Notes for approval |
|---|---|---|---|---|
| `@modelcontextprotocol/sdk` | 1.32.2 | MIT | MCP server, Streamable HTTP | |
| `playwright` | 1.65.2 | Apache-2.0 | Browser automation | Downloads no browser when used with `channel: "chrome"`. `npx playwright install` would download browsers from Playwright's CDN; it is only needed for development (`executablePath`) and for ffmpeg (video). |
| `express` | 5.3.0 | MIT | Local HTTP server for the UI and API | Also a dependency of the MCP SDK. |
| `react`, `react-dom` | 19.3.1 | MIT | UI | Bundled at build time into `dist/ui`; not loaded from any CDN. |
| `zod` | 4.6.7 | MIT | Input and configuration validation | |
| `koffi` (optional) | 3.4.0 | MIT | Native window focus on Windows and macOS | A native module with prebuilt binaries. If not allowed, install with `npm ci --omit=optional`; `browser_focus` then reports `unsupported`, and everything else works. |

Development only: TypeScript, Vite, Vitest, jsdom, Testing Library and type packages.

## What a corporate environment has to approve or provide

1. **Node.js and npm** from an approved source, version 24 or later.
2. **The npm registry.** Configure the approved registry or mirror through the user's or the machine's npm configuration, or a project `.npmrc` without credentials. Credentials come from the user's npm login or an approved credential helper, never from a file in the repository. Regenerate `package-lock.json` against the approved registry and review the differences. If a package or version is not available there, report it; do not switch to the public registry.
3. **Proxy and certificates.** Use the corporate proxy settings (`HTTPS_PROXY`, `NO_PROXY`) and the corporate certificate bundle (`NODE_EXTRA_CA_CERTS`). Never turn TLS validation off (`NODE_TLS_REJECT_UNAUTHORIZED=0`, `strict-ssl=false`). `NO_PROXY` must include `127.0.0.1` and `localhost`, so that Claude Code reaches the local endpoint directly.
4. **The packages above**, including their transitive dependencies, against the license and vulnerability policy. Decide whether the optional native module `koffi` is allowed.
5. **Browser automation of Google Chrome.** Some policies disable remote debugging or extensions in managed Chrome (`RemoteDebuggingAllowed`, `DeveloperToolsAvailability`). Playwright needs the DevTools protocol. Check that managed Chrome starts with a separate `--user-data-dir` and that the policy allows automation for test profiles.
6. **SSO and MFA in automated profiles.** Some identity providers refuse or flag browsers under automation, or bind sessions to a device. Check that the human can sign in in a session window and that the sign-in lasts as long as needed.
7. **Native permissions.** On macOS, the Accessibility permission for the terminal or IDE that runs the application (only for window focus). On Windows, process queries for Chrome's command line (`PROCESS_QUERY_LIMITED_INFORMATION`); some endpoint protection products block them.
8. **Local listening port.** A loopback port (default 47821). Some endpoint protection products prompt or block local servers.
9. **Evidence storage.** Run folders contain screenshots and, if turned on, traces and videos of test environments. Decide where they may be stored and for how long, and whether traces and video may be used at all.
10. **The agent.** Claude Code and its access to the model, under the organization's AI usage policy. Page content from test environments is sent to the model as part of the run.
