# Knowledge base decisions

These decisions settle the open points of plan 003 (§16) and the review notes in its task list. Later tasks refer to them as KD1–KD11.

## KD1 — Configuration

A new `knowledge` section:

| Field | Default | Meaning |
|---|---|---|
| `repoPath` | none | Path of the user's clone of the knowledge repository. Relative paths resolve against the configuration file's folder. Without it, the knowledge features report `unavailable`. |
| `remote` | `origin` | The remote that holds the approved knowledge. |
| `defaultBranch` | detected | The protected default branch. Without a value, the server reads `refs/remotes/<remote>/HEAD`; if that is missing, it uses `main`. |
| `application` | none | The application ID for this project (the folder name under `applications/`). Without it, the agent passes the application to each search. |

The server never creates the folder, never runs `git init` or `git clone`, and never adds a remote.

## KD2 — Status

`knowledge_status` and the startup output report one state:

| State | Meaning |
|---|---|
| `unavailable` | No `repoPath`, or the folder does not exist. |
| `not-a-clone` | The folder is not a Git working tree, or the remote is missing. |
| `no-default-branch` | The remote has no default branch yet (no initial commit). A maintainer must create the baseline (§4). |
| `fetch-failed` | The last fetch failed. The approved revision may be stale; the status shows its age. |
| `invalid` | The approved revision fails validation (KD6). Search still works; the errors are listed. |
| `empty` | Valid, with zero rules. This is a normal state (§10). |
| `ready` | Valid, with rules. |

## KD3 — Documents and frontmatter

A rule is one Markdown file with YAML frontmatter, parsed with the `yaml` package.

| Field | Required | Rule |
|---|---|---|
| `id` | yes | Upper-case letters, digits, `-` and `.`, starting with a letter, for example `BR-008.05.02` or `UX-TABLE-003`. The ID does not depend on the file name or the folder. |
| `title` | yes | One line, up to 120 characters. |
| `application` | yes | Matches the folder under `applications/`. |
| `kind` | yes | `business`, `ui-standard` or `api-standard` (plan 004 §11; only in `applications/<app>/api-standards/`). |
| `scope` | yes | `application` or a module or domain name. |
| `tags` | no | Lower-case words. |
| `related` | no | List of `{ id, type, reason? }`. `type` is `relates_to`, `depends_on`, `refines` or `exception_to`. The direction is always from this rule to the target. An `exception_to` needs a `reason`. |
| `operations` | no | List of `{ spec, operationId }`: API operations the rule applies to (plan 004 §11). The spec is not copied into the knowledge base. |

ID allocation: the author chooses the ID. The validator refuses duplicates, and `knowledge_search` can list the IDs that are used under a prefix. No central counter exists.

Retired IDs: `retired-ids.yaml` at the repository root lists `{ id, replacedBy?, reason }`. A retired ID cannot be used again. A reference to it is an error that names the replacement.

## KD4 — Glossary

`glossary.md` holds one table:

| Term | Definition | Aliases | Scope |
|---|---|---|---|

`Aliases` is a comma-separated list of non-preferred terms. The validator flags an alias that appears in a rule. Deciding whether two terms mean the same thing stays with the agent and the reviewer.

