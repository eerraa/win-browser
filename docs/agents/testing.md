# Testing

Owns: suites, prerequisites, expected counts, test doubles, live harnesses, where to add
tests, `%TEMP%` artifacts, the real-device check procedure and test rules.
Not here: acceptance criteria and their status (`requirements.md`), build and package
steps (`build-release.md`), the rules under test (`contracts.md`).
Update when: a suite, harness, fixture, test file, expected count, temp prefix or check
procedure changes.

## Suites

| Command | Files | Expected | Needs | Real windows |
| --- | --- | --- | --- | --- |
| `npm test` | `tests/shared/*.test.mjs` (case-report, contract, fixture-traffic, inspection-args, inspection-policy, paths, preferences, rpc), `tests/companion/{termination,reverse-http}.test.mjs`, `tests/scripts/*.test.mjs` (install-local, sdk-adapter, session-archive), `tests/setup/camoufox.test.mjs` | 60 | `node_modules` | no |
| `npm run test:browser` | the 23 files listed in `tests/browser/run.mjs`, one `node --test` with a 30 s cap; arguments select files | 317 | `node_modules` | no |
| `npm run test:native` | `tests/native/consent.test.mjs` (compiles `tests/native/input-state.cpp` and `window-placement.cpp`) | 4 | `WB_INPUT_HELPER` or `build/native-consent.exe`; MinGW-w64 `g++` | no |
| `npm run test:live` | `tests/live/*.test.mjs` (16 files) | Windows 25, Linux 24 (13 Electron on both) | `node_modules/electron/dist`, Camoufox runtime, unlocked desktop; sessions also an input helper (Prerequisites) | yes |
| `npm run test:package` | `tests/package/layout.test.mjs`, `tests/package/mcp.test.mjs` | 44 | `WB_PACKAGE_DIR`, Camoufox runtime | yes |

