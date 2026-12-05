# Tooling

## Install the command

The `browser-testing` command comes with the browser testing server (package `browser-testing-mcp`). Install it from the source that your team uses, for example a package file made with `npm pack`:

```sh
npm install --global ./browser-testing-mcp-<version>.tgz
```

## Validate

Validate the repository before you commit:

```sh
browser-testing knowledge validate .
```

The command checks the frontmatter, unique IDs, references, retired IDs, list depth, allowed paths, links and the glossary. It returns exit code 1 if it finds an error. Warnings are for the reviewer and do not change the exit code. Add `--json` for machine-readable output.

## CI

Run `tooling/validate.sh` on each pull request, in any CI system:

1. Check out the pull request.
2. Install Node.js 24 and the `browser-testing` command.
3. Run `sh tooling/validate.sh`. The job fails if the script returns a non-zero exit code.

Protect the default branch: require this job and a review before a merge.

## Index

The search index is made from the rules. It is not committed. To look at it:

```sh
browser-testing knowledge index . --out /tmp/knowledge-index.json
```
