# Tables and data grids

Apply only to features present and relevant to the task. Prepare representative rows with known expected values, including distinct IDs, duplicate sort keys, blanks/nulls and representative text, numeric, currency, date/time, boolean or enum values as allowed. Confirm column-to-field mapping, correct formatting, data completeness, row identity, and correct display of values; distinguish visible data verification from underlying type verification.

- Sorting: for each applicable column verify ascending, descending and removal/reset to documented default order. Compare actual ordered values against independently derived expectations, including 2 versus 10, negative/decimal numbers, dates across months/years, ties, nulls, and text case/locale rules where relevant. Verify multi-column sorting only when supported, including precedence. Do not assume tie-break or default order if unspecified.

- Filtering: verify each supported data type and operator with matching and nonmatching values, exact/contains/range as appropriate, empty result, clearing one filter and clearing all. Assert row membership and exclusion, not just filter control state. Check AND/OR semantics against requirements.

- Search and pagination: check relevant matches, no results, page size, first/last/next/previous behavior, counts, duplicates or missing rows across inspected pages, and reset/retention of current page when filters or sorting change. For server-side or virtualized tables, inspect enough pages to justify the asserted scope; explicitly report partial coverage.

- Interactions: filter plus sort in both directions, multiple filters, sort plus pagination, search plus filters, reset/clear and refresh or navigation where persistence is specified. Check row actions target the correct stable ID after reordering, and verify actual changed record.

- Evidence: record dataset or expected row IDs, actual ordered values, filter predicates, counts and inspected page scope. Do not claim whole-table correctness from one screenshot or one visible page.
