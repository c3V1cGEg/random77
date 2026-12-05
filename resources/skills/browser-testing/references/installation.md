# Installation and updates

The server packages one canonical English skill tree in application resources and returns a single Markdown bundle. The bundle begins with bootstrap instructions, semantic version, bundle identifier and a manifest of every relative path. Use exact line-based file boundaries, such as BEGIN FILE: path and END FILE: path; delimiters must be unique and must not occur as literal boundary lines in file bodies. Prefer a manifest with UTF-8 byte lengths and SHA-256 checksums computed by the implementation from the canonical files. Never invent checksum values.

1. Obtain the user's approved project skill directory and check write permission. List get_testing_skill with tools_enable(toolsets=["skill"]), then compare the installed version with get_testing_skill(mode="version"). For an unchanged version, skip retrieval unless repair is requested.

2. Request get_testing_skill(mode="bundle") only on install/update. If the client reports truncation or the manifest/footer is incomplete, stop; do not install. The implementation must verify client size limits.

3. Parse manifest and boundaries deterministically, preferably using approved local tools. Extract exact file content; do not include envelope markers. Reject absolute paths, traversal, duplicates, unknown paths, missing files, symlink escapes or inconsistent versions. Verify lengths/checksums when supplied.

4. Stage the complete tree in an approved sibling location. Check required SKILL.md frontmatter, version, relative references and file integrity. Detect local modifications; ask before overwriting conflicts. Preserve an existing version until the validated staged tree can be committed. Roll back on failure.

5. Install in .claude/skills/browser-testing and verify actual files and client recognition. Reload or restart Claude Code if required. The agent, not the server, writes client-local files under approved permissions. Record installed version and bundle identifier using a local manifest. Normal tests use local references, not repeated MCP downloads.

The implementation agent must generate the outer Markdown bundle and manifest from these sources, with a complete bootstrap and final completion marker; test install, update, no-op, truncation rejection, rollback and actual client recognition.