- Preferences tests exercise a refused save followed by a successful save to the same root. A refused write rejects its caller once and releases the queue.
- The packaged dense-page fixture checks that both engines show on-screen refs and off-screen counts by default. Explicit full views include the last button. The test reports UTF-8 bytes and estimated tokens. Native request tests on both engines check an empty list fits within 100 bytes and can still resolve pending offers.
- The packaged Camoufox DevTools fixture logs `undefined`, `null`, `false` and `0` during page load. The MCP connection stays active and returns those values in the same console row. Browser units cover the empty Juggler argument on page and worker events and the CDP fallback for an incomplete preview.
- The packaged investigation corrects an omitted `kind` and lists evidence using the fields in the refusal reason.
- The live Camoufox toolbar test closes the first window and checks that a surviving toolbar receives current state without a new bootstrap. The packaged MCP test returns control from a window opened before or after that close and obtains fresh refs.
- The Windows Camoufox focus test counts calls reaching native chrome focus during open, reload, pointer movement and wheel input across several windows, including after closing the first window. All actions complete while the count stays zero on the isolated desktop.
- The packaged incident workflow serves the published library report to two fixture users. Verify missing tokens, per-user summary and evidence reads, another report ID, live revocation and EOF on loopback HTTP. Its HTTPS checks cover certificate trust, the configured HTTP authority, standalone lifetime with closed stdin, revocation and refusal of modified report files.
- SAZ cases cover compressed request/response start lines, origin-form targets, a missing response, ambiguous numeric IDs, encrypted input, expansion limits, whole-file provenance and an idempotent retry. The packaged incident test reads an external session by evidence ID.
- For the reverse proxy run the packaged launcher against a local server. Compare binary request and response bytes and repeated response headers. Check the completion event, upstream refusal, EOF teardown and absence of private fields in the event.
- Reverse capture core tests verify entity framing on GET and DELETE after removing hop-by-hop headers.
- The HTTPS tests use the public test-only key and certificates under `tests/fixtures/capture-test-*.pem`. Core verification rejects an unknown CA and a trusted certificate for a different name. The package test checks HTTPS forwarding, a still-negotiating connection at EOF and a projected HAR.
- Configured application capture tests validate the config, refuse a direct self-route, verify TLS to a pinned address with a separate name, reject foreign request authorities, and preserve binary forwarding and projected HAR output. The packaged test opens the application through the configured listener in both Camoufox and Electron.
- The packaged live archive test writes the password in segments, checks the ZIP appears only after stdin EOF, and opens it through the independent archive command. It verifies wrong-password refusal and the projected HAR fields.
- Selected entity archive tests verify literal route matching, duplicate and hop-by-hop approval including late header rows, byte-exact compressed and binary bodies, per-direction and archive limits, and rejection of truncated and premature exchanges. The packaged test checks ZIP-only output, shutdown while an exchange is active, and byte-exact reopening with metadata-only case import.
- Inspection tests keep a default comparison of two 16 KiB entities under 1 KiB while checking explicit raw detail, and find an old request in one call by filtering 1,000 retained rows before reading its body.
- For handoff HTTP metadata, release a fixture request from the server after native handoff. Check the linked method/status outcomes and omission of the private URL. The live inspection harness exercises both engines. The packaged Camoufox test reads the toolbar indicator, triggers Stop and checks the second server-observed request is absent after return.
- Linux x86_64: supply the Linux package and pinned Camoufox runtime. Run `node --test tests/native/linux/*.test.mjs` for launcher teardown and local file selection. Run the complete package suite on an isolated X11 display. It exercises procfs-based runtime inspection, a stable symlink and a local upload under a non-ASCII path.
- For Linux live tests use an isolated X11 display with a window manager (Xvfb with Openbox on Ubuntu). The minimize and foreground scenarios require window-management events. The live harnesses use the installed Electron binary for their platform. The Win32 window-placement and physical-input helpers run on Windows.
- The live runner executes one file at a time. The sessions, security and geometry harnesses operate on the same Windows desktop and exercise foreground focus and trusted input.
- The live fixture traffic test drops the cancellation acknowledgement at the RDP client and checks the failed and successful toolbar returns. The packaged fixture traffic test hands off a sibling tab while a request is held and checks the page result and fixture request count.
- A pinned-engine test verifies timer release with no host release command and checks the request-specific receipt. Closing a tab with a held response removes the hook from the destroyed target before the timer expires. For response breakpoints, check the page is waiting for headers after one server receipt. Packaged MCP checks the original status, the snapshot’s rule ID and disposition, release on toolbar Stop and sibling handoff, and the final receipt count.
- For edits, assert the page status, label and UTF-8 body, the sample cookie on a follow-up fixture read, the exact data request count and the original status and modified fields in a snapshot. Stop and sibling handoff deliver original fixture values. Withhold the edit acknowledgement, check the uncertain fields in a snapshot and verify cleanup recovers its receipt. Reject a mismatched Content-Length and unrelated request or response cookies on the pinned engine.
- Check the selected replay language at the server. For fixture HEAD reads, compare the server’s method and receipt count with the browser record and the two linked snapshot records. Verify a GET without HEAD permission remains available for GET after a refused HEAD.
- Packaged inspection checks default refusal, projected and original hex, original equality across distinct records, masked-only differences, search, binary WebSocket message comparison and handoff refusal, a masked HAR on both engines and a verified masked case report on Camoufox.
- `inspection-source` checks repeated headers, binary and decoded-text provenance, truncation and post-eviction evidence, including an interrupted capture.
- `inspection-headers` checks ordered field validation, masked fallback after a malformed header block, CDP redirect and cache provenance, and Firefox actor identity and cancellation. The live and packaged fixtures use mixed-case duplicate headers, a single Latin-1 octet, a redirect and a cache revalidation on both engines.
- `inspection-streams` checks prefix and chunk completeness, delayed stream acknowledgment, failure, privacy and slot retirement. Live and packaged fixtures compare binary, legacy charset, gzip and chunked entities, read an unchanged UTF-8 source sample and refuse byte evidence for a truncated response. The live fixture also finishes a held response after Stop and checks that the stream yields no evidence.
- `inspection-protobuf` checks route and descriptor validation, wire type and size limits, and projection masks. Live and packaged fixtures exercise both directions, gzip gRPC, unknown fields and schema fallback on both engines.
- `inspection-sockets` checks attachment retirement, tab privacy, directional retention across transcript eviction, record capacity, base64 and UTF-8 validation, size and event budgets, protocol shape and the unchanged HTTP report budget.
- The `inspection-masks` unit sets exact-name registration masks before importing the recorder projection modules.
- The shared RPC tests use the production endpoint. On Unix they also check directory ownership, mode, address length and removal of the socket on close.
- Linux candidate layout uses `WB_PACKAGE_DIR=<absolute package> node --test tests/package/layout.test.mjs`.
- On both platforms the Electron fixture counts inactive shows. Only Windows invokes the native placement helper. Upload fixtures select a real local file and exercise the platform's path normalization rules.
- The runner deadline fixture leaves a final observation pending after abort. Check the signal, the omitted views for both tabs and their shared elapsed-time budget using a monotonic clock.
- AC18 checks the default profile lock disappears after a confirmed process exit and is reacquired on reopen. The filesystem release is asynchronous.
- A lower count means skipped or lost tests.
- `test:native` covers the consent availability enum, an unknown input-owner query and the
  high-bit scan fixture; it never raises a prompt or injects a key.
