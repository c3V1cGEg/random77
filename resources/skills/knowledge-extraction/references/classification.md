# Classification of a candidate change

Classify each candidate against the approved knowledge before you write it.

| Class | When | Action |
|---|---|---|
| New rule | A distinct requirement that no approved rule covers. | Add one atomic rule with a new ID. |
| Clarification | The meaning stays the same; the text becomes more precise. | Edit the existing rule. Keep the ID. |
| Extension | A new condition, value or case of an existing rule. | Edit the existing rule or add a decision table row. Keep the ID. |
| Duplicate | An approved rule already says it. | No change. |
| Conflict | The evidence or the task contradicts an approved rule. | Ask the user. Write nothing until a human decides. |
| Replacement | A new rule replaces an old rule with a different meaning. | Add the new rule, add the old ID to `retired-ids.yaml` with `replacedBy`, update all references. |
| Removal | The requirement no longer applies. | Remove the rule, add its ID to `retired-ids.yaml`, update all references. |
| Open question | Observed behavior without a confirmed requirement. | Add a labelled open question only if the user agrees. It is not a test oracle. |

## Sources

- A requirement comes from the task, an approved specification, or a human confirmation in this session.
- Observed behavior alone is evidence, not a requirement.
- The same behavior in several runs is still observed behavior.
- A defect shows a difference from a requirement. It never defines the requirement.

## Terms

- Use the preferred glossary term. Find existing concepts through their aliases.
- Do not add a synonym for style.
- If a concept has no approved term, propose a glossary entry in the same change.
- Do not merge two concepts because their names are similar.

## Several runs about the same rule

Reconcile all evidence with the one existing rule. Do not add one near-identical rule for each run.
