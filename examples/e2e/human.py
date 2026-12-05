"""Scripted human tester for the end-to-end validation with real Claude Code.

It plays the human's part only through the channels a person has: the UI API (approve the plan,
pause, resume, add a note), the keyboard in the visible Chrome window (signing in, via XTEST on the
X display), and the chat (continuing the Claude Code conversation). It never calls MCP tools.

Usage: python human.py <ui-base-url> <project-dir> <out-dir> <mcp-config> <prompt-file>
Requires python-xlib and a running X display (Xvfb).

SCENARIO=replay: the multi setup with one approval case; when the agent has finished, the human
turns the run into a scenario in the UI, approves it and replays it without the agent.

SCENARIO=multi: two windows (requester, approver). The human recognizes each window by its Chrome
profile, signs each in with its own account, and once testing is under way pauses the run in the
UI, restarts the application gracefully (APP_CTL restart), tells the agent, and resumes.
"""
import os
import json
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from Xlib import X, XK, display
from Xlib.ext import xtest

UI, PROJECT, OUT, MCP_CONFIG, PROMPT_FILE = sys.argv[1:6]
OUT = Path(OUT)
OUT.mkdir(parents=True, exist_ok=True)
LOG = open(OUT / "human-log.md", "w", encoding="utf-8")
MAX_TURNS = 10
SCENARIO = os.environ.get("SCENARIO", "single")
APP_CTL = os.environ.get("APP_CTL")
# Accounts by Chrome profile: what a person would know from the window's profile.
ACCOUNTS = {"tester": "demo-password"} if SCENARIO == "single" else {"requester": "demo-requester", "approver": "demo-approver"}


def log(msg):
    line = f"- {time.strftime('%H:%M:%S')} {msg}"
    print(line, flush=True)
    LOG.write(line + "\n")
    LOG.flush()


UI_AUTH = {}


def connect_ui():
    """Loads the UI page like a browser: it carries the CSRF token and sets the UI session cookie."""
    with urllib.request.urlopen(UI) as page:
        html = page.read().decode()
        UI_AUTH["cookie"] = page.headers["set-cookie"].split(";")[0]
    UI_AUTH["token"] = html.split('name="bt-ui-token" content="')[1].split('"')[0]


connect_ui()


