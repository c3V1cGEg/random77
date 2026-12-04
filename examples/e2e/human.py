"""Scripted human tester for the end-to-end validation with real Claude Code.

It plays the human's part only through the channels a person has: the UI API (approve the plan,
pause, resume, add a note), the keyboard in the visible Chrome window (signing in, via XTEST on the
X display), and the chat (continuing the Claude Code conversation). It never calls MCP tools.

Usage: python human.py <ui-base-url> <project-dir> <out-dir> <mcp-config> <prompt-file>
Requires python-xlib and a running X display (Xvfb).
"""
import json
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

from Xlib import X, XK, display
from Xlib.ext import xtest

UI, PROJECT, OUT, MCP_CONFIG, PROMPT_FILE = sys.argv[1:6]
OUT = Path(OUT)
OUT.mkdir(parents=True, exist_ok=True)
LOG = open(OUT / "human-log.md", "w", encoding="utf-8")
MAX_TURNS = 8


def log(msg):
    line = f"- {time.strftime('%H:%M:%S')} {msg}"
    print(line, flush=True)
    LOG.write(line + "\n")
    LOG.flush()


# Load the UI page like a browser: it carries the CSRF token and sets the UI session cookie.
with urllib.request.urlopen(UI) as page:
    html = page.read().decode()
    COOKIE = page.headers["set-cookie"].split(";")[0]
TOKEN = html.split('name="bt-ui-token" content="')[1].split('"')[0]


def api(method, path, body=None):
    req = urllib.request.Request(UI.rstrip("/") + "/api" + path, method=method, headers={"x-ui-token": TOKEN, "cookie": COOKIE, "content-type": "application/json"}, data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read() or b"{}")


# ---------------------------------------------------------------- keyboard in the visible window
D = display.Display()


def windows():
    out = []

    def walk(w):
        try:
            name = w.get_full_property(D.intern_atom("_NET_WM_NAME"), D.intern_atom("UTF8_STRING"))
            title = name.value.decode() if name else (w.get_wm_name() or "")
            if isinstance(title, bytes):
                title = title.decode(errors="replace")
            if title:
                out.append((w, title))
            for c in w.query_tree().children:
                walk(c)
        except Exception:
            pass

    walk(D.screen().root)
    return out


def type_text(text):
    for ch in text:
        name = {"-": "minus", " ": "space", "\t": "Tab", "\n": "Return", "@": "at", ".": "period"}.get(ch, ch)
        sym = XK.string_to_keysym(name)
        code = D.keysym_to_keycode(sym)
        shift = ch.isupper() or ch == "@"
        if shift:
            xtest.fake_input(D, X.KeyPress, D.keysym_to_keycode(XK.XK_Shift_L))
        xtest.fake_input(D, X.KeyPress, code)
        xtest.fake_input(D, X.KeyRelease, code)
        if shift:
            xtest.fake_input(D, X.KeyRelease, D.keysym_to_keycode(XK.XK_Shift_L))
        D.sync()
        time.sleep(0.04)


def title_of(w):
    return next((t for win, t in windows() if win.id == w.id), "")


def click(x, y):
    xtest.fake_input(D, X.MotionNotify, x=x, y=y)
    xtest.fake_input(D, X.ButtonPress, 1)
    xtest.fake_input(D, X.ButtonRelease, 1)
    D.sync()


def sign_in_if_needed():
    for w, title in windows():
        if not title.startswith("Sign in — Demo Orders"):
            continue
        log(f"sees the login page in window '{title}'; signs in by typing in the visible window")
        g = w.get_geometry()
        pos = w.translate_coords(D.screen().root, 0, 0)
        wx, wy = -pos.x, -pos.y
        w.set_input_focus(X.RevertToParent, X.CurrentTime)
        # Click the page's left margin (the body, below the browser toolbar), then Tab to the first
        # field: keyboard focus is then in the page, not in the address bar.
        click(wx + 12, wy + min(g.height - 20, 320))
        time.sleep(0.5)
        type_text("\ttester\tdemo-password")
        time.sleep(0.3)
        if not title_of(w).startswith("Sign in — Demo Orders"):
            log(f"page changed while typing ({title_of(w)!r}); does not press Enter")
            return False
        type_text("\n")
        time.sleep(2.5)
        now = title_of(w)
        ok = now.startswith("Orders — Demo Orders")
        log(f"after signing in the window shows {now!r} -> {'signed in' if ok else 'NOT signed in'}")
        return ok
    return False


