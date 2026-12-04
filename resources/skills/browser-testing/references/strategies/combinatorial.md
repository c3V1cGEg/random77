# Combinatorial testing

Use when multiple inputs, controls, roles or states can interact. Identify factors and meaningful values from requirements, including default, unset/reset, valid, invalid, boundary and dependent states where applicable. Explicitly list constraints and distinguish impossible combinations from combinations the application should reject. Establish an independent expected result for each chosen combination.

Test individual factors first. For a small, important set, cover all feasible combinations; for larger sets use risk-based pairwise coverage or higher-order combinations where business rules require them. Pairwise means every feasible pair of factor values is covered; do not claim it unless the selected cases actually cover those pairs. Include explicitly required critical combinations and sequence-dependent transitions even if pairwise coverage already exists. Avoid a blind Cartesian product that wastes time or creates unsafe mutations.

Example grid factors: sort ascending/descending/none, text/numeric/date filter, one/multiple/no filters, pagination and search. Verify the actual matching row set and ordering, filter removal, retained/reset state and page boundaries according to requirements. Example form factors: contract type, policy type, customer category, coverage option, dates and dependent fields. Test required/optional/hidden conditions, incompatible combinations, validation and recalculated values; verify persisted values after submission.

Use a compact coverage matrix in the test plan: factors, selected combinations, constraints, expected outcomes, selection rationale, uncovered combinations. Reset or deliberately carry state between cases. Record actual coverage and failures; never label unexecuted combinations as passed.
