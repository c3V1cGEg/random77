---
name: knowledge-extraction
description: Turn test evidence that a human selected into reviewed changes to the team's testing knowledge base (business rules, UI standards and glossary), using the local browser-testing MCP server.
metadata:
  version: "1.1.0"
---

# Knowledge extraction

Use this skill only when the user asks for knowledge extraction, for one run or for the runs they selected. Marking a run in the UI selects evidence. It does not start an extraction.

The knowledge repository is the user's Git clone. The server reads the approved knowledge from the remote default branch. You write approved changes into the working tree of the checked-out branch. The user commits, pushes and opens the pull request.

## Non-negotiable rules

- Start only on an explicit request from the user in this session. Keep to the focus that the user gives.

- Never create, switch or delete branches. Never commit, push, merge or open a pull request. Never run `git init` or `git clone`. Tell the user what to do instead.

- A passing test or repeated behavior does not prove a requirement. Write a rule only from an explicit requirement, a human confirmation or another authorized source. Record observed behavior separately, as an open question.

- Never turn a defect into a rule. A failure can show a missing requirement; ask the user what the intended behavior is.

- Never put run IDs, local paths, raw reports, screenshots from a run, real record IDs, customer data or secrets into the repository. A reviewer must understand each change from the rule text and the rationale alone.

- Write only after the user agrees to the draft in this session. Keep the user's own uncommitted edits. Never overwrite a file that you did not read in this session.

- If nothing new is established, return "no change". Do not write files to show activity.

- Write in English. Put the application's own text (labels, status values, terms in the application's language) in backticks, exactly as the application shows it. Never mix two languages in one phrase. Follow references/language.md.

## Workflow

1. Synchronize. Call knowledge_status. If the state is `unavailable`, `not-a-clone` or `no-default-branch`, stop and tell the user what is missing. If the state is `fetch-failed`, tell the user and do not prepare a change against a stale baseline. If the state is `empty`, the bootstrap of the clone comes first (knowledge_write, with the user's authorization).

2. Check the working tree. knowledge_review shows the checked-out branch and its current changes. If the user is on the default branch or on a detached HEAD, ask them to create or check out a knowledge branch. Changes from several extractions can collect on one branch.

3. Collect evidence. knowledge_evidence without `run` lists the selected runs. Read the runs in the user's focus, page by page. Separate reusable business and component facts from test data and execution details.

4. Read the approved knowledge. Read `CONTRIBUTING.md` and the glossary (knowledge_read with `glossary: true`). Search with knowledge_search by terms, aliases, scope, tags and IDs, and read the matching rules with their references. Compare meaning, not wording.

5. Classify each candidate change (references/classification.md): new rule, clarification, extension, duplicate, conflict, replacement, removal or open question. Prefer a change to the existing rule. Keep its ID. Add a new rule only for a distinct meaning. Never reuse a retired ID.

6. Draft. Follow the writing protocol in `CONTRIBUTING.md`: short sentences, one requirement per sentence, glossary terms, at most two list levels, decision tables for combinations. Follow the language and term rules (references/language.md): English text, application text in backticks, a glossary entry with an English translation for each term in another language. Update affected links, exceptions and glossary entries in the same change.

7. Discuss. Show the user a short draft: each change, its class, the source that makes it a requirement, and the affected rules. Ask about conflicts and unclear terms. Do not choose an interpretation silently.

8. Write after the user agrees. Use knowledge_write for each file. Then call knowledge_review: fix every validation error and every language warning (`NON_ENGLISH_TEXT`, `UNMARKED_TERM`, `NO_TRANSLATION`) in the files you changed, check the diff and the affected rules, and check upstream changes since the branch point.

9. Hand over. Give the user the PR description draft from knowledge_review (references/pr-description.md) and the next steps: review the working tree, commit, push and open the pull request. Do not delete or change local runs; the user owns them.