# ---------------------------------------------------------------- UI watcher during agent turns
state = {"run": None, "approved": set(), "paused_once": False, "noted": False, "signed_in": False, "actions_at_login": None}


def watch(stop):
    while not stop.is_set():
        try:
            runs = api("GET", "/runs")["runs"]
            if runs:
                run = runs[0]
                state["run"] = run["id"]
                detail = api("GET", f"/runs/{run['id']}")
                rec = detail["run"]
                plan = rec["plan"]
                if plan["state"] == "awaiting_approval" and plan["revision"] not in state["approved"]:
                    time.sleep(3)
                    log(f"reviews plan revision {plan['revision']} in the UI and approves it")
                    api("POST", f"/runs/{run['id']}/plan", {"decision": "approve", "revision": plan["revision"], "comment": "Approved by the tester."})
                    state["approved"].add(plan["revision"])
                if not state["signed_in"] and sign_in_if_needed():
                    state["signed_in"] = True
                    state["actions_at_login"] = sum(1 for e in api("GET", f"/runs/{run['id']}/events")["events"] if e["type"] == "action")
                if state["signed_in"] and not state["paused_once"]:
                    events = api("GET", f"/runs/{run['id']}/events")["events"]
                    actions = sum(1 for e in events if e["type"] == "action")
                    if actions >= (state["actions_at_login"] or 0) + 4:
                        state["paused_once"] = True
                        log("presses Pause in the UI")
                        api("POST", f"/runs/{run['id']}/control", {"action": "pause"})
                        for _ in range(120):
                            if api("GET", f"/runs/{run['id']}")["run"]["control"] == "PAUSED":
                                break
                            time.sleep(0.5)
                        control = api("GET", f"/runs/{run['id']}")["run"]["control"]
                        log(f"run control is {control}; waits 10 s, adds a note, then presses Resume")
                        time.sleep(10)
                        api("POST", f"/runs/{run['id']}/notes", {"text": "Paused briefly to watch the order list; nothing changed in the application.", "author": "tester"})
                        api("POST", f"/runs/{run['id']}/control", {"action": "resume"})
                        log("pressed Resume")
        except Exception as e:  # keep watching; log once per error type
            log(f"watcher error: {e!r}")
        stop.wait(1.5)


def finished():
    if not state["run"]:
        return False
    events = api("GET", f"/runs/{state['run']}/events")["events"]
    return any(e["type"] == "report.generated" for e in events) and api("GET", f"/runs/{state['run']}")["run"]["lifecycle"] in ("completed", "stopped")


def turn(n, message, cont):
    log(f"turn {n}: says to the agent: {message!r}")
    cmd = ["claude", "-p", message, "--output-format", "json", "--mcp-config", MCP_CONFIG, "--strict-mcp-config",
           "--allowedTools", "mcp__browser-testing,Skill,Read,Glob,Grep", "--max-turns", "150"]
    if cont:
        cmd.insert(1, "-c")
    stop = threading.Event()
    t = threading.Thread(target=watch, args=(stop,), daemon=True)
    t.start()
    started = time.time()
    p = subprocess.run(cmd, cwd=PROJECT, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=1800)
    stop.set()
    t.join()
    try:
        res = json.loads(p.stdout)
    except json.JSONDecodeError:
        res = {"result": p.stdout[-4000:] + p.stderr[-2000:], "num_turns": None}
    (OUT / f"agent-turn-{n}.md").write_text(f"# Agent turn {n}\n\nPrompt: {message}\n\nDuration: {time.time() - started:.0f} s, agent steps: {res.get('num_turns')}, cost (USD): {res.get('total_cost_usd')}\n\n## Final message\n\n{res.get('result', '')}\n", encoding="utf-8")
    log(f"turn {n} ended after {time.time() - started:.0f} s ({res.get('num_turns')} steps)")
    return res.get("result", "")


prompt = Path(PROMPT_FILE).read_text(encoding="utf-8").strip()
msg, cont = prompt, False
for n in range(1, MAX_TURNS + 1):
    turn(n, msg, cont)
    cont = True
    if finished():
        log("the run is finished and the report is generated")
        break
    if not state["signed_in"] and sign_in_if_needed():
        state["signed_in"] = True
        msg = "I have signed in as tester in the 'tester' Chrome window. Please continue."
    elif state["approved"]:
        msg = "I approved the plan in the UI. Please continue the run until it is finished and the report is generated."
    else:
        msg = "Please continue."
else:
    log("stopped after the maximum number of turns")
LOG.close()
