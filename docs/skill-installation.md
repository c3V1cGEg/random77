# Skill installation and update — validation record

The MCP server never writes files on the client machine. `get_testing_skill(mode="bundle")` (listed
after `tools_enable` with the group `skill`) returns one self-describing Markdown bundle; the agent installs it into the project's
`.claude/skills/browser-testing` directory following `references/installation.md`.
`src/server/skill/install.ts` is the reference installer that defines the expected behaviour and
is what the tests exercise.

## Installer behaviour

1. **Validate first.** The bundle goes through the reference parser (`parseBundle`): header, manifest,
   per-file checksums and byte counts, `BEGIN`/`END` framing, the final `BUNDLE COMPLETE` line,
   safe relative paths, no duplicates. Any failure → `BUNDLE_REJECTED`, nothing touched.
2. **Compare versions.** The installed version and per-file checksums come from
   `.bundle-manifest.json` in the skill directory. Same version → `unchanged` (no writes; local
   edits and missing files are reported). Older bundle → `DOWNGRADE` unless explicitly allowed.
3. **Classify local changes** against the installed manifest:
   - unmodified file → replaced by the new version (or removed if the new version drops it);
   - modified, and the new version does not change it → local edit kept (`keptModified`);
   - modified, and the new version changes or removes it → `CONFLICT`, nothing touched, unless
     `force` (reported in `overwritten`);
   - file the user added → carried over (`keptExtra`).
4. **Stage outside `.claude/skills`** (in `.claude/.skill-install/`), so Claude Code never
   discovers a half-written or backup copy; verify the staged bytes.
5. **Swap** by renaming the old directory to a backup and the staged one into place. Any failure
   restores the backup exactly (`INSTALL_FAILED`, rolled back); a failed first install leaves no
   directory. The work directory is removed afterwards.
6. Install paths that pass through a symlink are refused (`UNSAFE_TARGET`).

## Scenarios executed

| Scenario | Where | Result |
| --- | --- | --- |
| Initial install of the real 1.0.0 bundle, byte-exact, manifest written, no staging left | `tests/unit/skillInstall.test.ts` | pass |
| Same version → no-op; damaged/missing files reported; `repair` restores them | same | pass |
| Upgrade: changed files replaced, dropped files removed, untouched local edit and user file kept | same | pass |
| Conflicting local edit → `CONFLICT` with no changes; `force` overwrites; downgrade refused | same | pass |
| Truncated (half, missing footer), tampered byte, `../` path, duplicate path → rejected, installation unchanged, nothing written outside | same | pass |
| Failure after staging and after the swap → previous installation restored exactly | same | pass |
| Install path through a symlink → refused, nothing written to the link target | same | pass |
| Bundle over MCP round-trips byte-exact; over-limit bundle fails explicitly (`BUNDLE_TOO_LARGE`) | `tests/integration/skill-tool.test.ts` | pass |
| Claude Code recognizes the installed skill | manual, Claude Code 2.1.332 on Linux | pass (see below) |

### Client recognition

Installed the 1.0.0 bundle (`browser-testing@1.0.0+156bc8a32572`) with the reference installer into
an empty project, then asked Claude Code in that project to list the skills available to it:
`browser-testing` was listed. The same prompt in an empty project without the install did
not list it. No reload was needed for a new session.

## Not verified here

- Installation performed by the agent itself in an interactive session (writing the files with its
  own tools from the MCP response) — covered by the end-to-end client validation.
- The size the real client accepts: the 1.0.0 bundle is 38.8 KB (≈10 000 tokens), below Claude
  Code's default 25 000-token MCP output limit; the server refuses bundles over 80 000 bytes
  instead of sending one the client would truncate.
- Windows and macOS file systems (rename semantics, symlink permissions).
