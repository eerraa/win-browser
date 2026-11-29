**English** | [한국어](usage.ko.md)

# Usage & Operational Reference

Detailed reference for persistent profiles, human handoff, DevTools reads, sandboxed `run` scripts, explicit `elevated` automation mode, and managed single-root upgrades.

---

## Persistent Profiles & Isolated Sessions

`win-browser` never copies profiles or cookies from Chrome, Edge, or Firefox. All browser state lives under `WB_DATA_DIR`.

- **Named persistent profiles (Camoufox)**:
  - Pre-seeded slugs: `default`, `work`, `personal` (plus any custom lowercase slug you create).
  - Stored at `WB_DATA_DIR\profiles\camoufox-<slug>\` and protected by an atomic `.lock` file so two live connections never corrupt the same Firefox profile.
  - If a second connection starts without specifying a profile while `default` is locked, it automatically falls back to an isolated temporary profile (`ephemeral-busy`).
  - Idle zero-tab non-default persistent profiles automatically reclaim their Firefox process into `runtimeState: "dormant"` while retaining disk logins and the `.lock`, waking transparently on the next `open { sessionId }`.
  - `close_session` on a persistent profile detaches the session and releases the lock while keeping disk logins intact (`storagePreserved: true`).
- **Temporary isolated sessions (Camoufox & Electron)**:
  - `create_session { name? }` (omitting `profile`) creates an empty session (`ctx<n>`) with isolated cookies, `localStorage`, `IndexedDB`, Service Workers, Cache Storage, and HTTP cache.
  - `close_session` or connection teardown clears all temporary session storage and cancels pending downloads for that session.
  - Limits per connection: up to 16 temporary sessions (including closed ones) and up to 32 open tabs across all sessions.

```javascript
browse({ action: "list_profiles" });
browse({ action: "create_session", profile: "work", name: "Work Account" });
browse({ action: "create_session", name: "Clean Temp" });
browse({ action: "open", sessionId: "ctx2", url: "https://example.com/" });
browse({ action: "close_session", sessionId: "ctx2" });
```

---

## Human Handoff, Stop & Return Recovery

- **Background window policy**: Both Camoufox and Electron open windows visibly in the background without stealing OS focus and highlight the taskbar icon on first top-level open and `show`.
- **Control capsule** (identical across Camoufox `#nav-bar` and Electron toolbar):
  - **Take control** (`직접 조작`) / **Return to agent** (`에이전트에게 돌려주기`) / **Return all** (`모두 반환`) / **Stop** (`중지`) / **Elevate · Revert** (`권한 상승 · 권한 해제`) / **Disconnect** (`연결 종료`, guarded by a native Cancel-default confirmation dialog).
  - Closing a single window with the window's `×` button keeps the MCP connection alive (even after closing the last window, the next `open` starts a new window). Only **Disconnect** or `revoke` ends the connection.
- **Privacy boundary during handoff**: While the user has control of a tab, the agent cannot read, capture, or send input to that tab, and navigations, popups, dialogs, downloads, and DevTools records created during handoff are never exposed to the agent (even after return). Any field typed by the user during handoff remains marked sensitive after return.
- **Picker safety**: Native date, color, `<select>`, and `<datalist>` choosers render outside the shield. If a user picks a value during automation, automation pauses safely (`unexpected-page-input`) until **Resume agent** is clicked.
- **Failed return recovery**: If returning control times out or detects held keys/buttons (`CONTROLS_HELD`), the toolbar shows **Return failed** and **Retry return** (`list_tabs` exposes `returnFailure.stage` / `code`). Release any held key or button and click **Retry return**. The agent can never reclaim control or auto-resume a Stop.
- **Human DevTools**: While you have control, you can open DevTools via the window menu (`Alt` → `Open DevTools (while you have control)`). It automatically closes when control returns to the agent.

---

## Sandboxed `run` Script Runner

`run` executes a short Playwright-like script (e.g. `page.getByRole('button', { name: 'Save' }).click()`) in an isolated, network-less hidden sandbox (dead proxy, WebRTC disabled, no Node.js access, nonce-checked bridge).

- Every bridge operation runs through the exact same validation, single-dispatch fence, and disposition checks as an individual `browse` call.
- A `not-executed` step throws a catchable error; an `uncertain` step, human `Stop`/handoff, or deadline (default 60 s, max 100 s) immediately seals and terminates the run without replaying uncertain input.
- Native dialogs or file chooser requests opened by a step remain pending after `run` finishes so the agent can answer them via `handle_dialog` / `respond`.

---

## Agent DevTools (`console`, `network`, `inspect`, `performance`)

