# Requirements

Owns: requirements C1–C11, their acceptance criteria, and per criterion the suites
that cover it and its real-device status.
Not here: the behavior rules (`contracts.md`), how to run suites and real-device
checks (`testing.md`), rationale (`decisions.md`).
Update when: a requirement or criterion is added, changed or removed; a covering
suite changes; a real-device check runs on a package built from the current tree; a
change touches the path of a `verified` criterion (it goes back to `not verified`).

Binding together with `contracts.md`: a change that breaks an item is a defect even
when tests pass.

## Requirements

| ID | Requirement |
| --- | --- |
| C1 | Folder install: the packaged `win-browser` folder runs with its bundled runtime, app, native helpers and licenses as a plain MCP stdio server across standard MCP hosts (Claude Code, Codex, Pi, Antigravity, etc.) at one stable install path (`build-release.md` Local install). Users never install dev tools, build, or patch host apps. |
| C2 | Natural selection: `browse` with engine-tuned server instructions (optionally dual pinned registrations `win-browser` for general Camoufox browsing and `win-browser-hid` for Electron WebHID/WebUSB). Agents choose the right registration for interactive web or hardware work without being told. An explicit per-registration opt-in adds `analyze` for local reports and preserves the `browse` contract. |
| C3 | Real browser work: navigation, DOM and screenshot observation, exact targeting, click, typing, forms, tabs, frames, HTML uploads, downloads, dialogs and result checks, with ref freshness and validation, cancellation and uncertainty semantics. |
| C4 | Independence: works with built-in Browser Use off; own windows and profiles; in default `standard` mode the person handles login, passwords, CAPTCHA and 2FA in the same window (`SENSITIVE_INPUT_REFUSED` blocks non-empty sensitive input), while an explicit out-of-band host/policy opt-in (`elevated`) may automate sensitive fields with masking, `SENSITIVE_PRESENT`, manual CAPTCHA handoff and one-way connection downgrade intact; no copying of profiles, cookies or accounts; no built-in handoff. |
| C5 | Protected requests follow the trusted package policy (`contracts.md` Native requests and permissions). The agent never operates an approval UI; MCP arguments never create policy or approval. |
| C6 | Denial and cancellation are never bypassed or re-asked. One requester's navigation or cancel never aborts another valid requester. Revocation removes real Chromium grants (process termination), never just caches. Unverifiable requester or scope: refuse with a reason. OS approval, user activation and browser security stay on. |
| C7 | Change is not stop: navigation, reload, frame swap, hide, human intervention and disconnect recover through fresh observation; Stop, denial and revocation are never auto-cleared. Stale refs, points and snapshot IDs are never reused; executed or uncertain input is never resent. |
| C8 | Isolation: each MCP stdio connection owns its companion, tabs and browser sessions; browser sessions isolate login/storage and share it only among their own tabs; input is serialized per tab; revoked or ended connections abort admitted work and reject late calls. |
| C9 | Reuse boundary: only the Mixdog browser code forked at 1.3.4 (`third_party/mixdog/provenance.json`), not tracked afterwards; no Mixdog core, ASAR or private bridge; no agent runner or agent settings; provenance and licenses preserved. |
| C10 | Honest verification: unit, live Electron, live Camoufox, packaged MCP and real-device evidence are reported separately. |
| C11 | Analysis export: an opted-in registration can publish a bounded, masked snapshot of eligible DevTools records from one owned tab as a local bundle. Presentation and profile privacy apply through publication, capability gaps are explicit, and another connection cannot select the artifact through MCP. See `contracts.md` Analysis exports and `testing.md` Analysis exports. |

## Acceptance criteria

Suites: unit `<name>` = `tests/{shared,companion,scripts,browser}/<name>.test.mjs`,
native `<name>` = `tests/native/<name>.test.mjs`, live `<name>` =
`tests/live/<name>.test.mjs`, package `<name>` = `tests/package/<name>.test.mjs`
(`testing.md` Suites).

Real device: the package registered at the stable MCP install path on the user's PC (`testing.md` Real-device checks). `verified` = checked on a package built from the current tree;
`not verified`; `—` = nothing beyond the suites to check.

