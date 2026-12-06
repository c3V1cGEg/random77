# Knowledge base

The knowledge base holds the team's approved testing knowledge: business rules, UI standards, API standards and a glossary. An API standard (`kind: api-standard`, in `applications/<app>/api-standards/`) covers errors, pagination, naming, status codes, versioning or idempotency. A rule can name the API operations it applies to with `operations: [{ spec, operationId }]`; the spec is not copied into the knowledge base. It is a Git repository of Markdown files that the team owns and reviews with pull requests. The browser-testing server reads it and helps the agent propose changes. It never commits, pushes or opens pull requests. Decisions: `docs/knowledge-decisions.md`.

## Setup

1. Create the knowledge repository on your Git host. Give it one commit on the default branch (for example a `README.md`) and protect that branch.
2. Clone it on your computer. The server never creates the repository, clones it or adds a remote.
3. Add the `knowledge` section to `browser-testing.config.json` (`docs/configuration.md`):

   ```json
   { "knowledge": { "repoPath": "../testing-knowledge", "application": "shop" } }
   ```

4. Restart the server. The Knowledge page in the UI and `knowledge_status` show the state.
5. Install the skill: ask the agent for `get_testing_skill` with `skill: "knowledge-extraction"`.

| State | What to do |
|---|---|
| `unavailable` | Set `repoPath` to an existing folder. |
| `not-a-clone` | Point `repoPath` at a Git clone that has the configured remote. |
| `no-default-branch` | Push a first commit to the default branch. |
| `fetch-failed` | Fix the network or the credentials. The server uses the last fetched revision. |
| `invalid` | Fix the listed errors on the default branch. |
| `empty` | Normal for a new repository. Bootstrap it (below). |
| `ready` | Nothing. |

## Workflow

1. **Test.** Tests run with or without knowledge. A run that uses knowledge records the approved revision.
2. **Select evidence.** On a run page, select "Include in knowledge extraction". Selection is local and stays across sessions. It starts nothing.
3. **Create a branch.** In your clone, check out a new branch, for example `knowledge/discounts`. The server refuses writes on the default branch and on a detached HEAD.
4. **Ask for extraction.** Ask the agent to run the knowledge extraction skill on the selected runs, with a focus. The agent reads the evidence and the approved rules, and shows you a draft.
5. **Agree.** The agent writes into the working tree only after you agree. On an empty repository, it first bootstraps the skeleton (`README.md`, `CONTRIBUTING.md`, `glossary.md`, `retired-ids.yaml`, `schemas/`, `tooling/`) with your authorization. Bootstrap never overwrites a file.
6. **Review.** The Knowledge page shows the branch, the changed and affected rules, the uncommitted files, upstream changes and a pull request description draft. Check the diff with `git diff`.
7. **Publish.** You commit, push and open the pull request. Reviewers can check out and change the branch. After the merge, every clone gets the new rules at the next fetch.

## Limits

- The approved knowledge is only `<remote>/<defaultBranch>`. Uncommitted files and other branches are never used as approved knowledge.
- The server runs only read-only Git commands and `git fetch` (KD8). It fetches at most once a minute.
- A write refuses: paths outside the allowed layout, symlinks, invalid rules, retired IDs, and a file with your uncommitted edits that the agent did not read first.
- A write also refuses content that must not leave your computer: secrets, run IDs, paths in your home folder, Windows drive paths and `~/` paths, paths of the run or data folders, images outside `applications/<app>/assets/`, and copies of run screenshots. Run data stays local. Extraction and pull requests delete no local results. Application routes and API paths (for example `/api/v2/customers/{id}/orders`) are allowed.
- When the default branch changed since your branch started, the review shows the commits and the overlapping files. Rebase or merge before you open the pull request.
- The server cannot check that you agreed to a draft. Your review of the working tree is the binding review.

## CI of the knowledge repository

`browser-testing knowledge validate [<folder>] [--json]` checks the repository and exits with 1 on an error. `browser-testing knowledge index [<folder>] [--out <file>]` writes the index. The bootstrap adds `tooling/validate.sh` for CI.
