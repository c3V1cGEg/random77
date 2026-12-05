# Tooling

Validate the repository before you commit, and in CI on each pull request:

```sh
npx --package browser-testing-mcp browser-testing knowledge validate .
```

The command checks the frontmatter, unique IDs, references, retired IDs, list depth, allowed paths, links and the glossary. It returns a non-zero exit code if it finds an error. Warnings are for the reviewer and do not fail the command.

To make the search index (it is not committed):

```sh
npx --package browser-testing-mcp browser-testing knowledge index . --out index.json
```
