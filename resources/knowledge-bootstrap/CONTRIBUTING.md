# Contributing

## Writing protocol

- Write in English. Use short, direct sentences, in the active voice. Follow the principles of ASD-STE100 (Simplified Technical English); formal compliance is not necessary.
- Write one requirement or one idea in each sentence.
- Use the preferred terms of [the glossary](glossary.md). Do not use synonyms for style. If a concept has no term, add a glossary entry in the same pull request. If a meaning is not clear, ask. Do not guess.
- Keep definitions in the glossary. Do not copy them into rules.
- Each rule must be clear without other documents. Refer to other rules by their ID; do not copy their text.
- Lists have at most two levels. For combinations of conditions, inputs and outcomes, use a decision table.
- Split a long process into linked rules and a short overview.
- A rule describes the intended behavior, not a sequence of clicks.
- Mark open questions and examples clearly. An open question is not a test oracle.
- Do not record a defect as a rule. A rule states what the application must do.

## Rule format

A rule is one Markdown file with YAML frontmatter, in `applications/<application>/`. The frontmatter must match [the schema](schemas/rule-frontmatter.schema.json).

| Field | Required | Content |
|---|---|---|
| `id` | yes | A stable, unique ID, for example `BR-008.05.02` or `UX-TABLE-003`. It does not change when the file moves. |
| `title` | yes | One line. |
| `application` | yes | The application folder name. |
| `kind` | yes | `business` or `ui-standard`. |
| `scope` | yes | `application`, or a module or domain name. |
| `tags` | no | Lower-case words. |
| `related` | no | Links to other rules: `relates_to`, `depends_on`, `refines` or `exception_to`. The link goes from this rule to the other rule. An `exception_to` link needs a `reason`. |

The example below is illustrative. It is not an approved rule.

```markdown
---
id: UX-TABLE-003
title: Numeric sorting
application: example-app
kind: ui-standard
scope: application
tags: [table, sorting]
---

Sort numeric columns by numeric value.
```

## IDs

- The author chooses the ID. The validator refuses an ID that another rule uses.
- Do not change the ID of a rule. If a rule is removed or merged, add its ID to `retired-ids.yaml`, with the replacement and the reason. Do not use a retired ID again.

## Images

Put images in `applications/<application>/assets/` and link them with a relative path. Give each image alt text. Use only sanitized diagrams or examples. Do not add screenshots or other evidence from test runs.

## Pull requests

1. Create a branch from the default branch and check it out.
2. Make the changes. The browser testing agent can write approved changes into your working tree; it does not commit or push.
3. Validate the repository (see [tooling](tooling/README.md)).
4. Review the diff. Commit and push the branch.
5. Open a pull request. Explain what was learned, why it is a requirement, which rules change, and the open questions.
6. A reviewer approves and merges. The rule is approved only after the merge.

Changes from several test runs can collect on one branch.