| AC | Req | Criterion | Suites | Real device |
| --- | --- | --- | --- | --- |
| AC1 | C1 | The package folder holds the runtime, `app/` bundles, `bin/` helpers, policy and licenses (without legacy Mixdog plugin files), and serves MCP through `bin/bridge.exe --mcp` with nothing else installed | package `layout`, `mcp` | — |
| AC2 | C1, C2, C8 | Registered as a plain MCP stdio server (e.g. Claude Code, Codex, Pi, Antigravity), the tool appears with engine-tuned server instructions and an agent picks the right registration for interactive web or WebHID/WebUSB work unprompted | package `mcp` | not verified |
| AC3 | C3 | Navigation, text and screenshot observation, exact targeting, click, typing, forms, tabs, frames, uploads, downloads and dialogs (including native `prompt` on Camoufox), with result checks, on local pages | unit `contract`, `host`, `frames`, `camoufox`, `perception`, `dialogs`, `requests`; live `browser-host`, `camoufox`, `perception`, `observation`, `review-regressions`, `workers`; package `mcp` | — |
| AC4 | C3 | Text results and agent DevTools reads (HTTP/redirects/WebSocket/worker/inspect/performance) stay compact on large real sites (e.g. naver main and login) through the registered tool | unit `perception`, `devtools`, `camoufox`; live `perception`, `devtools`, `camoufox` (local pages) | not verified |
| AC5 | C2, C3 | An agent chooses and completes `run` scripts through the registered package on real sites | unit `runner`; live `runner`, `camoufox`; package `mcp` (local pages) | not verified |
| AC6 | C4 | A person takes over the same window with a real mouse and keyboard on the Control Bar / toolbar, shield and page, and hands control back; failed returns report their stage/code and recover only through a human retry; lost native releases reconcile only against guarded physical idle proof, preserving Stop and isolated logins | unit `host`, `camoufox`; native `consent`; live `browser-host`, `sessions`, `camoufox` (synthetic input, real idle query) | not verified |
| AC7 | C4 | Agent windows never take focus: a handoff only flashes the window, and focus emulation keeps pages behaving as focused, as seen by a person on a real desktop | unit `host`; live `security` (focus emulation in an out-of-process iframe) | not verified |
| AC8 | C3, C4 | Korean IME input and real secrets entered by a person reach the page and stay out of results, signals and DevTools; `standard` mode refuses non-empty sensitive `fill`/`type` while explicit out-of-band `elevated` opt-in (`WB_AUTOMATION_MODE`, `browser-policy.json`, or unpinned `#nav-bar` persisted `user-preferences.json`) admits sensitive fields with masking, `SENSITIVE_PRESENT`, shield protection and one-way connection downgrade intact | unit `paths`, `preferences`, `policy`, `host`, `camoufox`; live `security`, `camoufox` (synthetic input); package `mcp` | not verified |
| AC9 | C4 | Human DevTools opened from the real menu bar (Alt) during handoff work for a person and close on return | unit `host`; live `devtools` (menu callback) | not verified |
| AC10 | C5 | Protected requests follow the shipped `browser-policy.json`; the agent resolves delegated requests through the tool, never through an approval UI or MCP arguments | unit `permission-broker`, `policy`, `host`; live `autonomous`; package `layout` (shipped policy) | — |
| AC11 | C5, C6 | Under a `manual` policy, a protected request raises the Windows consent prompt, and a denial is final | unit `host`; native `consent` (availability only) | not verified |
| AC12 | C5 | Real HID devices can be selected and used under the shipped policy (requires `WB_ENGINE=electron` fallback) | unit `host`; live `browser-host` (device permission checks); package `mcp` (electron fallback) | not verified |
| AC13 | C6 | Denial and cancellation are never bypassed or re-asked; one requester's cancel never aborts another; revocation terminates the companion | unit `host`, `permission-broker`, `requests`, `termination`; live `autonomous`, `security`; package `mcp` (teardown) | — |
| AC14 | C7 | Navigation, reload, frame swap, hide and human intervention recover through fresh observation; Stop and denial are never auto-cleared; stale refs and points are refused; executed or uncertain input is never resent | unit `host`, `perception`, `runner`; live `browser-host`, `security`, `runner` | — |
| AC15 | C7 | Native picker and dropdown windows (`showPicker`, date and color pickers, `select` dropdowns) used by a person during automation fail closed with `unexpected-page-input` | unit `frames`, `host`; live `security` (picker value changes, synthetic trusted input), `runner` (synthetic trusted input) | not verified |
| AC16 | C8 | Connections isolate companions, tabs and sessions, input is serialized per tab, companion IPC admits only the PSK-authenticated gateway role, and revocation aborts admitted work | unit `queue`, `host`, `termination`; package `mcp` | — |
| AC17 | C9 | Only the forked Mixdog browser code is used, and its fork record and Mixdog's notices ship unmodified | package `layout` | — |
| AC18 | C3, C7 | Closing every tab keeps the connection: the same channel opens new pages; only MCP EOF and revocation end the companion | package `mcp` (last tab, teardown) | not verified |
| AC19 | C5 | Real USB devices can be selected and used under the shipped policy (requires `WB_ENGINE=electron` fallback) | unit `host`; live `browser-host` (device permission checks); package `mcp` (electron fallback) | not verified |
| AC20 | C7 | A choice a person makes in a `datalist` suggestion window during automation fails closed with `unexpected-page-input` | unit `frames`, `host`; live `security` (inserted text) | not verified |
| AC21 | C1, C2, C8 | Registered in Claude Code as a plain MCP server under connection authority, the tool appears as `mcp__win-browser__browse` with the server instructions, its calls are admitted without hooks, a `_lease` argument is refused, separate sessions get separate companions, and an agent picks the tool for interactive web work unprompted | unit `paths`, `contract`; package `mcp` (connection authority) | not verified |
| AC22 | C3, C4, C6, C7, C8 | Named temporary browser sessions and named persistent Camoufox profiles (`list_profiles`, `create_session {profile}`) isolate cookies, localStorage, IndexedDB, service workers, Cache Storage, HTTP/auth cache; same-session tabs share login; scoped logout/close preserves the default and keeps named persistent disk logins; tab/DOM/iframe/evaluate/DevTools attribution and handoff privacy work in both accounts; Stop/denial cannot be reset by creating or closing a session | unit `contract`, `host`, `camoufox`; live `sessions`, `browser-host`, `devtools`, `camoufox`; package `mcp` | not verified |
| AC23 | C1 | A host terminating the launcher at any moment, including while it creates its child, leaves no process of that connection; hosts registered at the stable install path start the newest installed version on their next connection, a running connection keeps its own version folder, and `status` reports the running `version` | unit `install-local`; package `mcp` (launcher termination, junction, connection authority) | not verified |
| AC24 | C1, C2, C8, C11 | Default registrations expose only the existing `browse` descriptor. Opted-in registrations add `analyze`, preserve both engines' `browse` descriptors and routing, meet both instruction budgets, reject invalid configuration and `_lease`, and answer `help` and `status` while cold. Cold export creates no process or files. On a registered host, each tool is selected for its intended work. | unit `contract`, `paths`; package `mcp` | not verified |
| AC25 | C10, C11 | On both engines, a local HTTP fixture yields a readable HAR 1.2 bundle and manifest with consistent counts and capability states. Supported WebSocket frames appear on Camoufox, and Electron reports `unsupported`. Bodies require explicit opt-in, eligible JSON survives with known secrets masked, and unsupported, unavailable or oversized bodies produce omission codes. No planted secret appears in the result, final files or staging. | unit `analysis`; live `analysis` (both engines); package `mcp` (both engines) | — |
| AC26 | C4, C6, C7, C8, C11 | The export refuses paused, private, foreign and explicit temporary-session tabs. A request frozen by handoff, including across a shared worker or return boundary, stays out of the files. Switch Stop or handoff during a body read or before publication, or close or revoke; no completed directory is created and a later return cannot resume the cancelled call. | unit `analysis`, `host`, `camoufox`; live `analysis` (both engines) | — |
| AC27 | C8, C10, C11 | Each export is published atomically under its own connection path. Staging cleanup, failed writes, junctions, invalid arguments, concurrency and the size and count limits leave no partial publication. A completed artifact stays on disk and both browser upload paths refuse it. A distinct connection sharing the data root cannot select the first connection's artifact through MCP. | unit `analysis`, `host`, `camoufox`; package `mcp` | — |

C10 governs every verification report (`testing.md` Rules) and has no criterion of its own.