- The native window placement fixture checks initial placement and a minimized restore behind a
  working window, preserves the active window and normal bounds, and retains a custom window region.
- The Electron live `scenarios.mjs` minimize check watches for activation throughout `show` on Windows. On Linux the host fixture defers the restore event to check the reported visibility. On both platforms the live test requires a visible, non-minimized frame that stays shielded and paused until trusted Resume.
- `test:package` drives packaged `bin\bridge.exe` and `bin\native-consent.exe` through the MCP
  SDK client: default Camoufox and `WB_ENGINE=electron`, connection authority, refused
  configurations (including `WB_AUTHORITY=hook` and `bridge.exe --hook`), real pages, launcher
  termination and junction resolution.
- The Camoufox persistence test uses raw MCP stdin EOF for the first owner and checks for a zero
  launcher exit and an absent lock before reopening the profile. The SDK stdio client can terminate
  a child two seconds after EOF while Firefox is still shutting down.
- The Camoufox recovery tests terminate only the browser and companion PIDs of isolated fixture connections. They check distinct lifecycle records, a fresh open on the surviving connection, uncertain input with one server receipt, single-winner `recover`, stale handles, and refusal after handoff or revocation.
- The launcher termination test in `mcp.test.mjs` terminates the launcher 48 times during child
  creation. It is probabilistic: one pass is evidence, not proof; a single leftover child is a
  defect.
- File lists: `npm test` globs in `package.json` `scripts`; `test:browser` files in
  `tests/browser/run.mjs` (add new files there); `test:live` and `test:package` glob their
  folders.

## Prerequisites

| Variable | Used by | Value |
| --- | --- | --- |
| `WB_PACKAGE_DIR` | `test:package` | Absolute Windows path, with backslashes, of the packaged `win-browser` folder (`build-release.md` Clean package build). `tests/package/mcp.test.mjs` matches it against process command lines |
| `WB_CAMOUFOX_PATH` | live Camoufox tests, `test:package` | Optional absolute Camoufox directory. Without it, `src/shared/paths.mjs` `resolveCamoufox` finds the runtime that `npm run setup:camoufox` installs (`%LOCALAPPDATA%\independent-windows-browser\engines\camoufox\<pin>`) |
| `WB_INPUT_HELPER` | `test:native`, Electron live harnesses | A current build of `native-consent.exe`, for example `<package>\bin\native-consent.exe`. Electron uses the helper's `--place-behind` mode. Required for `test:native` when `build/native-consent.exe` does not exist, and for the sessions harness when `build/input-state/native-consent.exe` does not exist |
| `WB_LIVE_NATIVE_DEVICES=1` | live `browser-host.test.mjs`, run alone | Native device enumeration probe (Live harnesses) |
| `WB_NATIVE_FOREGROUND_CHECK=1` | live `sessions.test.mjs` | Attended physical foreground-idle check, outside the done criteria; without it the harness prints `NOT_VERIFIED` |

## Temp directories

| Suite | Left in `%TEMP%` | Removed by the tests |
| --- | --- | --- |
| `npm test` | `companion-termination-*` | `browser-install-*`, `wb-setup-cfx-*`, `wb-setup-dl-*`, `wb-paths-cfx-*`, `wb-prefs-*`, `wb-prot-*`, `wb-reverse-app-*` |
| `test:browser` | `independent-browser-check-*`, `independent-browser-unit-*`, `independent-browser-root-*`, `browser-startup-cancel-*`, `browser-policy-*` | `wb-analysis-unit-*`, `wb-investigation-unit-*`, `wb-cases-unit-*`, `wb-inspect-schema-*`, `wb-cfx-*` |
| `test:native` | — | `browser-input-state-*` |
| `test:live` | `independent-browser-live-*`, `browser-autonomous-live-*`, `browser-observation-한글-*`, `browser-review-*`, `browser-workers-live-*`, `browser-devtools-live-*`, `browser-perception-live-*`, `browser-runner-live-*`, `browser-security-live-*`, `wb-ses-*` | `wb-cfx-live-*`, `wb-cfx-elev-*`, `wb-cfx-focus-*`, `wb-cfx-navbar-*`, `wb-inspect-live-*`, `wb-analysis-live-*`, `wb-investigation-live-*`, `wb-incident-live-*` |
| `test:package` | `browser-package-한글-*` | — |
| `npm run package:clean` | `win-browser-build-*` only when its `electron` junction could not be removed | `win-browser-build-*` |

