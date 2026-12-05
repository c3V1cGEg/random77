# Tasks — 003 TypeScript MCP Testing Knowledge Base and Knowledge Extraction

Source plan: [003 - TypeScript MCP Testing Knowledge Base and Knowledge Extraction Implementation Plan.md](./003%20-%20TypeScript%20MCP%20Testing%20Knowledge%20Base%20and%20Knowledge%20Extraction%20Implementation%20Plan.md). Section references (§) point to that plan.

## Working rule — mandatory

After you finish **each** task:

1. Mark the task done in this file (`- [ ]` → `- [x]`).
2. Commit the task's changes and this file update in one commit. The commit message describes the change. It must not contain task IDs or Claude/AI attribution lines.
3. Push the commit to `origin` before you start the next task.
4. Never start Claude Code or another agent to verify a task (`claude -p`, an agent harness, a script that runs one). A check that needs a real client is a manual step for a person (`docs/manual-testing.md`).

Do not mark a task done until its "Done when" is verified (type-check, build, relevant tests).

## Knowledge repository rule — mandatory

- **Never create a real Git repository or remote.** Do not run `git init` in a user location or create a repository at a Git provider.
- **The user manages branches and commits.** The user creates and checks out the knowledge branch in their clone, reviews the changes, commits, pushes and opens the pull request. The server and the agent never create branches, commit, push or open pull requests. They only write approved changes into the working tree of the user's clone, on the branch that is checked out.
- **The user defines the location.** The configuration holds the path of the local clone, and optionally the remote name and the default branch. The user creates and clones the repository. If no path is configured, the knowledge features report `unavailable` and testing continues without them (§10).
- **Development uses fake repositories only.** Tests create throwaway repositories in the OS temp folder (`mkdtemp`): a bare repository acts as the "remote", and a clone of it acts as the user's clone. Plain-file fixtures without `.git` (for index and validation tests) go in `tests/fixtures/knowledge/`. Nothing is created in `/workspace` outside `tests/fixtures/`.
- If a task cannot be done within these limits, stop and ask the user.

---

## Evaluation against the current code (Phase 1 and 2)

**Reusable**

- Configuration with zod validation (`src/server/config/schema.ts`): add a `knowledge` section.
- Optional MCP toolsets (`src/server/mcp/toolsets.ts`): knowledge tools become a `knowledge` set, so the core tool list does not grow.
- Run records, timeline events, cases and reports (`src/shared/run.ts`, `src/server/runs`, `src/server/reporting/report.ts`).
- The skill bundle and installer (`src/server/skill`): reuse them for a second skill.
- Redaction and path policy (`src/server/security`): reuse them for staged-diff checks.
- The Suites → Runs → Run UI: add the knowledge controls there (§12).

**Gaps**

| Gap | Task |
|---|---|
| The server runs no Git commands. Only `focusMac.ts` uses `child_process`. | T08, T17 |
| Cases have no link to requirements (`id`, `title`, `strategy` only). | T11 |
| Runs have no "include in knowledge extraction" flag. | T14 |
| The report has no "Recommended Follow-up Tests" section. | T13 |
| Only one skill (`browser-testing`) is bundled and installed. | T16 |

---

## M0 — Decisions (§16)

- [x] **T01** Record the open decisions in `docs/knowledge-decisions.md`:
  - the configuration fields (`knowledge.repoPath`, `remote`, `defaultBranch`, `application`);
  - the frontmatter schema and the ID allocation approach;
  - the index: generated locally and not committed (proposal);
  - how approved knowledge is read: from `<remote>/<defaultBranch>` with `git show` / `git ls-tree`, so that a dirty working tree is never read (proposal);
  - writing changes: into the working tree of the user's clone, on the checked-out branch. Writing is refused on the default branch and on a detached HEAD;
  - Git execution boundaries: `execFile("git", argv)` without a shell and a fixed list of read-only subcommands (`fetch`, `rev-parse`, `show`, `ls-tree`, `status`, `diff`, `log`). No `checkout`, `branch`, `commit`, `push` or `merge`;
  - pull requests: the user opens them. The server only writes a PR description draft for the current branch;
  - the names of the MCP tools in the `knowledge` toolset.
  Done when: the file is committed and the later tasks refer to it.

