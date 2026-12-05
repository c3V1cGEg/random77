#!/usr/bin/env bash
# End-to-end validation with a real Claude Code client. Run from a built checkout:
#   npm run build && xvfb-run -a examples/e2e/run.sh <work-dir>
# SCENARIO=multi runs the two-user approval workflow (examples/e2e/multi/) with a graceful restart
# of the application in the middle of the run.
# SCENARIO=replay records one approval case with the agent, then turns the run into a scenario,
# approves it and replays it through the UI API without the agent (examples/e2e/replay/).
# Needs: claude (logged in), python3 with python-xlib (PYTHON=...), an X display, a Chromium/Chrome.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
WORK="${1:?work dir}"
PYTHON="${PYTHON:-python3}"
SCENARIO="${SCENARIO:-single}"
case "$SCENARIO" in
  single) SC="$HERE"; PROFILES='[{ "id": "tester", "role": "Order clerk" }]'; MAX=1 ;;
  replay) SC="$HERE/replay"; PROFILES='[{ "id": "requester", "role": "Requester" }, { "id": "approver", "role": "Approver" }]'; MAX=2 ;;
  multi) SC="$HERE/multi"; PROFILES='[{ "id": "requester", "role": "Requester", "reopenAfterRestart": true }, { "id": "approver", "role": "Approver" }]'; MAX=2 ;;
  *) echo "unknown SCENARIO $SCENARIO" >&2; exit 2 ;;
esac
APP_PORT=47901
DEMO_PORT=47950
rm -rf "$WORK" && mkdir -p "$WORK/project" "$WORK/out"
P="$WORK/project"
CHROME="${BT_CHROME_EXECUTABLE:-$(ls -d "$HOME"/.cache/ms-playwright/chromium-*/chrome-linux*/chrome 2>/dev/null | sort | tail -1)}"

cat > "$P/browser-testing.config.json" <<JSON
{
  "server": { "port": $APP_PORT },
  "dataDir": "$P/.browser-testing",
  "artifactRoot": "$P/test-runs",
  "browser": { ${CHROME:+\"executablePath\": \"$CHROME\",} "maxSessions": $MAX },
  "profiles": $PROFILES,
  "policy": { "allowedDomains": ["127.0.0.1"] }
}
JSON
cp "$SC/project-CLAUDE.md" "$P/CLAUDE.md"

node "$HERE/demo-app.mjs" $DEMO_PORT > "$WORK/out/demo-app.log" 2>&1 &
DEMO=$!
# The application is started (and gracefully restarted by the human) through this script.
cat > "$WORK/app.sh" <<SH
#!/usr/bin/env bash
# app.sh start|restart: (re)starts the browser-testing application; restart stops it with SIGTERM first.
if [ "\$1" = restart ] && [ -s "$WORK/app.pid" ]; then
  kill -TERM "\$(cat "$WORK/app.pid")" 2>/dev/null
  while kill -0 "\$(cat "$WORK/app.pid")" 2>/dev/null; do sleep 0.2; done
fi
node "$REPO/dist/server/main.js" --config "$P/browser-testing.config.json" >> "$WORK/out/app.log" 2>&1 &
echo \$! > "$WORK/app.pid"
for _ in \$(seq 60); do [ -s "$P/.browser-testing/mcp-token" ] && curl -sf "http://127.0.0.1:$APP_PORT/" > /dev/null && break; sleep 0.5; done
SH
chmod +x "$WORK/app.sh"
"$WORK/app.sh" start
trap 'kill $(cat "$WORK/app.pid") $DEMO 2>/dev/null || true; wait 2>/dev/null || true' EXIT

# MCP client configuration for this temp project only (contains the per-installation token).
TOKEN="$(cat "$P/.browser-testing/mcp-token")"
cat > "$WORK/mcp.json" <<JSON
{ "mcpServers": { "browser-testing": { "type": "http", "url": "http://127.0.0.1:$APP_PORT/mcp", "headers": { "Authorization": "Bearer $TOKEN" } } } }
JSON
chmod 600 "$WORK/mcp.json"

# Install the skill the way the agent would: from the MCP bundle, through the reference installer.
(cd "$REPO" && node --input-type=module -e "
import { installSkill } from './dist/server/skill/install.js';
const r = await fetch('http://127.0.0.1:$APP_PORT/mcp', { method: 'POST', headers: { Authorization: 'Bearer $TOKEN', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-installer', version: '1' } } }) });
const sid = r.headers.get('mcp-session-id'); await r.text();
const h = { Authorization: 'Bearer $TOKEN', 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sid, 'mcp-protocol-version': '2025-06-18' };
await fetch('http://127.0.0.1:$APP_PORT/mcp', { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
const t = await (await fetch('http://127.0.0.1:$APP_PORT/mcp', { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_testing_skill', arguments: { mode: 'bundle' } } }) })).text();
const msg = JSON.parse(t.startsWith('{') ? t : t.split('\n').find((l) => l.startsWith('data: ')).slice(6));
console.log(JSON.stringify(installSkill(msg.result.content[0].text, '$P/.claude/skills/browser-testing')));
") | tee "$WORK/out/skill-install.json"

SCENARIO="$SCENARIO" APP_CTL="$WORK/app.sh" "$PYTHON" "$HERE/human.py" "http://127.0.0.1:$APP_PORT/" "$P" "$WORK/out" "$WORK/mcp.json" "$SC/prompt.md"
