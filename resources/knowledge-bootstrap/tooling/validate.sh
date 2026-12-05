#!/bin/sh
# Validates this knowledge repository. Run it locally and in any CI system on each pull request.
# Needs the browser-testing command (see tooling/README.md). Set BROWSER_TESTING to use another command.
set -eu
cd "$(dirname "$0")/.."
${BROWSER_TESTING:-browser-testing} knowledge validate .