- Runners keep stdout and stderr logs in the left directories and print the path. Remove them
  once the run is reported:

  ```powershell
  Get-ChildItem $env:TEMP -Directory | Where-Object Name -Match '^(companion-termination|independent-browser-(check|unit|root|live)|browser-(startup-cancel|policy|autonomous-live|observation-한글|review|workers-live|devtools-live|perception-live|runner-live|security-live|package-한글)|wb-ses)-' | Remove-Item -Recurse -Force
  ```

## Test doubles

- `tests/browser/*.test.mjs` that load Electron modules map `electron` to
  `tests/browser/electron-fixture.mjs` with `node:module` `registerHooks`. The fixture models
  windows, views, focus, IPC, debugger and sessions; it proves no Chromium or OS behavior. A new
  Electron API used under `src/browser/electron/` needs a fixture extension first.
- `tests/browser/camoufox.test.mjs` runs Juggler and Firefox RDP over in-memory streams and
  `CamoufoxProcess` through an injected `spawnImpl` with a fake `executablePath`; it proves no
  Firefox behavior. The trusted-input credit check advances a mock clock across command acknowledgement
  and the inclusive `INPUT_CREDIT_MS` deadline before delivering `Page.bindingCalled`.
- `tests/companion/termination.test.mjs` maps `electron`, `node:net`,
  `../browser/electron/host.mjs` and `../shared/rpc.mjs` to `tests/companion/fixture.mjs`. A moved
  module updates that list (R26).

## Live harnesses

Electron tests spawn `node_modules/electron/dist/electron.exe <harness> <dataDir>` without
`ELECTRON_RUN_AS_NODE`; the harness serves local HTTP fixtures on 127.0.0.1 and must print its
marker. Camoufox tests run `CamoufoxHost` in the test process on the runtime from
`src/shared/paths.mjs` `camoufoxExecutable`. All files are in `tests/live/`.

