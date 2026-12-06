# Authentication workflow

The browser-testing application never handles credentials. Every login is done by a person in a
visible Chrome window; the agent only uses sessions that are already signed in.

## Profiles and sessions

- A **profile** is configured in `browser-testing.config.json` (`profiles[]`: `id`, optional `role`,
  `dir` and `reopenAfterRestart`). Each profile is a dedicated persistent Chrome user-data directory under
  `browser.profilesRoot` (default `<dataDir>/profiles/<id>`). Your everyday Chrome profile is never
  used.
- A **session** is a named, open Chrome window that uses one profile: `browser_open` with
  `sessionId` (for example `approver`) and `profileId`. A profile can be open in only one session at
  a time; the server holds a lock and refuses a second use.
- Cookies and storage persist in the profile between runs, so you usually sign in once and stay
  signed in until the application's session expires.
- `browser.maxSessions` limits how many sessions can be open at once.
- `browser.autoFocusOnSwitch` (default `false`): when `true`, `browser_switch` also asks for the session's window to be raised, without waiting for it. `browser_focus` does this on request. Raising the OS window is best effort; see "Window focus" in `docs/decisions.md`.
- `browser.nativeWindowFocus` (default `true`): set to `false` to stop `browser_focus` from activating OS windows (it then only selects the page inside Chrome).

## First sign-in

1. Start the application (`npm start`) and Claude Code.
2. Ask the agent to start the test. It opens the sessions it needs, for example
   `browser_open { sessionId: "requester", profileId: "requester", url: "https://test.app.example" }`.
3. When a window shows a login page, the agent pauses the run and tells you which session and role
   to sign in. The UI shows the run as paused.
4. Sign in in that window — SSO and MFA included. Do not paste credentials into the chat.
5. Press **Resume** in the UI (or tell the agent to continue). The agent re-observes the page and
   checks the signed-in account (user menu, profile page) before role-sensitive steps.

## Session expiry and re-authentication

When the application logs a session out mid-run, the agent stops the step, records it and waits.
Sign in again in the same window, then resume. Because the page changed while the run was paused,
the agent re-reads the page (element references from before are invalid) before it continues.

## Several roles at once

Use one profile per role (`requester`, `approver`, `admin`). Sign each window in with its own
account. Switching between sessions does not log anything out; all windows stay open until the run
or the tester closes them. The agent always passes `sessionId` explicitly and verifies the account
before acting as a role.

Every timeline event, screenshot and assertion of a session is recorded with the session's role,
and the report lists for each case the sessions and roles it acted on.

## After an application restart

Open windows do not survive a restart of the application. The run keeps which session used which
profile and role, and the URL the session was opened at (origin and path only). When the agent
attaches to the interrupted run:

- profiles configured with `"reopenAfterRestart": true` are reopened by the server at that URL
  (if the domain is still allowed). The profile directory keeps cookies, so the session is often
  still signed in;
- other profiles are listed as closed, and the agent reopens them with `browser_open`.

Either way the run stays blocked for state-changing steps until the agent has checked each window's
signed-in account and page and recorded a reconcile event. If a login is needed, it pauses for you
as on the first sign-in.

## API auths

API tests (`docs/api-testing.md`) use **auths** instead of browser sessions. An auth has a name, an optional role, the API origin, a way, and optionally the security schemes it satisfies, how it is applied (`apply`) and a check operation. Definitions are saved in `<dataDir>/api-auths.json` and hold no values. A field that looks like a credential, or is named like one, is refused.

Ways that work now:

- **`env`**: an API key, a bearer token, basic auth (`user` plus a password variable) or client credentials (`clientId`, `tokenUrl`, `scopes`, `audience`). The value comes from an environment variable named in `secretEnv`. A token URL must be in `policy.allowedDomains` or start with an `api.tokenUrls` prefix. A client-credentials token is refreshed before it expires.
- **`paste`**: the human gets a token in another way (a CLI, Postman, the developer tools) and pastes it in the Authenticate panel. The value is sent once and never shown again.

The ways `app-sign-in`, `spec-oauth` and `swagger` (a human sign-in in a visible window) come with the API console.

UI API routes of the Authenticate panel (JSON only, with the Origin check):

| Route | What it does |
|---|---|
| `GET /api/auths?origin=` | Definitions with state, expiry, allowed claims and the last check. No values. |
| `POST /api/auths` | Creates or replaces a definition. |
| `DELETE /api/auths` `{origin, name}` | Deletes the definition and its value. |
| `POST /api/auths/paste` `{origin, name, value, kind?, user?, expiresIn?}` | Puts a pasted value in the vault. The answer has the state only. |
| `POST /api/auths/test` `{origin, name}` | Sends one `GET` to the check operation with the credential: the auth's `check`, or a `GET` operation of a spec for the origin that needs authentication and has no required parameters (for example `/me`). Shows the status and the subject (`200 · approver01`). A `401` or `403` makes the auth `failed`. |
| `POST /api/auths/forget` `{origin, name}` | Deletes the value from the vault and keeps the definition. |

States: `missing`, `acquiring`, `valid`, `expired`, `failed`. After a server restart every auth is `missing` until it is authenticated again; `env` auths are acquired again when first used. A request with an auth that is not usable is `BLOCKED` with `AUTH_REQUIRED`: ask the human to authenticate it. The agent never gets a value and never tries to get one.

## What is never done

- No credentials, tokens, cookies or MFA codes pass through MCP tools, the chat or the run
  artifacts. Logged URLs drop query strings and fragments, and console and dialog text is redacted
  for token-like values. Screenshots show the page as it is, so do not leave secrets visible on
  screen while a run is recording.
- No copying of authentication state between profiles.
- No use of the default Chrome profile.

To reset a profile (for example to test a first login), close its session and delete its directory
under the profiles root.
