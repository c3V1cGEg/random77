# Manual testing with Claude Code

Checks with a real Claude Code client are done by a person, in their own Claude Code session. Nothing in this repository starts Claude Code or another agent, and Claude Code working on this repository never runs one (no `claude -p`, no agent harness): each such run uses the person's usage budget. The automated test suite (`npm test`) covers the server, the tools and the UI without an agent.

The material for these checks is in `examples/e2e/`:

| File | What it is |
|---|---|
| `demo-app.mjs` | "Demo Orders": login, an order list with Cancel (a `confirm()` dialog), a new-order form, and an approval workflow for `requester` and `approver`. Two planted defects: quantity 100 is accepted (the rule is 1–99), and an empty rejection reason is accepted. Users: `tester` / `demo-password`, `requester` / `demo-requester`, `approver` / `demo-approver`. |
| `prompt.md`, `project-CLAUDE.md` | One user: acceptance criteria with boundaries and the cancel confirmation. |
| `multi/` | Two users: the approval workflow handed between two windows. |
| `replay/` | One case recorded for replay: requester creates an order, approver approves it. |
| `transcript-stats.mjs` | Reads your Claude Code session transcript and prints the bytes per tool and the session's token usage. |
| `results*/` | Artifacts of earlier recorded runs; tests use them as fixtures. |

## 1. Set up a project

```sh
npm run build
node examples/e2e/demo-app.mjs 47950 &          # the application under test
mkdir -p /tmp/bt-manual && cd /tmp/bt-manual
cp <repo>/examples/e2e/project-CLAUDE.md CLAUDE.md   # or multi/ or replay/
```

`browser-testing.config.json` in that folder (add `executablePath` if Chrome is not installed):

```json
{
  "server": { "port": 47901 },
  "profiles": [{ "id": "tester" }, { "id": "requester", "role": "Requester" }, { "id": "approver", "role": "Approver" }],
  "policy": { "allowedDomains": ["127.0.0.1"] }
}
```

Start the server with `node <repo>/dist/server/main.js --config browser-testing.config.json`, then put the repository's `.mcp.json` into the folder (change the port to 47901) and start Claude Code there. Install the skill with `npx browser-testing install-skill`, or ask Claude Code to install it with `get_testing_skill`.

## 2. Run a scenario

Start Claude Code in the project and paste the scenario's `prompt.md`. You are the tester:

- approve the plan in the UI (the link is in the agent's reply);
- sign in when the agent asks, by typing into the visible Chrome window; the agent never sees the credentials;
- for the one-user scenario, press Pause after a few actions, add a note or an instruction, and press Resume;
- for the two-user scenario, you may restart the server in the middle of a case (Ctrl+C, start again) and check that the agent reattaches and reconciles.

What to check: the plan waited for approval; each action and assertion is in the run's timeline; the planted defect is a FAIL with evidence; dialogs were handled explicitly; Pause stopped new actions; the report (ask for it) is built from the saved run.

## 3. Record and replay

After the `replay/` scenario: on the run page choose **Replay…**, review the gaps, save a revision, approve it, run the preflight and the replay. The replay runs without an agent. Compare it with the source run on the replay's page.

## 4. Repair a replay

Change a target in a new revision (for example the button name), approve it and replay it, so that a step fails with "target not found". Then ask Claude Code to look at the failed replay. It enables the replay tools (`tools_enable`), reads `replay_failures` and proposes a target with `replay_propose_repair`. Approve or reject the proposal on the replay's run page and replay the new revision.

## 5. Token use

After a session, run `node examples/e2e/transcript-stats.mjs ~/.claude/projects/<project>/<session>.jsonl` and compare with `docs/token-efficiency.md`.

## 6. Knowledge base

Use a test repository on your Git host, not the team's repository. Give it one commit on `main` and clone it to `/tmp/bt-knowledge`. Add `"knowledge": { "repoPath": "/tmp/bt-knowledge", "application": "demo-orders" }` to the configuration and restart the server.

1. Open the Knowledge page. Check the state `empty`, the path and the approved revision.
2. Run the one-user scenario. On the run page, select "Include in knowledge extraction". Check that nothing starts.
3. In the clone, run `git checkout -b knowledge/first-rules`.
4. Ask Claude Code: "Run knowledge extraction on the selected runs. Focus: order quantity." Check that the agent asks before the bootstrap and before it writes, and that it does not turn the planted defect into a rule.
5. Edit `README.md` in the clone yourself before you agree. Check that the agent reads it first and keeps your edit.
6. On the Knowledge page, check the changed rules, the uncommitted files and the pull request draft. Check that no run ID, local path or screenshot is in `git diff`.
7. Commit, push, open the pull request and merge it. Start a new task. Check that `knowledge_status` shows the new revision and that the agent finds the new rule.

Record what you ran (Claude Code version, platform, browser) and the result in `docs/acceptance.md`.
