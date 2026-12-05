# Window focus

Bringing a session's window to the front is a convenience for the human watching a test run. Browser tools never need it: every tool call names its session, and Playwright drives windows that are in the background, minimized or covered. A window that could not be raised is never a test failure.

The design is in `docs/decisions.md` under "Window focus".

## What `browser_focus` does

1. Marks the session as active, as `browser_switch` does.
2. Makes the session's primary page the selected tab of its Chrome window (`page.bringToFront()`). This works on every platform.
3. Asks the platform adapter to raise the session's OS window. The result is in the `window` field:

| `window` | Meaning |
|---|---|
| `focused` | The window is in front, and the OS confirmed it. |
| `requested` | The OS was asked, but did not confirm. See the limitations below. |
| `ambiguous` | More than one window could be the session's; none was touched. |
| `not_found` | No window was found for the session (for example, the window was closed). |
| `unsupported` | No adapter for this platform, the adapter is turned off, the native binding (Koffi) is missing, or a permission is missing. `note` says which. |
| `failed` | The adapter raised an error or took longer than 3 s. |

`browser.autoFocusOnSwitch: true` makes `browser_switch` request focus too, without waiting for the result. `browser.nativeWindowFocus: false` turns step 3 off.

## Platform limitations

### Windows

- **Focus-stealing prevention.** Windows lets a process take the foreground only in some situations, for example when it received the last input event. The server runs in a console or IDE, so `SetForegroundWindow` is often refused while the user works in another application. The window's taskbar button flashes instead, and the result is `requested`. The adapter does not work around this rule (no synthetic key presses, no `AttachThreadInput`).
- **Reading Chrome's command line** uses `NtQueryInformationProcess` (Windows 8.1 and later). Security software that blocks process queries leads to `not_found`.
- **Koffi** must be installed (it is an optional dependency) and allowed by corporate policy.

### macOS

- **Accessibility permission** is required for the program that runs the server (Terminal, iTerm, VS Code). Without it the result is `unsupported`, with the place to grant it: System Settings > Privacy & Security > Accessibility. macOS asks for this permission per application. After it is granted, the program usually has to be restarted.
- **Spaces and full screen:** a window in another Space or in full screen may be raised in that Space without switching to it. The result is then `requested`.
- **Koffi** must be installed and allowed, as on Windows.

### Linux

- There is no native adapter. `browser_focus` selects the page inside Chrome and reports `window: "unsupported"`. The window manager decides about the OS window.

### All platforms

- Chrome DevTools window IDs are not OS window handles, and are not used.
- A session's window is identified by its Chrome profile directory, never by the process ID alone. When a session's process shows several windows (a popup opened as a window), the primary page's title decides. If it does not, nothing is activated.
- Raising a window does not move the mouse or the keyboard focus inside the page. That stays under Playwright's control.

## Verification on real machines

The adapters' logic is covered by unit tests with in-memory Win32 and macOS implementations (`tests/unit/focusWindows.test.ts`, `tests/unit/focusMac.test.ts`). The native bindings have to be checked on ordinary Windows and macOS computers:

```bash
npm ci && npm run build
node examples/focus-check/focus-check.mjs
```

The script opens two visible Chrome sessions with temporary profiles, ALPHA (blue) and BETA (orange). It then runs these steps and asks after each whether the right window came to the front:

1. focus ALPHA;
2. focus BETA;
3. focus ALPHA while another application is in front;
4. focus a minimized window;
5. focus with the same page title in both sessions;
6. focus a session that also has a popup window.

The answers and the adapter's results are written to `focus-check-<platform>-<time>.json`. Add them to the table below.

| Platform | Date | Result |
|---|---|---|
| Linux (Xvfb, WSL2) | 2026-12-05 | All steps: page `front`, window `unsupported` (no adapter), as expected. |
| Windows 10/11 | — | Not yet run: no Windows machine was available in the development environment. |
| macOS | — | Not yet run: no Mac was available in the development environment. |