All text is English. Application text (labels, status values, terms in the application's language) is written in backticks, exactly as the application shows it, so the reader can see which words are terms and which words are the description. A term in backticks in the `Term` cell is literal; the backticks are not part of the term. A literal term whose definition starts with `English: <translation>.` is a term in another language. The full writing rules are in the bootstrap `CONTRIBUTING.md` ("Language and terms") and in the knowledge-extraction skill.

## KD5 — Reading approved knowledge

The approved knowledge is the tree of `<remote>/<defaultBranch>` after `git fetch`. The server reads it with `git ls-tree` and `git cat-file`, without a checkout. So uncommitted files, the checked-out branch and unmerged branches are never read as approved knowledge. Each run that uses knowledge records the commit ID of this revision.

## KD6 — Validation and index

One validator serves the server, the CLI and the knowledge repository's CI. It checks the rules of KD3 and KD4, reference resolution, list depth (at most two levels), allowed paths, relative links and asset links, and no symlinks or special files.

Allowed paths:
- at the root: `README.md`, `CONTRIBUTING.md`, `glossary.md`, `retired-ids.yaml`, `.gitignore`, `.gitattributes`, `.editorconfig`, `.gitlab-ci.yml`;
- the folders `schemas/`, `tooling/`, `.github/`, `.gitlab/`;
- `applications/<application>/`: Markdown files, and any file in `assets/`. Every Markdown file except `README.md` is a rule.

Errors fail the validation. Warnings are for the reviewer: a rule longer than 250 words, a glossary alias in a rule, the same term with different definitions, an alias that is also a preferred term, an image without alt text, a missing glossary, words with letters outside the English alphabet outside backticks (`NON_ENGLISH_TEXT`), a glossary term in another language without backticks in a rule or in the glossary (`UNMARKED_TERM`), and such a term without an English translation (`NO_TRANSLATION`). Words in another language that use only English letters are found only through the glossary.

The index maps each ID to its file path, title, application, kind, scope, tags, a short summary, and the forward and reverse relations. It also lists the glossary terms and the unresolved references. A file holds one rule, so the index has no anchors. The index is JSON, generated from one revision and stored in the server's data folder (`<dataDir>/knowledge/index-<commit>.json`). It is not committed. The same revision gives the same bytes.

## KD7 — Writing changes

The agent writes approved changes into the working tree of the user's clone, on the checked-out branch:
- Writing is refused on the default branch and on a detached HEAD.
- Writing is refused outside the allowed paths, through symlinks, and for content that fails the checks of KD9.
- The user's own uncommitted changes are kept. A write to a file that has uncommitted changes is refused unless the agent first read that file in the same session (the tool compares a content hash).

Approval: the agent shows the draft and the diff in the session and writes only after the user agrees. The server cannot verify that agreement. The binding review is the user's: they inspect the working tree, then commit, push and open the pull request. This replaces the "write needs approval" check of T18 with the hash check above.

## KD8 — Git boundaries

The server runs Git with `execFile("git", argv)`, without a shell, with a timeout, and only these subcommands: `rev-parse`, `symbolic-ref` (read only), `config --get`, `fetch`, `ls-tree`, `cat-file`, `status`, `diff`, `log`, `merge-base`. Branch, checkout, commit, push and merge are not possible through the server. `fetch` is the only command that contacts the remote.

## KD9 — Shareable content

Before a write, the server refuses content that contains:
- a secret match from the redaction rules (`src/server/security`);
- a run ID (`r_` followed by 8 characters), a path under the artifact root or the data folder, or an absolute local path;
- an image that is not under `applications/<app>/assets/`, or an image copied from a run folder (the server compares hashes with the run's screenshots).

## KD10 — MCP tools

Six tools in the optional `knowledge` toolset:

| Tool | Purpose |
|---|---|
| `knowledge_status` | State (KD2), approved revision, checked-out branch, uncommitted files. |
| `knowledge_search` | Search the approved index by text, ID, prefix, scope, tags and kind. |
| `knowledge_read` | One rule or the glossary, with its references to a bounded depth and with cycle detection. |
| `knowledge_evidence` | List the runs selected for extraction and read a bounded, redacted evidence bundle of one run. |
| `knowledge_write` | Write, move or delete one file in the working tree (KD7, KD9), or bootstrap the skeleton (T05). |
| `knowledge_review` | Validate the working tree, show the diff against the approved revision, the affected rules, upstream changes, and a PR description draft. |

## KD11 — Skills and CLI

- The Knowledge Extraction skill is a second skill in `resources/skills/knowledge-extraction/`. It uses the same bundle format and installer as the testing skill.
- A new `browser-testing` command runs `knowledge validate` and `knowledge index` for the knowledge repository's CI. Today the package has only the server command.
