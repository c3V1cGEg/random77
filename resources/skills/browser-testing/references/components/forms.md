# Forms and business documents

Use for forms such as contracts, insurance policies, applications, customer records, orders and multi-step workflows. Identify the actual business rules, required fields, input types, defaults, dependencies and completion criteria before filling. Use approved synthetic data and an authorized environment; do not accidentally issue real policies, sign contracts, submit external messages or create real transactions.

- Initial state: verify labels, required/optional indicators, defaults, prefilled values, read-only fields, disabled controls, sections and available options against requirements.

- Field types: verify text, numbers, money/precision, dates, dropdowns, checkboxes/radio buttons, multi-select and attachments where present. Include relevant valid values and format/length/range checks. Verify entered values are retained and correctly interpreted, with explicit currency, timezone or units when relevant.

- Dependencies: changing contract/policy type or customer category may change available options, required fields, visibility, calculated premium/price or date constraints. Test permitted and rejected combinations; verify stale hidden values are not inappropriately submitted and recalculation follows requirements. Do not invent pricing formulas.

- Validation: missing required values, invalid formats/ranges, incompatible dates or selections, meaningful field-level/form-level messages, correcting a rejected input, and no unintended persisted record from failed submission.

- Workflow: verify next/back navigation, draft/save/resume, cancel/reset, confirmation, submit and duplicate-submission prevention when supported. Assert actual resulting business state and correct identity/reference, not just success toast.

- Persistence: reopen or reload the saved record and compare all relevant entered and derived values with the intended values; verify authorized cross-user visibility when in scope. Check final document/summary content against the form if generated and permitted. Distinguish a draft from an issued/approved/finalized document.

- Record case inputs, expected field values and business outcome, actual values, assertions, evidence, and cleanup. Use boundary, negative, multi-user, permission and combinatorial strategies only where applicable.
