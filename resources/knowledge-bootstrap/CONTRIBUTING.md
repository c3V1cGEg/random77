# Contributing

## Writing protocol

- Write in English (see [Language and terms](#language-and-terms)). Use short, direct sentences, in the active voice. Follow the principles of ASD-STE100 (Simplified Technical English); formal compliance is not necessary.
- Write one requirement or one idea in each sentence.
- Use the preferred terms of [the glossary](glossary.md). Do not use synonyms for style. If a concept has no term, add a glossary entry in the same pull request. If a meaning is not clear, ask. Do not guess.
- Keep definitions in the glossary. Do not copy them into rules.
- Each rule must be clear without other documents. Refer to other rules by their ID; do not copy their text.
- Lists have at most two levels. For combinations of conditions, inputs and outcomes, use a decision table.
- Split a long process into linked rules and a short overview.
- A rule describes the intended behavior, not a sequence of clicks.
- Mark open questions and examples clearly. An open question is not a test oracle.
- Do not record a defect as a rule. A rule states what the application must do.

## Language and terms

The application can use another language than English, for example Estonian. The rules must show clearly which words are the application's terms and which words are the English description.

- Write all text in English: titles, rules, glossary definitions, image alt text and tags.
- Write text that the application shows (labels, buttons, menu items, field names, status values, messages, document types) exactly as the application shows it, in backticks: `Kinnitatud`. Do this for English application text too. Text in backticks is literal. Text outside backticks is the English description.
- Do not translate, shorten or inflect text in backticks. Use the form that the application shows, and build the English sentence around it: "the `Tellimus` page", not "the tellimuse page".
- Put one term in one pair of backticks. Do not put English words into the backticks, and do not put application words outside them.
- Add the English meaning in parentheses after the first use in a rule: `Kinnitatud` (confirmed).
- A domain term in another language needs a glossary entry. Write the term in backticks in the `Term` cell. Start the definition with `English: <translation>.`, then define the term in English.
- IDs, file names, folder names, scopes and tags use English and ASCII letters only.
- If a title starts with a backtick, put the title in double quotes (YAML).

| Not clear | Clear |
|---|---|
| Kui tellimus on kinnitatud, the user cannot change it. | When the status of an order is `Kinnitatud` (confirmed), the user cannot change the order. |
| The kinnitatud tellimus is read-only. | An order with the status `Kinnitatud` is read-only. |
| Salvesta is disabled until the form is valid. | The `Salvesta` (save) button is disabled until the form is valid. |
| `Kinnitatud order` | the `Kinnitatud` order |

Glossary entry:

```markdown
| Term | Definition | Aliases | Scope |
|---|---|---|---|
| `Kinnitatud` | English: confirmed. The status of an order that an approver accepted. |  | orders |
```

The validator warns about words with letters outside the English alphabet outside backticks (`NON_ENGLISH_TEXT`), and about glossary terms in another language that a rule does not put in backticks (`UNMARKED_TERM`). It cannot find words in another language that use only English letters. The author and the reviewer must check them.

## Rule format

A rule is one Markdown file with YAML frontmatter, in `applications/<application>/`. The frontmatter must match [the schema](schemas/rule-frontmatter.schema.json).

| Field | Required | Content |
|---|---|---|
| `id` | yes | A stable, unique ID, for example `BR-008.05.02` or `UX-TABLE-003`. It does not change when the file moves. |
| `title` | yes | One line. |
| `application` | yes | The application folder name. |
| `kind` | yes | `business`, `ui-standard` or `api-standard`. An `api-standard` rule (errors, pagination, naming, status codes, versioning, idempotency) is in `applications/<application>/api-standards/`, and only those rules are there. |
| `scope` | yes | `application`, or a module or domain name. |
| `tags` | no | Lower-case words. |
| `related` | no | Links to other rules: `relates_to`, `depends_on`, `refines` or `exception_to`. The link goes from this rule to the other rule. An `exception_to` link needs a `reason`. |
| `operations` | no | API operations the rule applies to: `{ spec, operationId }`, with the spec ID of the API spec store. Do not copy the spec into the knowledge base. |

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
