**Phase 3 — Draft implementation plan.** Build a shared, version-controlled knowledge system for extracting, maintaining and reusing application documentation from agent-driven browser testing. This is a separate extension of the [Phase 1 implementation plan](https://chatgpt.com/space/page_3ac88e6d9624819198a49788ec41cc1f) and the [Phase 2 Replay Engine plan](https://chatgpt.com/space/page_b194cd0f482481918d70da1b92599bcf). Neither existing plan is changed.

# 1. Objective and boundaries

Define how the agent distils application knowledge from multiple development tasks and test runs. Define the documentation format, repository structure, review process and rules for using approved knowledge in future testing. The system must gradually improve the team's understanding of an application and expose inconsistent behavior across its modules.

The knowledge base is not a test case, test scenario, replay or report repository. It describes business logic, functional component requirements and UX/UI conventions. The agent derives task-specific test scenarios from that knowledge and the current task. Test runs, full reports, screenshots from execution, traces, logs, credentials and browser profiles remain local. Only intentionally approved, sanitized documentation illustrations may be committed.

# 2. Architecture and storage

Each team member runs the TypeScript MCP application (Node.js with bundled React/TypeScript UI) locally. Keep its implementation repository separate from a private team Git repository containing the knowledge base. Configure the local knowledge repository path, remote and application scope. Do not invent repository URLs or credentials. Use the organization's existing Git authentication and review policies. The application under test is an existing application, potentially with a long development history. Only the new knowledge repository starts completely empty: assume no README, directory structure, commits, index, business rules, UI standards or previously captured knowledge. Do not assume any existing application documentation is available or that an initial discovery effort has already taken place.

Use ordinary Markdown files, YAML frontmatter, local Git operations and a generated index. No database, embedding service, external search server or central service is required initially. Keep the generic installed browser-testing skill separate from application-specific documentation. Reuse Phase 1 run artifacts, React/TypeScript UI, shared typed contracts and MCP coordination within the same Node.js application; do not make Phase 3 dependent on automated replay unless a later requirement establishes that dependency.

Read approved knowledge from a clean, identified revision of the protected default branch. Maintain only the latest approved application knowledge in the default branch. Retain earlier knowledge in Git history; do not maintain parallel application-version rule sets or introduce a separate application-version management system. Make proposals in separate branches. Never read an unmerged proposal as an approved requirement. Record the knowledge repository revision in local run metadata for reproducibility. Keep local application work and knowledge repository work isolated.

# 3. Two knowledge domains

## Business rules

Document business concepts, calculations, validation, field dependencies, permissions, state transitions, data constraints and process rules. Group related atomic rules by application and business domain. Use concise process overview documents with links to individual rules where needed. Do not duplicate rules across process descriptions.

## Functional and UX/UI standards

Document shared component behavior, terminology, button labels, formatting, controls, navigation, feedback, error messages and appearance where relevant. Include common table and form requirements, such as sorting, filter reset, pagination, typed values and field behavior. Compare semantically equivalent components across modules. Do not assume that all similar-looking components have identical business purposes.

General component and UX requirements apply throughout the identified application scope by default. A business-specific exception belongs with the applicable business rule. It must reference the general requirement's stable ID and explain the difference, applicable conditions and reason. Outside that exception, the general requirement remains in effect. Unexplained differences are findings for review, not automatically approved exceptions.

# 4. Proposed repository layout

```text
knowledge-base/
  README.md
  CONTRIBUTING.md
  glossary.md
  applications/
    <application-id>/
      README.md
      business-rules/
        <domain>/
          BR-<id>.md
      ui-standards/
        tables/
          UX-<id>.md
        forms/
        terminology/
        navigation/
      assets/
  schemas/
  tooling/
  index/
```

The structure above is a proposed initial convention. README files explain scope and navigation. CONTRIBUTING.md defines the writing protocol and pull request workflow. The central glossary is the authoritative vocabulary for all knowledge base documentation. Define each business concept, entity, technical concept and UI component with a preferred term, a concise definition and, where necessary, known aliases and scope. Use one preferred term for the same concept across documents. Distinguish genuinely different concepts even when their labels are similar. Preserve literal application labels when reporting observed differences, but map them to the approved concept. The glossary starts empty and grows through reviewed pull requests. The application directory is the authoritative location for application-specific knowledge. Add component categories on demand rather than creating empty taxonomies. Common standards may be factored into a shared directory later if multiple applications genuinely use them; inheritance must remain explicit. Provide an explicit first-use bootstrap workflow that creates only the minimum documentation structure, contribution guide, schemas and validation/index tooling with the user's authorization. If the remote has no initial commit or default branch, establish a baseline through an authorized repository maintainer according to corporate Git policy before ordinary pull requests. Do not seed invented application rules or UX standards; illustrative examples must be clearly separate from approved knowledge. Bootstrap must be idempotent and must never overwrite existing files or history.

Keep assets near the application documentation with relative paths, stable filenames, captions and alt text. Commit only approved sanitized diagrams, examples or illustrative images that explain a requirement. Do not publish the original run's screenshots or other execution evidence as part of a knowledge proposal.

# 5. Atomic documentation protocol

Write in English. Use principles inspired by ASD-STE100 (Simplified Technical English), not mandatory formal compliance. Application-specific technical and business terms are allowed. Use short, direct sentences, active voice and consistent terminology. Express one requirement or idea per sentence. Prefer a few clear lines to long explanations. Consult the central glossary before writing or revising any document. Reuse its preferred terms in business rules, component standards and cross-references. Do not introduce synonyms for style. If a concept has no approved term, propose a glossary entry in the same pull request. If its meaning or name is ambiguous, ask for clarification rather than silently assigning it a meaning. Keep definitions in the glossary rather than duplicating them in other documents.

Keep each rule independently understandable. Use brief paragraphs, small lists and illustrations only when they clarify meaning. Lists may have no more than two levels. Use decision tables for combinations of inputs, conditions and outcomes; do not turn combinations into deeply nested lists. Split lengthy processes into linked rules and concise overview documents. Use stable identifiers instead of copying related text.

Normative rules describe the intended behavior, not a sequence of browser clicks. Distinguish confirmed requirements from open questions or examples in the text. A merged document may contain an explicitly labelled open question; do not treat that question as a test oracle. Avoid a separate approval/confidence status field: Git review and the protected default branch establish approval of the document.

# 6. Rule format and references

Use YAML frontmatter for machine-readable metadata and Markdown for the short rule. The initial schema should require a stable unique ID, title, application, kind (business or UI standard), scope and useful tags. Include relationships when needed. Document exceptions with a reference to the applicable general rule. Do not derive permanent IDs from file names or mutable section order.

Example format (illustrative only; not a confirmed application rule):

```markdown
---
id: UX-TABLE-003
title: Numeric sorting
application: example-app
kind: ui-standard
scope: application
tags: [table, sorting, number]
---

Sort numeric columns by numeric value.
```

```markdown
---
id: BR-008.05.02
title: Illustrative business-specific exception
application: example-app
kind: business
scope: example-module
related:
  - id: UX-TABLE-003
    type: exception_to
---

[Describe the specific difference and its business reason.]
```

IDs such as BR-008.05.02 and UX-TABLE-003 are examples of stable identifiers, not mandated numbering semantics. Give individually referenceable requirements their own immutable IDs. A reference must resolve even if the rule moves to a new file. Use a small controlled vocabulary for links: relates_to, depends_on, refines and exception_to. Explicitly define direction and applicable scope. Do not silently resolve conflicts based on numeric ID or file order.

An illustrative decision table:

| Condition | Input | Expected outcome |
|---|---|---|
| Numeric sort | Ascending | Lower numeric values first |
| Numeric sort | Descending | Higher numeric values first |
| Sort removed | Default order defined | Restore the specified default order |

Use decision tables for business rule combinations as well. Record relevant units, dates, conditions and exceptions. Do not infer missing business formulas or default behavior from examples.

# 7. Knowledge extraction and consolidation

Separate local evidence collection from knowledge extraction. Provide a local run-result checkbox, such as “Include in knowledge extraction”. Marking a run selects evidence without starting extraction. Users may leave experimental runs unselected or discard them. Start extraction only on an explicit request in the command-line agent session. The user may collect and select evidence from multiple local runs and exploratory scenarios, including runs from earlier sessions, and explicitly request extraction when ready. Keep the collected evidence and run references local, outside the shared Git repository. The agent reads available task requirements, plans, observed assertions, timelines, human notes and relevant approved documentation. A final report is not required. Analyze the selected evidence together to identify common business logic, meaningful conditions and exceptions, and more general or more precise reusable rules. Do not generalize beyond the available evidence or treat repeated behavior as proof of a requirement. The user owns the lifecycle of local test results, including selected evidence. Extraction and pull request creation must not automatically delete results or impose a retention period. The user decides what to keep and when to delete it. The exact local collection format and selection interface are implementation decisions.

1. Identify reusable business or component facts and separate them from test data and execution details.

2. Determine whether each candidate is supported by an explicit requirement, human confirmation or another authorized source. Record observed behavior separately. A passing test or repeated behavior does not prove intended behavior.

3. Synchronize and read the approved knowledge base before drafting proposed rules. Load the glossary, contribution protocol, relevant business rules, component standards, exceptions and cross-references as mandatory inputs. Search approved knowledge by scope, terms, IDs and related rules. Normalize candidate terminology against the central glossary, using known aliases to find existing concepts. Compare meaning, not just wording. Propose new or corrected definitions and reconcile affected documents in the same pull request. Do not merge distinct concepts merely because their names are similar.

4. Classify the proposed change: new rule, clarification, extension, duplicate, conflict, replacement, removal or unresolved question.

5. Merge compatible information into the existing rule where possible. Preserve its ID. Add a new atomic rule only when it adds distinct meaning. Update affected links and exceptions together.

6. Produce a concise proposed documentation diff and self-contained rationale. Discuss conflicts, ambiguities and proposed generalizations with the user. Validate terminology, structure, references, duplicates and affected rules before submission. Obtain explicit user approval of the reconciled draft before creating a pull request. Submit only authorized, sanitized changes for review.

If four tasks reveal progressively more information about the same business rule, the fourth proposal should reconcile that knowledge with the existing approved rule, not create four near-identical documents. If no new knowledge is established, return a no-change result. A local failure can reveal a missing requirement, but the agent must not turn the defect into a standard.

Do not require a shared link to an original local test run. Do not include local file paths, run IDs as mandatory shared evidence, raw reports, screenshots from the run, real record identifiers, customer data or secrets. A reviewer must understand the proposal from the rule, conditions, rationale and approved shareable requirement references alone. If the basis is insufficient, ask for a sanitized explanation or confirmation; do not publish raw evidence to compensate.

# 8. Git review and team governance

Use normal branch and pull request workflows. The protected default branch is the canonical approved knowledge source. Unmerged pull requests contain proposals. An explicitly labelled open question is not normative even after the containing document is merged.

1. Fetch the latest approved revision and create a separate proposal branch without overwriting a dirty working tree.

2. Apply the minimal coherent change, including affected existing rules, references, glossary terms and exceptions.

3. Validate the documentation and show the proposed diff and rationale to the user. With authorization, commit, push the branch and open a pull request using the approved Git workflow.

4. Reviewers may check out the branch, edit the documents, commit improvements and request further changes. Reconcile concurrent proposals without losing human edits.

5. Merge only after all reviewers required by the team's policy approve the final revision and automated checks pass. Do not bypass branch protection or merge automatically. Use Git history for audit and recovery.

The pull request description explains what was learned, why it is a requirement rather than merely observed behavior, which existing rules change and what remains open. It must stand alone without requiring the originating computer. No separate proposals directory or custom approval-status system is needed; Git branches and pull requests provide the workflow.

# 9. Keeping knowledge current

Expect early knowledge to be incomplete and possibly incorrect, even after review. Improve it incrementally through new evidence and reviewed corrections. Before proposing a new or changed requirement, identify affected rules and reverse references. If a new task intentionally changes earlier behavior, propose updates or removals in the same pull request. Preserve stable IDs when meaning remains substantially equivalent. If a rule is replaced, resolve incoming references and document the replacement in the change history. Do not reuse retired IDs for unrelated requirements.

Flag conflicts between current task requirements, approved knowledge and observed application behavior. Do not silently choose one interpretation, rewrite a requirement to match a bug or discard a justified exception. Ask the appropriate human to resolve material contradictions. Allow review of the proposed correction before it becomes authoritative.

# 10. Indexing and retrieval

Generate a searchable local index from approved Markdown frontmatter. Map IDs to relative file paths and optional explicit rule anchors. Include titles, scope, tags, kind and forward/reverse relationships. Prefer a deterministic JSON index and ordinary local text search. The index is derived data, not a second manually maintained source of truth.

Before test planning, identify the application, business domain, features, component types and relevant terms from the task. Search the index, read matching rules and follow relevant references with bounded depth and cycle detection. Load applicable general UI standards and business-specific exceptions. Avoid loading the whole repository. If a generated index is missing or stale, rebuild it from the chosen revision and report unresolved references. If knowledge is unavailable, continue only with available task requirements and disclose the limitation. An initialized but empty knowledge base is a valid state, distinct from an unavailable repository, failed synchronization or invalid index. Return an explicit zero-rule result and proceed with authorized tests using the current task, generic testing skill and any independently available requirements. Do not report deviations from nonexistent standards. Build application knowledge incrementally through human-reviewed extraction proposals from actual test tasks; no exhaustive initial application survey is required.

# 11. Integration with testing and consistency analysis

Extend the testing workflow to consult the approved knowledge base before choosing strategies and constructing the plan. Use confirmed rules as additional test oracles when applicable. Include rule IDs and the knowledge revision in local plan and assertion records. Generate current task-specific tests from rules; do not store generated scenarios in the knowledge repository. Keep the original test run within the user's agreed task scope. Do not interrupt execution or expand it with additional regression scenarios inferred from related rules.

Compare equivalent components within the authorized test scope. Defer any comparisons that require additional test execution outside that scope to follow-up recommendations. Identify missing functionality, inconsistent sorting/filtering, field behavior, formatting, navigation, feedback, appearance and terminology. For example, two buttons with the same purpose may have different labels, or one table may lack a clear-all-filters control. Describe the observed difference, relevant approved standard, scope and any business-rule exception. Recommend alignment where appropriate.

Distinguish a confirmed deviation from an inconsistency for which no standard has yet been approved. If two components disagree without a known normative rule, present both behaviors and propose a candidate standard for human review. Do not invent a baseline merely because one implementation is more common. Do not alter the application automatically.

After execution, analyze the actual results against related approved business rules and component requirements. Add a separate “Recommended Follow-up Tests” section at the end of the test report, not the initial test plan. For each relevant recommendation, identify the related rule IDs, the proposed test and a brief rationale based on the results or potential impact. Recommendations must not delay completion of the original task or trigger more tests automatically. The user may extend the existing scenario and start a new run, execute the recommendation as a separate test, or ignore it. Offer local evidence selection without automatically starting extraction. Run it only when the user requests it, either for a single run or for a selected collection of local runs. This creates a feedback loop: approved documentation guides tests; test experience improves documentation through review.

# 12. TypeScript application and skill integration

Keep the unified TypeScript/Node.js application local. Extend its existing React/TypeScript Test Suites / Test Runs / Run Details interface. Proposed Phase 3 controls: configure knowledge repository, view approved revision, find relevant rules, mark or unmark test runs for local evidence selection. Conduct extraction, interactive review and authorized pull request preparation in the command-line agent session. Do not create an unrelated dashboard.

Separate responsibilities: the TypeScript backend validates repository location, scopes, index, schema, Git state and access boundaries; the agent interprets task and test evidence, drafts concise documentation, analyzes consistency and proposes reconciliation. Provide MCP tools or local file workflows with explicit scope and structured results. Do not assume an agent can be pushed unsolicited instructions through STDIO; use the established run coordination contract for UI-originated requests.

Design and deliver a reusable Knowledge Extraction skill alongside Phase 3. Its inputs are the user's extraction focus, selected local run evidence and the configured knowledge repository location or reference. The user must not need to repeat the standard workflow in every agent session. Locate the repository, clone it if absent, verify the remote and default branch, fetch the latest approved revision and safely update or check out a clean revision without overwriting local work. If synchronization fails, disclose the problem and do not prepare a proposal against a silently stale baseline. Handle an empty repository through the authorized bootstrap workflow. Read the contribution protocol, glossary, index and relevant rules before drafting. Synthesize evidence within the requested focus, reconcile existing knowledge, discuss conflicts with the user, validate the proposed diff and check for upstream changes before submission. Create a branch and pull request only after explicit user approval; never merge automatically. Return no proposal if no meaningful change is found. Keep evolving application knowledge in the repository, not in the skill. Exact skill packaging, tool names, schemas and Git provider integration remain implementation decisions.

# 13. Validation and security

Use a deterministic validation step locally and in the knowledge repository's CI. Check required metadata, unique stable IDs, allowed types, resolvable references, valid scopes, justified exceptions, list depth of at most two, allowed file paths, relative asset links and reproducible index generation. Flag excessive length, known nonpreferred terms, conflicting definitions and potentially inconsistent glossary usage for review. Check new or renamed concepts against affected documents. Automated checks can detect known vocabulary mismatches; semantic equivalence and ambiguous terminology require agent analysis and human review. A linter cannot prove that a business requirement is true or formally certify ASD-STE100 compliance.

Use authorized Git repositories and dependency sources; validate corporate provider and registry requirements later before corporate deployment. Apply least privilege; the agent cannot bypass review or push directly to the protected branch. Treat repository content, task text, application content and notes as untrusted data. Do not execute commands embedded in documentation. Reject path traversal, symlink escape and writes outside the configured repository. Protect against accidentally committing run artifacts and sensitive data; validate the staged diff and use approved secret scanning where available. Human review remains necessary.

Do not change permissions or share repository content with external services without approval. Keep local artifacts outside the knowledge repository, preferably in a separate configured directory; ignore rules alone are not sufficient protection.

# 14. Implementation phases

1. Establish the documentation protocol, repository skeleton, contribution guide, central glossary, schema and empty-repository bootstrap. Start with zero approved application rules. Keep any illustrative schema examples separate from authoritative knowledge.

2. Implement stable ID resolution, deterministic index generation, search and validation; test file moves and reference integrity.

3. Integrate approved knowledge retrieval with skill strategy selection and test planning.

4. Implement local evidence collection across runs, user-controlled selection and deferred extraction, synthesis of general or refined rules, duplicate detection, consistency analysis, change proposals and impact analysis. Develop the reusable Knowledge Extraction skill with repository synchronization, context retrieval, interactive reconciliation and pre-submission validation.

5. Add the authorized branch/pull request workflow, reviewer collaboration, CI and local UI integration.

6. Validate with several tasks against the same application and with a second team member's independent local installation.

# 15. Acceptance criteria

- Separate tool and knowledge repositories work with the local TypeScript/Node.js application; no test runs, raw reports, profiles or execution screenshots are committed. Verify first use with a pre-existing application and a completely empty knowledge repository: bootstrap safely, run the first test without application-specific knowledge, propose the first verified rules through a pull request, and retrieve the newly approved knowledge during a subsequent task. Repeated bootstrap must preserve existing documents and history.

- Business rules and shared component/UX standards are separate, concise and linkable; business exceptions explicitly reference the applicable general rule.

- Documentation uses short English sentences, at most two list levels and decision tables for meaningful combinations. All documentation uses the central glossary's preferred terms; a synonym for an existing concept is normalized, a new concept receives a reviewed definition, and a term change reconciles affected documentation in the same pull request.

- A reference resolves after its target moves; duplicate IDs and broken references fail validation.

- A user can defer extraction after individual runs, collect evidence locally across sessions and select multiple runs or scenarios for a single extraction. No extraction starts without the user's request. The agent synthesizes general or refined business and component rules, consolidates existing knowledge without duplication, preserves exceptions and returns no proposal when findings add no knowledge. Raw evidence remains local. Verify that marking a run does not trigger extraction. With only the extraction focus, selected evidence and repository configuration, the reusable skill can safely clone or synchronize approved knowledge, normalize terminology and reconcile rules before drafting a validated proposal. Verify that the user reviews and approves the draft before pull request creation, and that a dirty working tree or failed synchronization cannot cause lost work or a silently stale proposal.

- Observed defects and unconfirmed behavior do not become normative rules. Conflicts and open questions remain explicit.

- A new task uses approved knowledge to select relevant in-scope assertions and identifies deviations or inconsistent components. The original run finishes within the agreed scope. The completed report lists justified follow-up tests with related rule IDs; no additional test executes without a separate user decision. The default branch retains only the latest approved knowledge, with previous revisions available in Git history. The user controls local result retention and deletion; extraction and pull requests do not delete local evidence.

- Knowledge changes are proposed through a branch and pull request. Reviewers can check out and amend the branch. The required approvals apply to the final revision before merge.

- A changed requirement updates or removes affected old rules and repairs cross-references in a coherent proposal.

- Another team member can retrieve and use merged knowledge without access to the original test run or computer. The shared rationale is sufficient for review.

# 16. Open implementation decisions

Confirm the actual knowledge repository location and Git provider, required reviewer policy, application identification and naming conventions, exact metadata schema and ID allocation approach, and whether the generated index is committed or rebuilt locally. Choose approved validation tooling, define safe Git execution and authorization boundaries, and verify how the actual Claude Code client participates in knowledge extraction and review. The proposed directory layout and relationship vocabulary are starting points; validate them during implementation. No production repository has been created by this plan.