| Test | Engine (tests) | Harness | Marker | Covers |
| --- | --- | --- | --- | --- |
| `browser-host.test.mjs` | Electron (1) | `harness.mjs` + `scenarios.mjs` (probes in `presentation.mjs`) | `BROWSER_CONTRACT_PASSED` | identity baseline run, then the behavioral contract including toolbar, occluded-frame and HID/USB permission checks |
| `autonomous.test.mjs` | Electron (1) | `autonomous-harness.mjs` | `AUTONOMOUS_APP_VERIFICATION_PASSED` | native requests resolved by the agent under the shipped policy |
| `observation.test.mjs` | Electron (1) | `observation-harness.mjs` | exit 0 | first observations across independent connections; first observation and recovery never repeat a navigation |
| `review-regressions.test.mjs` | Electron (2) | `review-harness.mjs` (`geometry`, `shadow`) | `REVIEW_REGRESSIONS_PASSED` | geometry and shadow DOM regressions |
| `workers.test.mjs` | Electron (1) | `workers-harness.mjs` | `WORKER_CONTRACT_PASSED` | worker startup in hidden and visible frames |
| `perception.test.mjs` | Electron (1) | `perception-harness.mjs` | `PERCEPTION_CONTRACT_PASSED` | the composed walker in real Chromium isolated worlds: no password or OTP, CSS or JS, hidden or screen-reader-only text; wrappers folded; image-only links and icon buttons named by embedded `alt`, `aria-label` and svg `title` (never `aria-hidden` or `opacity:0` content, never a nested control's name); shadow DOM and iframe order; covered and offscreen summaries; persistent ids, rename and removal; live-region and toast diffs; quiet ignores text tickers while structural churn hits its cap; the dispatch guard (a real press under a cover reports a mismatch, a misdirected `insertText` is cancelled); prints token and capture timing |
| `security.test.mjs` | Electron (1) | `security-harness.mjs` | `SECURITY_LIVE_PASSED` | through the real host: navigation, dialog, popup and download during handoff stay private from another tab and after return; a cross-origin frame moving every animation frame is refused; a transparent frame toggled over a target never gets a click; a point under an `opacity:0` cross-origin frame is refused and named; focus emulation reaches an out-of-process iframe; sensitive fields (show-password toggle, split OTP, Korean labels, a field typed during handoff) and `SENSITIVE_PRESENT`; trusted page input outside a dispatch fails closed; a dropdown or datalist choice outside a dispatch (typeahead, inserted text) fails closed while the agent's own press, select and fill on those controls never do; a reinserted element's new ref clicks; a scroll diff shows content that scrolled in; 1000 srcdoc frames and a 12 000-deep (`display:contents`) DOM stay bounded; page code refused beside a same-origin login iframe and while a named popup is in handoff; a parent stealing focus from a cross-origin iframe never receives text or keys; a container read, a live region and text waits never reveal a sensitive contenteditable; a field typed during handoff stays private after 600 input events elsewhere; label names leave out `visibility:hidden` and `opacity:0` text |
| `runner.test.mjs` | Electron (1) | `runner-harness.mjs` | `RUNNER_LIVE_PASSED` | `run` through the host: no Node, network, navigation, popups or string evaluation in the sandbox; forged ops, arguments, nonce and sender refused; a multi-step form flow in one call with exactly one submit; a caught uncertain step seals the run; Stop and handoff mid-run; the deadline ends a CPU loop; WebRTC ICE, preconnect and dns-prefetch reach no local TCP or UDP listener; runs share the `wb-runner` partition behind the dead proxy; a syntax error or wrapper breakout is refused before any sandbox exists; a real `confirm()` makes the run uncertain and is answered with `handle_dialog` after it; trusted input between fast scripted clicks fails closed while the clicks alone never do |
| `devtools.test.mjs` | Electron (1) | `devtools-harness.mjs` | `DEVTOOLS_CONTRACT_PASSED` | load-time console, exception, worker and cross-origin frame entries; URL redaction in console text; 200/404 network rows, header, request and response body redaction, response body; a real 302 chain (hop `redirected`, no hop body, redacted `Location`); console cursor; isolated `evaluate` output not recorded; two windows of one profile with a service worker (worker activity during the other window's handoff withheld, recording resumes after); page-world read, side-effect refusal, a `for(;;){}` read terminated as `SCRIPT_TIMEOUT` near 2 s with the next read succeeding, `world:'page'` evaluate; one row per out-of-process frame document at load and on re-navigation; inspect by ref (ref stays valid) and by selector for hidden elements; performance; handoff entries withheld and in-flight request incomplete; human DevTools only in handoff, closed on return; agent CDP session after DevTools; prints `SAMPLE` outputs and `DEVTOOLS_SIZES` |
| `sessions.test.mjs` | Electron (1) | `sessions-harness.mjs` | `SESSIONS_CONTRACT_PASSED` | on one local origin: cookies, localStorage, IndexedDB, service workers, Cache Storage and HTTP cache separated both ways; same-session tabs and popups share storage; DOM, iframe, evaluate and DevTools results and chrome carry the right session; synthetic human login, return and logout leave the other account intact; scoped close, worker cleanup and connection teardown clear temporary data; an asynchronous page-world script in an iframe reveals a button, its CSS is inspected, loaded JavaScript is read through response bodies, and iframe refs are new after handoff and return; two isolated sessions handed off at once with one trusted return failing (terminal failure UI, safe diagnostic metadata) while the other returns, then the trusted Retry return keeps both stored logins; the real input helper rejects a background owner; a key pressed in A and released in B leaves A's tracking stale, and with unknown then known-idle OS samples only A's trusted Retry reconciles it while B stays in handoff |
| `inspection.test.mjs` | Electron (1), Camoufox (1) | `inspection-scenarios.mjs` and the Electron analysis harness | masked reads, search, diff, gRPC, SSE, Unicode Socket.IO, binary WebSocket echo, fragmentation with ping, compression, exact size limit, foreign caller, Stop and handoff with late messages, delayed HTTP read interrupted by Stop |
| `analysis.test.mjs` | Electron (1), Camoufox (1) | `analysis-harness.mjs` (Electron) and `analysis-scenarios.mjs` (shared) | `ANALYSIS_CONTRACT_PASSED` (Electron) | R23 exports (Analysis tests) |
| `camoufox.test.mjs` | Camoufox (Windows 5, Linux 4) | in process | — | exact click counts and diffs, duplicate selectors across frames, delayed document and frame updates, pending requests, popup signals and stale refs after delayed navigation, perception, network, WebSocket, worker, service-worker and RDP debugging, dialogs, sessions, elevated mode and runner; bubbling, untrusted `input` and `change` from a first-action `select`; elevated sensitive input with masking, one-way toolbar revert, downloads; Windows chrome focus during open and actions; `#nav-bar` `ChromeToolbarClient` mount with 0 px height delta and authenticated click actions |
| `fixture-traffic.test.mjs` | Camoufox (3) | in process | — | Same-tab and other-tab bandwidth, isolated two-tab loopback fixture and host rule lifecycle. Page fulfil, original server counts, explicit abort at Stop, and the pinned engine’s automatic send on interception disable. |
| `investigation.test.mjs` | Camoufox (1) | in process | — | R24 investigations (Analysis tests) |
| `incident.test.mjs` | Camoufox (1) | in process | — | R25 incident cases (Analysis tests) |

- Camoufox Agent Control: `tests/browser/camoufox.test.mjs` retries on an unavailable RDP connection and on missing, zero or failed mount replies; `tests/live/camoufox.test.mjs` drops a reply after a real mount and checks that the retry keeps the toolbar, its state and actions; `tests/package/mcp.test.mjs` checks that a plain MCP `open` shows Agent Control in the Firefox window.
- Electron harnesses are their own Electron main and register `window-all-closed` themselves, so
  the companion's own lifetime (`src/companion/main.mjs`) is checked only by the package suite.
- Add real-window checks as `await check('<behavior>', async () => …)` in
  `tests/live/scenarios.mjs`; shared probes live in `tests/live/presentation.mjs`.
- Leave the desktop alone during live runs because some tests exercise foreground input and trusted human handoff.
- `review-harness.mjs` clicks right after `open` on a page without contentful paint in its root,
  which exercises the paint-holding wait (`src/browser/electron/frames.mjs`
  `FrameDriver.inputReady`); a dropped click shows as `effect 0`.
- `harness.mjs` (with `BrowserPolicy.manual()`), `autonomous-harness.mjs`,
  `observation-harness.mjs`, `review-harness.mjs` and `runner-harness.mjs` pass
  `build/native-consent.exe` as the consent helper. With that file present, a manual-consent path
  can raise a real Windows consent prompt: build native helpers only through the clean package
  build (`build-release.md`), or run attended.
- HID/USB scenario: a trusted, activating click on the local fixture in automation and in handoff;
  the installed permission handler is called with the fixture frame's context, and an empty offer
  on the real Electron session verifies cancellation. Chromium may start Windows device
  enumeration when the renderer binds the device API, before the permission check. To exercise
  the renderer API and the native transition through enumeration to the chooser event, run
  `$env:WB_LIVE_NATIVE_DEVICES='1'; node --test tests/live/browser-host.test.mjs` alone; the probe
  cancels every offer before device selection or consent. A chooser timeout after an allowed
  permission check means a stall before the selection broker. Physical selection and use are
  real-device checks.
- Set `WB_INPUT_HELPER` to the fresh package's helper for the Electron live harnesses. The
  sessions harness also uses this file for input-idle queries. Electron `isFocused()` is thread-local activation, not proof of Win32 foreground; the helper must still
  reject another foreground owner.
- Keep the live suite's `TEMP` root short as well as the `wb-ses-*` prefix. Chromium appends a
  profile hash, origin hash and cache ID before creating the CacheStorage index on Windows.
- Related units for the sessions harness: `withheld` counts and stale-ref recovery wording in
  `tests/shared/contract.test.mjs`; held-control release on chrome, detached-debugger ordering,
  timeout fences, late replies and a newer Stop in `tests/browser/host.test.mjs`; native guard
  acceptance and refusals and the high-bit scan in `tests/native/input-state.cpp`.

## Where to add tests

| Behavior | File |
| --- | --- |
| argument shapes, URL rules, target matching, checkpoints; `browse` schema baselines per engine, connection instructions, `analyze` catalog and schema size | `tests/shared/contract.test.mjs` |
| caller authority, data root, engine and Camoufox pin resolution | `tests/shared/paths.test.mjs` |
| user preferences, protected internal paths | `tests/shared/preferences.test.mjs` |
| RPC | `tests/shared/rpc.test.mjs` |
| case identifiers, snapshot comparison, correlation, reproduction, per-snapshot status counts, missing durations and waterfall timing, sealing and tamper detection | `tests/shared/case-report.test.mjs` |
| gateway PSK authentication, companion shutdown | `tests/companion/termination.test.mjs` |
| SDK patch | `tests/scripts/sdk-adapter.test.mjs` |
| local install and legacy migration | `tests/scripts/install-local.test.mjs` |
| Linux launcher real path, argument validation, normal EOF, forced launcher death and detached descendant cleanup | `tests/native/linux/bridge.test.mjs` on Linux x86_64 with a C compiler |
| Camoufox setup URL, ZIP entries, SHA-256, platform executable and idempotent reuse (Linux fixtures use Info-ZIP zip and unzip) | `tests/setup/camoufox.test.mjs` |
| Electron CDP, frames, workers, geometry, `presented()`, `inputReady()` | `tests/browser/frames.test.mjs` |
| walker composition, model, refs, text projection, diff, find, settle, signals (pure), including unchanged dense views and truncated diff continuation | `tests/browser/perception.test.mjs` |
| Electron host: ownership, handoff and Stop, toolbar, popups, permissions, dialogs, uploads, sessions, revoke | `tests/browser/host.test.mjs` |
| Camoufox host, driver, Juggler, RDP, `#nav-bar` toolbar, profiles, runner sandbox | `tests/browser/camoufox.test.mjs` |
| native request registry | `tests/browser/requests.test.mjs` |
| dialog adapter | `tests/browser/dialogs.test.mjs` |
| policy parsing | `tests/browser/policy.test.mjs` |
| user agent | `tests/browser/user-agent.test.mjs` |
| DevTools records, formats, redaction (including the 64 KiB adversarial input), redirects, privacy windows, page reads | `tests/browser/devtools.test.mjs` |
| script API, op allowlist, run outcomes and report | `tests/browser/runner.test.mjs` |
| queue, permission ledger | `tests/browser/queue.test.mjs`, `tests/browser/permission-broker.test.mjs` |
| analysis exports, investigations, incident cases | `tests/browser/analysis.test.mjs`, `tests/browser/investigation.test.mjs`, `tests/browser/cases.test.mjs` |
| native helpers | `tests/native/consent.test.mjs` |
| real Electron window behavior | `tests/live/scenarios.mjs` |
| walker in real Chromium | `tests/live/perception-harness.mjs` |
| security-relevant behavior through the real host (privacy, frame races, secrets, points, escape paths, bounds) | `tests/live/security-harness.mjs` |
| sandbox isolation and runs in real Electron | `tests/live/runner-harness.mjs` |
| session isolation in real Electron | `tests/live/sessions-harness.mjs` |
| real Camoufox behavior | `tests/live/camoufox.test.mjs` |
| packaged files, notices and SDK version | `tests/package/layout.test.mjs` |
| packaged MCP end to end | `tests/package/mcp.test.mjs` |

## Analysis tests

Fixtures in `tests/fixtures/`. Real host tool selection is a real-device check (AC21, AC24,
AC31).

### Exports (R23)

`analysis.mjs` serves synthetic HTTP, worker and WebSocket traffic.

| Layer | Checks |
| --- | --- |
| Core units | `tests/shared/paths.test.mjs`: startup settings. `tests/shared/contract.test.mjs`: each enabled and default `browse` descriptor against its baseline, the `analyze` action catalog and description budget, server instructions for all four engine and setting combinations |
| Browser units | `tests/browser/analysis.test.mjs`, `tests/browser/host.test.mjs`, `tests/browser/camoufox.test.mjs`: admission, body identity and privacy, omission fields, size and count limits, path refusals, exclusive publication, cleanup and connection isolation. A blocked staging write lets the tests invalidate authority or inject a write failure before rename |
| Live Camoufox and Electron | `tests/live/analysis.test.mjs`: JSON canaries, a redirect, unsupported and oversized bodies, a delayed response, a shared worker and a WebSocket echo; Stop and handoff interrupt a real response-body read, and a new export succeeds after return. Both engines keep ordinary request and response JSON fields; Camoufox exports WebSocket metadata, Electron reports its capability state |
| Fresh packaged MCP | `tests/package/mcp.test.mjs` on both engines: disabled discovery, invalid startup, cold metadata and export refusal, open through `browse` and export through `analyze`, file validation, a second connection on the same data root, both upload refusals, artifacts surviving EOF |

### Investigations (R24)

`investigation.mjs` serves a normal form submission with a redirect and a failing submission
with a JSON response and an uncaught exception in a gzipped minified bundle; an iframe loads the
same script URL and throws its own exception in the same time window. It exercises the UTF-16
stack column, decoded-byte SHA-256 and the operator map; an unavailable TLS phase stays absent
from evidence and comparisons and unknown in the HAR.

| Layer | Checks |
| --- | --- |
| Core units | `tests/shared/contract.test.mjs`: action shapes, capability refusals, instruction budget, R23 registrations |
| Browser units | `tests/browser/investigation.test.mjs`: socket snapshot isolation and frame samples, a live request outside the full snapshot row window with one body read, ordered batch selection with all rows admitted before body reads, masked snapshot text search, normalized cursors, immutable evidence after recorder eviction, byte budgets, masked comparisons, Firefox stack normalization, late-event attribution, unchanged `browse` rows, map bounds, linked-path refusals; body and file work cancelled and snapshot publication blocked across privacy, navigation and eviction boundaries and for temporary sessions |
| Live Camoufox | `tests/live/investigation.test.mjs`: exact original coordinates, zero source-map network requests, distinct missing and ambiguous sources; snapshot creation interrupted by toolbar Stop and `browse` handoff, then toolbar Resume re-reads completed evidence |
| Live Electron | `tests/live/analysis.test.mjs`: the HTTP bundle and capability behavior |
| Fresh packaged MCP | `tests/package/mcp.test.mjs`: browser interaction, compare, source resolution, evidence retrieval and selected publication over stdio; opted-out discovery, a second connection, Stop and handoff refusals (clicked on the fixture's real toolbar), the Electron capability refusal beside R23 export |

### Incident cases (R25)

`incident-app.mjs` serves a fault build (1.4.2) and a fixed build (1.4.3), writes one server log
line per request to `analysis-inbox/incident.jsonl` and installs
`analysis-scenarios/signup-503.json`. A sign-in waits on a long poll that the test releases during
handoff, so the failing request happens while a person is in control.

| Layer | Checks |
| --- | --- |
| Core units | `tests/shared/case-report.test.mjs`: identifiers, snapshot comparison, correlation ledger, reproduction verdicts, sealing, tamper detection. `tests/shared/contract.test.mjs`: case arguments, report reads on Electron, engine-specific schema fields and size |
| Browser units | `tests/browser/cases.test.mjs`: case text searches across recorded and operator evidence, policy-selected identifiers and masking, correlation headers past the header budget, human-control windows, the three flows on the real recorder, selected capture coverage and run refusal, large comparison and correlation previews, paged groups and evidence IDs, full sealed recomputation, library verification, error signals |
| Live Camoufox | `tests/live/incident.test.mjs`: withheld sign-in with a matched server log, cross-tab comparison kept after tab close, three confirmed faults and a recovered fixed build, published and library-verified reports, no request from analysis |
| Fresh packaged MCP | `tests/package/mcp.test.mjs`: cold refusals, correlation, refused and accepted findings, verification in the same connection, in another connection through `analysis-library`, and on Electron without startup |

## Real-device checks

Criteria with a Real device column in `requirements.md` need the package registered on the
user's PC; no suite proves them.

1. Build a fresh package (`build-release.md` Clean package build) and pass `test:package` on it.
2. The user registers that package's `bin\bridge.exe --mcp` in the host the criterion names
   (Claude Code for AC21), directly or at the stable install path (`build-release.md` Local
   install), and reconnects with `/mcp` or a new session. Registration and reconnects are
   user-only steps (`AGENTS.md` Hard rule 4).
3. Run only while the user is not using the PC. Use local fixtures or public pages without an
   account; never real accounts for login, posting, payment or deletion.
4. For AC7, keep a text editor active and open the first browser window, a second window and a fixture popup on each engine. Check the editor remains above each new window and receives typed text. Check that clicks, scrolling and reloads on Camoufox keep the editor foreground. Minimize the browser before calling `show` and check that its restored window stays behind the editor. Select the browser on the taskbar, then call `show` and verify it stays in front. Repeat a cold open after closing a maximized browser window.
5. Set each checked criterion to `verified` in `requirements.md`, or leave it `not verified`;
   record no dates, logs or results elsewhere.

## Rules

- Assert behavior, not code shape. Never relax a contract to pass.
- Report each suite separately; unit, live, package and real-device evidence are different
  claims.
- Evidence comes from the current code and package; earlier reports or test counts are not
  evidence.
- Local fixtures only; no real-account side effects.
- A new test file updates the expected count and temp prefixes in Suites and Temp directories.
