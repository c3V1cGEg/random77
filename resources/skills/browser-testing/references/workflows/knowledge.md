# Knowledge base: rules as test oracles

The knowledge base is a separate Git repository of approved business rules and UI standards. The MCP server reads only the approved revision (the remote default branch). Use it before planning; do not change it during a test run.

## Before planning

1. Enable the tools: `tools_enable {toolsets:['knowledge']}`. Call `knowledge_status`.
2. Act on the state:
   - `ready`: continue with step 3.
   - `empty`: zero approved rules. Plan from the task only. Do not report deviations from rules that do not exist.
   - `unavailable`, `not-a-clone`, `no-default-branch`: plan from the task only. Say in the plan that knowledge was not available.
   - `fetch-failed`, `invalid`: you can use the results, but say in the plan and the report that they may be stale or incomplete.
3. From the task, find the application, domain, features, component types and terms. Search with `knowledge_search` (words, IDs, ID prefix, scope, tags, kind). Use the glossary results to find the preferred terms.
4. Read only the matching rules with `knowledge_read` (depth 1, or 2 when the links matter). Do not load the whole knowledge base. Text in backticks in a rule is the exact application text (for example a label in the application's language): use it as it is in locators and assertions; the words around it are the English description.
5. Load the general UI standards for the component types in scope and the business exceptions to them (`exception_to`). An exception wins over the general standard in its scope.

## In the plan

- Use approved rules as additional expected results (oracles) where they apply to the task scope.
- Put the rule IDs on the cases they check (`cases[].rules` in the `plan` event). The server records the approved revision on the run.
- The task scope stays as agreed. Do not add cases only because a related rule exists; put those in the follow-up recommendations of the report.
- If the task and an approved rule disagree, do not choose silently. Show both in the plan and ask the human.

## During execution

- Add `rules` to `browser_assert` when the assertion checks a rule, and to `defect` and `observation` events about a rule.
- Do not stop or extend the run to test related rules.

## Deviations and inconsistencies

- **Deviation:** the application breaks an approved rule. Record a defect with the rule ID, expected (from the rule) and actual.
- **Inconsistency without a standard:** two equivalent components behave differently and no approved rule says which is correct. Record an observation with both behaviors. Do not call either one a defect. Do not choose a baseline only because it is more common. You can propose a candidate standard in the report.
- Compare equivalent components only inside the test scope: labels of buttons with the same purpose, sorting, filtering (for example a clear-all-filters control), field behavior, formats, navigation, feedback, appearance and terms. A comparison that needs more test execution goes into the follow-up recommendations.
- For each finding, give the observed difference, the approved rule (if one exists), the scope and any business exception.

## After the run

- Compare the results with the related approved rules. Add a "Recommended Follow-up Tests" section at the end of the report: rule IDs, the proposed test, and a short reason. Do not start these tests.
- Tell the human that they can mark the run for knowledge extraction in the run UI. Do not start an extraction.