## M1 — Protocol, schema, bootstrap (§4, §5, §6, §14.1)

- [x] **T02** The `knowledge` configuration section and a status check: `unavailable` (no path or no folder), `not-a-clone`, `no-default-branch` (the remote has no initial commit), `empty` (initialized, zero rules), `ready`, `fetch-failed`; `invalid` comes with the validator (T06). Print the knowledge path and status at startup.
  Done when: unit tests cover each status with fake repositories.
- [x] **T03** The rule schema in `src/shared/knowledge.ts`: frontmatter (`id`, `title`, `application`, `kind`, `scope`, `tags`, `related` with `relates_to | depends_on | refines | exception_to`), a parser for Markdown with YAML frontmatter, and the glossary entry format (preferred term, definition, aliases, scope).
  Done when: unit tests cover valid documents and each rejection.
- [x] **T04** Bootstrap templates in `resources/knowledge-bootstrap/`: `README.md`, `CONTRIBUTING.md` (the writing protocol of §5 and the PR workflow of §8), an empty `glossary.md`, `schemas/`, and `tooling/` with the validation entry point. Zero application rules. Examples are marked as illustrative and kept outside `applications/`.
  Done when: the templates pass their own validation (T06).
- [x] **T05** Bootstrap of an existing clone: create only the missing files, never overwrite, never commit. It runs only after explicit user authorization and only on a non-default branch. If the remote has no default branch, stop and tell the user that a maintainer must create the baseline (§4). The user reviews and commits the new files.
  Done when: tests show that bootstrap is idempotent, that it keeps existing files and history, and that it refuses without authorization.

## M2 — Index and validation (§10, §13, §14.2)

- [x] **T06** The validator: required metadata, unique IDs, resolvable references, `exception_to` with a reason, list depth of at most two, allowed paths, relative asset links, no symlinks or path traversal. Warnings for excessive length, non-preferred glossary terms and conflicting definitions.
  Done when: unit tests cover each error and warning on fixtures.
- [x] **T07** The deterministic JSON index: ID → path and anchor, title, kind, scope, tags, forward and reverse relations. The same input produces the same bytes.
  Done when: tests show reproducible output and correct reverse relations, and that a reference still resolves after its target file moves.
- [x] **T08** The Git read layer (`src/server/knowledge/git.ts`): verify the remote and the default branch, fetch, resolve the approved revision, and read files at that revision without a checkout. Allowed subcommands only, no shell.
  Done when: tests on fake repositories show that a dirty working tree and unmerged branches are never read, and that a failed fetch is reported instead of a silently stale revision.
- [x] **T09** A CLI for the knowledge repository's CI: `browser-testing knowledge validate` and `browser-testing knowledge index`, plus a provider-neutral CI example in the bootstrap `tooling/` folder.
  Done when: the CLI returns a non-zero exit code on each validation error.

## M3 — Retrieval and test planning (§10, §11, §14.3)

- [x] **T10** MCP tools in the optional `knowledge` toolset: status (with approved revision), search (by ID, term, scope, tags, kind), and read (a rule with its references, bounded depth, cycle detection). An empty knowledge base returns an explicit zero-rule result.
  Done when: integration tests cover search, read with cycles, and the empty and unavailable states; the toolset budget test passes.
- [x] **T11** Rule links in runs: optional `rules: [ids]` on plan cases, assertions and defects; the knowledge revision in the run record; the UI shows the IDs. Old runs stay valid.
  Done when: tests show the fields are stored, shown and optional.
- [x] **T12** Skill update (`browser-testing`): consult the knowledge base before planning, use approved rules as oracles, report deviations only against approved rules, keep the run in scope, and compare equivalent components (§11). Raise the skill version.
  Done when: the skill bundle tests pass with the new version.
- [x] **T13** The report: a "Recommended Follow-up Tests" section at the end, with rule IDs, the proposed test and the reason. It never starts a test.
  Done when: report tests cover the section with and without recommendations.

