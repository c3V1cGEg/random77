# Language and terms

The application can use another language than English, for example Estonian. A reader must see at once which words are the application's terms and which words are the English description. These rules apply even when the repository's `CONTRIBUTING.md` does not have them yet.

## Rules

- Write all text in English: titles, rules, glossary definitions, image alt text, the PR description.
- Put text that the application shows in backticks, exactly as the application shows it: labels, buttons, menu items, field names, status values, messages, document types. Do this for English application text too.
- Text in backticks is literal. Never translate, shorten or inflect it. Use the form that the application shows, and build the English sentence around it: "the `Tellimus` page", not "the tellimuse page".
- One term in one pair of backticks. No English words in the backticks; no application words outside them.
- After the first use in a rule, give the English meaning in parentheses: `Kinnitatud` (confirmed).
- Never write a sentence or a phrase in the application's language, and never mix the two languages in one phrase.
- IDs, file names, folder names, scopes and tags: English, ASCII letters only.
- If a title starts with a backtick, put it in double quotes in the frontmatter.

| Not clear | Clear |
|---|---|
| Kui tellimus on kinnitatud, the user cannot change it. | When the status of an order is `Kinnitatud` (confirmed), the user cannot change the order. |
| The kinnitatud tellimus is read-only. | An order with the status `Kinnitatud` is read-only. |
| `Kinnitatud order` | the `Kinnitatud` order |

## Glossary entries

- A domain term in another language needs a glossary entry. Propose it in the same change as the rule that uses it.
- `Term` cell: the term in backticks. Definition: starts with `English: <translation>.`, then the definition in English.
- Use the English translation in the rule text only as the meaning in parentheses. The term in backticks is the preferred term.
- Do not add the English translation as an alias. An alias is a term not to use.

```markdown
| `Kinnitatud` | English: confirmed. The status of an order that an approver accepted. |  | orders |
```

## Where the terms come from

- Copy application text from the evidence (the page, the accessible name, the message), not from memory. If the evidence does not show the exact text, ask the user.
- If you do not know the meaning of a term, ask the user. Do not guess a translation.

## Validator warnings

knowledge_write and knowledge_review return these warnings. Fix them in every file that you change.

| Code | Meaning | Fix |
|---|---|---|
| `NON_ENGLISH_TEXT` | Words with letters outside the English alphabet, outside backticks. | Put application text in backticks; write the rest in English. |
| `UNMARKED_TERM` | A glossary term in another language without backticks. | Write it in backticks. In the glossary, put the `Term` cell in backticks. |
| `NO_TRANSLATION` | A glossary term in another language without `English: <translation>.` | Add the translation at the start of the definition. |

The validator cannot find words in another language that use only English letters (for example "tellimus" when it is not in the glossary). Check the text yourself.

## Existing rules that break these rules

- When you change a rule, also fix its language and term marks. This is a clarification: keep the ID.
- Do not change other rules unless the user asks. Tell the user which files have the warnings above. knowledge_review shows the first 20 warnings; the user can list all with `browser-testing knowledge validate`.
- If the user asks for a clean-up, propose it as a separate change on its own branch: one clarification for each rule, and the glossary entries. Change only the marks and the language, not the meaning. If a sentence is not clear enough to translate, ask the user.