DevTools reads return compact JSON without screenshots or DOM snapshots, and work alongside the main action lane:

- **Camoufox**: Combines Juggler pipe events with a narrow local read-only Firefox DevTools RDP loopback connection.
- **Electron**: Uses the page's own CDP session.
- **Redaction & privacy**: Best-effort redaction replaces recognized cookies, auth headers, `Bearer` values, tokens, and password fields with `[redacted]`. Entries generated while any window of the same session is in human handoff are withheld (tracked by cumulative `withheld` count and `withheldReason`, distinct from buffer `dropped` and per-response `omitted`).
- **Buffers**: Up to 500 console entries and 1,000 network entries per page.
- **`console(expression)` vs `evaluate(world:"page")`**: `console` expression reads run best-effort side-effect-free (2 s timeout); `evaluate` with `world: "page"` explicitly runs in the page's JavaScript environment. Both are refused whenever sensitive inputs are present (`SENSITIVE_PRESENT`) or a dialog is open.

---

## Explicit `elevated` Automation Mode

Default mode is `standard`. You may explicitly opt into `elevated` mode when you want an agent to automate test/service sign-ins (passwords, OTP):

1. **Environment variable (highest precedence)**: `WB_AUTOMATION_MODE=elevated` (setting `standard` pins standard mode and blocks toolbar elevation).
2. **Policy file**: Add `"automationMode": "elevated"` to `browser-policy.json` before starting the server.
3. **1-click persistent toolbar button (recommended)**: When not pinned by env or policy, click **Elevate** in the browser toolbar. The choice is saved atomically to `WB_DATA_DIR\user-preferences.json` and survives restarts/upgrades. Clicking **Revert** immediately downgrades the entire connection one-way to `standard` and resets the saved preference.

What stays enforced in `elevated` mode:
- Clear visual indicators (`[Elevated]` in window title, amber toolbar chip and shield border, `automationMode: "elevated"` in `status`).
- Sensitive values remain masked in snapshots, diffs, `read`, `find`, DevTools, and `run` reports; `SENSITIVE_PRESENT` still blocks `evaluate` and `console(expression)` beside secrets.
- `unexpected-page-input` and manual CAPTCHA handoff remain active; MCP arguments can never escalate privileges; internal `user-preferences.json` and profile files are blocked from web uploads.

---

## Upgrading with the Managed Single-Root Layout

For zero-downtime upgrades across multiple MCP hosts without editing host configs on every release, use the single-root layout:

```text
C:\Apps\win-browser\
  current\                           ← NTFS junction → versions\v<ver>\win-browser (register current\bin\bridge.exe)
  versions\v<ver>\win-browser\       ← SHA-256 verified immutable installs (includes Electron runtime\)
  engines\camoufox\158.0.1-beta.41\  ← shared versioned Camoufox runtime (provisioned once)
```

### Upgrading from a GitHub Release ZIP (manual)
1. Extract the new release ZIP into `C:\Apps\win-browser\versions\v<ver>\`.
2. Switch the `current` junction (removes only the link, never the target folder):
   ```cmd
   rmdir "C:\Apps\win-browser\current"
   mklink /J "C:\Apps\win-browser\current" "C:\Apps\win-browser\versions\v<ver>\win-browser"
   ```
3. On first install only, run `"C:\Apps\win-browser\current\bin\bridge.exe" --setup-camoufox`.
4. Running MCP sessions finish cleanly on their started version; the next connection or `/mcp` reconnect automatically launches the new version (`status.version`).

### Upgrading from source (`npm run install:local`)
```powershell
npm run install:local -- "C:\Apps"
```
This verifies every file against `win-browser-v<ver>-files.sha256`, deduplicates identical Electron `runtime\` files across versions via NTFS hard links, atomically swaps `current`, and prunes idle old versions.

---

## Camoufox Resolution Order

1. `WB_CAMOUFOX_PATH` (explicit absolute path override; accepts any version and reports `pinMatch`)
2. `<home>\engines\camoufox\158.0.1-beta.41` (managed single-root install — strict `version.json` version + SHA-256 check)
3. `<packageRoot>\camoufox` or `<packageRoot>\runtime\camoufox` (bundled inside package)
4. `%LOCALAPPDATA%\independent-windows-browser\engines\camoufox\158.0.1-beta.41` (per-user standalone store — strict version + SHA-256 check)
5. Legacy `<installRoot>\win-browser-runtime\camoufox` (one-release migration fallback; pin-matched only)
6. Local upstream cache `%LOCALAPPDATA%\camoufox\camoufox\Cache\browsers\official\*` (pin-matched only)