## M4 — Evidence selection and extraction (§7, §14.4)

- [x] **T14** The "Include in knowledge extraction" flag on a run: a checkbox in the UI and an HTTP route. Marking a run only selects it; it does not start an extraction.
  Done when: tests show the flag is stored, can be removed, and triggers nothing.
- [x] **T15** An MCP tool that lists the selected runs across sessions and reads a bounded, redacted evidence bundle for each (task, plan, assertions, defects, human notes). It never returns screenshots or local paths for sharing.
  Done when: tests cover the selection, pagination and redaction.
- [x] **T16** The Knowledge Extraction skill in `resources/skills/knowledge-extraction/`, installable like the testing skill. It follows the workflow of §7 steps 1–6 and §12: synchronize first, read the glossary and the relevant rules, classify each change, return "no change" when nothing is new, never turn a defect into a rule, and get user approval before submission.
  Done when: the bundle and install tests pass for both skills.
- [x] **T17** Working-tree guard: report the checked-out branch, refuse to write on the default branch or a detached HEAD, and show what the working tree already contains (uncommitted changes from the user or from earlier extractions).
  Done when: tests on fake repositories cover each refusal and show that the server runs no Git command that changes branches or history.
- [x] **T18** Change tools: write or move files with path checks, validate, show the diff against the approved revision, and list the affected rules through reverse references. The agent writes only after the user agrees in the session; the server keeps the user's own uncommitted edits (KD7). The agent does the evaluation (rules, glossary, reconciliation, §7); the tools enforce the boundaries. Retired IDs are not reused.
  Done when: tests show that a write over unread user edits is refused, that an invalid change is refused, that user edits in the working tree are kept, and that the impact list is correct.

## M5 — Submission, UI, CI (§8, §12, §13, §14.5)

- [x] **T19** Branch readiness: before each write, check the content (secrets through redaction rules, run artifacts, local paths, run IDs, execution screenshots). On request, show a summary of the current branch: changed rules, uncommitted files, upstream changes since the branch point (with a rebase hint), and a PR description draft (what was learned, why it is a requirement, changed rules, open questions). The user commits, pushes and opens the pull request.
  Done when: tests show each refusal and the upstream-change warning on a fake remote.
- [x] **T20** UI: a knowledge view with the configured path, status and approved revision; the checked-out branch with its changed rules and the PR description draft; rule search; the evidence selection from T14.
  Done when: UI tests cover the view in each status.

## M6 — Validation and documentation (§14.6, §15)

- [x] **T21** An end-to-end test on fake repositories: an empty knowledge repository → the test acts as the user and checks out a branch → bootstrap → runs of two suites without knowledge → extraction writes into the working tree → the test acts as the user (commits and pushes to the fake remote) and as the reviewer (merges) → a second clone (the second team member) retrieves the new rule in the next task. The agent steps are tool calls from the test, not an agent.
  Done when: the test passes and covers the acceptance criteria of §15 that need no real client.
- [ ] **T22** Documentation: `docs/knowledge-base.md` (setup with the user's own repository, workflow, limits), the `knowledge` section in `docs/configuration.md`, and a manual check in `docs/manual-testing.md`.
  Done when: the docs match the implemented behavior.
- [ ] **T23** Manual acceptance with a real Claude Code client and a real repository that the user provides. This is a step for a person.

---

## Review notes

- **R1 — No repository creation.** The plan's bootstrap (§4) works only in a clone that the user created. If the remote has no default branch, the tool stops and asks for a maintainer. This follows the repository rule above.
- **R2 — Branches and pull requests.** The plan has the agent create a proposal branch, commit and push after authorization (§8). This list moves that to the user: the user creates and checks out the branch, the agent writes approved changes into the working tree, and the user commits, pushes and opens the pull request. Changes from several runs and suites can collect on one branch. No Git provider integration is needed (§16).
- **R3 — External links.** Line 1 of the plan links Phase 1 and Phase 2 through `chatgpt.com` URLs. Replace them with relative links when the plan is next edited.
- **R4 — Windows.** Git paths on Windows are not tested in this sandbox. Add them to the cross-platform check that is still open from Phase 2.
