# Knowledge base

This repository holds the approved business rules and UI standards of the applications that we test. The browser testing agent reads the rules on the default branch and uses them as test oracles.

## Layout

| Path | Content |
|---|---|
| `glossary.md` | The approved terms. Read it before you write or change a rule. |
| `applications/<application>/` | The rules of one application. Each Markdown file except `README.md` is one rule. |
| `applications/<application>/assets/` | Images that explain a rule. |
| `retired-ids.yaml` | Rule IDs that are not used any more. Do not use them again. |
| `schemas/` | The JSON Schemas of the rule frontmatter and of `retired-ids.yaml`. |
| `tooling/` | How to validate the repository, locally and in CI. |

Applications have no folder until their first rule is approved. Add folders for domains and component types only when a rule needs them.

## Approval

A rule is approved when it is on the default branch. Changes come through pull requests. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you change a document.