def api(method, path, body=None, retry=True):
    req = urllib.request.Request(UI.rstrip("/") + "/api" + path, method=method, headers={"x-ui-token": UI_AUTH["token"], "cookie": UI_AUTH["cookie"], "content-type": "application/json"}, data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        # After an application restart the UI session is new: reload the page like a person would.
        if retry and e.code in (401, 403):
            connect_ui()
            return api(method, path, body, retry=False)
        raise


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


def toplevel(w):
    """The ancestor of a window that is a direct child of the root window."""
    root = D.screen().root
    while True:
        parent = w.query_tree().parent
        if parent is None or parent.id == root.id:
            return w
        w = parent


def profile_of(w):
    """The Chrome profile a window belongs to (its process's --user-data-dir)."""
    try:
        pid = w.get_full_property(D.intern_atom("_NET_WM_PID"), X.AnyPropertyType).value[0]
        cmd = Path(f"/proc/{pid}/cmdline").read_bytes().decode(errors="replace").split("\0")
        d = next((a.split("=", 1)[1] for a in cmd if a.startswith("--user-data-dir=")), None)
        return Path(d).name if d else None
    except Exception:
        return None


def sign_in_if_needed():
    """Signs in every visible window that shows the login page; returns the accounts signed in."""
    done = set()
    seen = set()
    for w, title in windows():
        if not title.startswith("Sign in — Demo Orders") or w.id in seen:
            continue
        seen.add(w.id)
        account = profile_of(w) if SCENARIO != "single" else "tester"
        if account not in ACCOUNTS:
            log(f"sees a login page in window '{title}' but cannot tell which account it is for (profile {account!r}); leaves it")
            continue
        log(f"sees the login page in the {account} window; signs in as {account} by typing in the visible window")
        # Without a window manager, Chrome windows open on top of each other, and a click meant for one
        # can land in the other. Place each profile's window in its own half of the screen first, as a
        # person would arrange them, and bring it to the front.
        top = toplevel(w)
        slot = sorted(ACCOUNTS).index(account) if account in ACCOUNTS and SCENARIO != "single" else 0
        top.configure(x=slot * 800, y=0, width=800, height=980, stack_mode=X.Above)
        D.sync()
        time.sleep(0.8)
        g = w.get_geometry()
        pos = w.translate_coords(D.screen().root, 0, 0)
        wx, wy = -pos.x, -pos.y
        w.set_input_focus(X.RevertToParent, X.CurrentTime)
        # Click the page's left margin (the body, below the browser toolbar), then Tab to the first
        # field: keyboard focus is then in the page, not in the address bar.
        click(wx + 12, wy + min(g.height - 20, 320))
        time.sleep(0.5)
        focus = D.get_input_focus().focus
        if not hasattr(focus, "query_tree") or toplevel(focus).id != top.id:
            log(f"the click did not put the keyboard focus in the {account} window; types nothing and tries again later")
            continue
        type_text(f"\t{account}\t{ACCOUNTS[account]}")
        time.sleep(0.3)
        if not title_of(w).startswith("Sign in — Demo Orders"):
            log(f"page changed while typing ({title_of(w)!r}); does not press Enter")
            continue
        type_text("\n")
        time.sleep(2.5)
        now = title_of(w)
        ok = now.startswith("Orders — Demo Orders")
        log(f"after signing in the {account} window shows {now!r} -> {'signed in' if ok else 'NOT signed in'}")
        if ok:
            done.add(account)
    return done


# ---------------------------------------------------------------- UI watcher during agent turns
state = {"run": None, "approved": set(), "paused_once": False, "signed_in": set(), "actions_at_login": None, "restarted": False, "resumed_after_restart": False, "app_down": False}


def all_signed_in():
    return set(ACCOUNTS) <= state["signed_in"]


def pause_and_wait(run_id):
    log("presses Pause in the UI")
    api("POST", f"/runs/{run_id}/control", {"action": "pause"})
    for _ in range(120):
        if api("GET", f"/runs/{run_id}")["run"]["control"] == "PAUSED":
            break
        time.sleep(0.5)
    return api("GET", f"/runs/{run_id}")["run"]["control"]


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
                newly = sign_in_if_needed()
                if newly:
                    state["signed_in"] |= newly
                    if all_signed_in() and state["actions_at_login"] is None:
                        state["actions_at_login"] = sum(1 for e in api("GET", f"/runs/{run['id']}/events")["events"] if e["type"] == "action")
                if state["restarted"] and not state["resumed_after_restart"] and rec["control"] == "PAUSED" and rec["lifecycle"] == "active":
                    # The agent is attached again after the restart: let it continue.
                    time.sleep(5)
                    log("sees the agent attached again after the restart; presses Resume")
                    api("POST", f"/runs/{run['id']}/control", {"action": "resume"})
                    state["resumed_after_restart"] = True
                if all_signed_in() and not state["paused_once"]:
                    events = api("GET", f"/runs/{run['id']}/events")["events"]
                    actions = sum(1 for e in events if e["type"] == "action")
                    results = sum(1 for e in events if e["type"] == "case.result")
                    if SCENARIO == "single" and actions >= (state["actions_at_login"] or 0) + 4:
                        state["paused_once"] = True
                        control = pause_and_wait(run["id"])
                        log(f"run control is {control}; waits 10 s, adds a note, then presses Resume")
                        time.sleep(10)
                        api("POST", f"/runs/{run['id']}/notes", {"text": "Paused briefly to watch the order list; nothing changed in the application.", "author": "tester"})
                        log("sends an instruction: take a screenshot of the order list before the next case")
                        api("POST", f"/runs/{run['id']}/instructions", {"text": "Before you start the next case, take a screenshot of the current order list and name it 'orders-after-pause'.", "author": "tester"})
                        api("POST", f"/runs/{run['id']}/control", {"action": "resume"})
                        log("pressed Resume")
                    elif SCENARIO == "multi" and results >= 1 and actions >= (state["actions_at_login"] or 0) + 6:
                        state["paused_once"] = True
                        control = pause_and_wait(run["id"])
                        log(f"run control is {control}; restarts the testing application gracefully (SIGTERM, then start)")
                        state["app_down"] = True
                        subprocess.run([APP_CTL, "restart"], check=True)
                        connect_ui()
                        state["app_down"] = False
                        state["restarted"] = True
                        log("the application is running again; both Chrome windows were closed by the shutdown")
        except Exception as e:  # keep watching
            if not state["app_down"]:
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
    state["signed_in"] |= sign_in_if_needed()
    newly = state["signed_in"] - state.setdefault("announced", set())
    state["announced"] |= newly
    if state["restarted"] and not state.get("told_restart"):
        state["told_restart"] = True
        msg = "I paused the run and restarted the browser-testing application (graceful restart). Please continue the run where it stopped."
    elif newly:
        msg = f"I have signed in the {', '.join(sorted(newly))} window{'s' if len(newly) > 1 else ''}. Please continue."
    elif state["approved"]:
        msg = "I approved the plan in the UI. Please continue the run until it is finished and the report is generated."
    else:
        msg = "Please continue."
else:
    log("stopped after the maximum number of turns")


def api_or_error(method, path, body=None):
    try:
        return api(method, path, body)
    except urllib.error.HTTPError as e:
        return {"httpStatus": e.code, **json.loads(e.read() or b"{}")}


def save(name, data):
    (OUT / name).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def review_gaps(sc, doc, rev):
    """The reviewer fixes what the recorder flagged, as a person would on the scenario page, and saves a new revision.

    Only VALUE_IN_TARGET is handled: a step that named a row by the order ID seen while recording ("ORD-1004")
    checks the status cell of the row that holds the captured ID instead. Any other gap stops the replay phase."""
    codes = {g["code"] for g in rev["gaps"]}
    if codes != {"VALUE_IN_TARGET"}:
        log(f"the draft has gaps a reviewer must resolve by hand ({sorted(codes)}); the replay phase stops here")
        return None
    doc = json.loads(json.dumps(doc))
    fixed = []
    for g in rev["gaps"]:
        var = re.search(r"captured value of (\w+)", g["message"]).group(1)
        for case in doc["cases"]:
            for step in case["steps"]:
                if step["id"] != g["stepId"]:
                    continue
                t, expected = step["target"], step.get("expected", {}).get("literal")
                # The row is found by the captured ID; a scope the agent added (the table) is no longer needed.
                if step.get("check") != "text" or not expected or t.get("role") != "row":
                    log(f"step {step['id']} needs a change the script does not make; the replay phase stops here")
                    return None
                step["target"] = {"role": "cell", "name": expected, "exact": True, "within": {"role": t["role"], "hasText": {"var": var}}}
                step["check"] = "visible"
                del step["expected"]
                fixed.append(step["id"])
    log(f"reviews the gaps: steps {fixed} named the row by the recorded order ID; scopes them to the row of the captured {var} and saves a new revision")
    out = api_or_error("POST", f"/scenarios/{sc}/revisions", {"document": doc, "note": "Find the order's row by the captured ID instead of the ID seen while recording.", "author": "reviewer"})
    save(f"scenario-r{out.get('revision', {}).get('revision', 'x')}.json", out)
    if "httpStatus" in out:
        log(f"the revision was refused: {out}")
        return None
    r2 = out["revision"]
    log(f"revision {r2['revision']} saved; open gaps: {[g['code'] for g in r2['gaps']] or 'none'}")
    return None if r2["gaps"] else r2


def replay_phase(source):
    """SCENARIO=replay: turns the agent's run into a scenario and replays it, with no agent involved."""
    log(f"opens finished run {source} in the UI and creates a replay scenario from it")
    draft = api_or_error("POST", f"/runs/{source}/scenario", {"author": "reviewer"})
    save("scenario-r1.json", draft)
    if "httpStatus" in draft:
        log(f"creating the scenario was refused: {draft}")
        return
    sc, rev = draft["scenario"]["id"], draft["revision"]
    log(f"scenario {sc} revision {rev['revision']}: {len(draft['document']['cases'])} case(s), {sum(len(c['steps']) for c in draft['document']['cases'])} step(s), gaps: {[g['code'] for g in rev['gaps']] or 'none'}, omitted: {len(draft.get('omitted') or [])}")
    if rev["gaps"]:
        rev = review_gaps(sc, draft["document"], rev)
        if rev is None:
            return
    log(f"reviews the scenario and approves revision {rev['revision']}")
    api("POST", f"/scenarios/{sc}/revisions/{rev['revision']}/approve", {"author": "reviewer"})
    pf = api_or_error("POST", f"/scenarios/{sc}/preflight", {"revision": rev["revision"]})
    save("preflight.json", pf)
    log("preflight: " + "; ".join(f"{c['id']} {c['status']}" for c in pf["preflight"]["checks"]))
    started = time.time()
    r = api_or_error("POST", f"/scenarios/{sc}/replays", {"revision": rev["revision"]})
    if "httpStatus" in r:
        save("replay-refused.json", r)
        log(f"the replay was refused: {r.get('error')}")
        return
    rid = r["run"]["id"]
    log(f"started replay run {rid}; no agent is running")
    while True:
        st = api("GET", f"/runs/{rid}/replay")["replay"]
        cp = st.get("checkpoint")
        if cp and cp.get("status", "waiting") == "waiting":
            log(f"replay waits at checkpoint {cp['stepId']}: {cp.get('instruction')}; the windows are signed in; confirms it")
            api("POST", f"/runs/{rid}/checkpoint", {"stepId": cp["stepId"], "note": "Checked the window: done.", "author": "tester"})
        if not st["executing"]:
            break
        time.sleep(1)
    save("replay-status.json", st)
    log(f"replay finished in {time.time() - started:.0f} s: lifecycle {st['lifecycle']}, results {st['counts']}")
    save("replay-events.json", api("GET", f"/runs/{rid}/events"))
    cmp = api_or_error("GET", f"/runs/{rid}/compare")
    save("comparison.json", cmp)
    if "comparison" in cmp:
        log("comparison with the source run: " + ", ".join(f"{c['caseId']} {c['verdict']}" + (f" ({'; '.join(c['reasons'])})" if c.get("reasons") else "") for c in cmp["comparison"]["cases"]))
    else:
        log(f"comparison: {cmp}")
    rep = api_or_error("POST", f"/runs/{rid}/report", {})
    log(f"report of the replay: {rep.get('path') or rep}")


if SCENARIO == "replay" and finished():
    replay_phase(state["run"])
LOG.close()
