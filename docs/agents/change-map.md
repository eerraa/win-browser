# Change map

Owns: per Edit table ID, the symbol-level edit order, the rules to keep and extra steps
(finders, measurements).
Not here: which files, tests and docs a request touches (`AGENTS.md` Edit table), module
roles (`architecture.md` Module map), test procedures (`testing.md`).
Update when: a symbol named here is renamed, moved or removed, or a request gains a step or
a rule to keep.

`E` = `src/browser/electron/`, `C` = `src/browser/camoufox/`, as in the `AGENTS.md` Edit
table. R11, R15, R16 and R20 have no steps here.

## R1 `browse` action or argument

- Edit `src/shared/contract.mjs` (`fields`, `inputActions`, `keys`, `validateArgs`), then
  `src/mcp/tool.mjs` (`browserTool` schema and description, `JSON_ACTIONS` for structured
  results). Route through `#execute` in each engine's `host.mjs` to the action owner in
  `architecture.md` Engine host modules.
- Lane work goes through `actions.mjs` `PageActions.run` and guarded input calls `markSent`
  just before dispatch (R4). Use `observation.mjs` `PageObservation.present` for page views.
- Then update the per-engine `browserTool` digests in `tests/shared/contract.test.mjs`.
- Keep: `contracts.md` Observation and input and Result vocabulary (`isError`). Every mutating
  action belongs in `inputActions`. Both hosts implement every action in
  `src/shared/contract.mjs` `actions`.

## R2 Toolbar, window chrome, labels, languages

- `src/browser/common/automation-mode.mjs` `AutomationMode.elevateByPerson` persists a
  trusted elevation through `src/shared/preferences.mjs` `saveUserPreferences`.
- For Windows placement, follow `C/profiles.mjs` startup to `C/window-placement.mjs`
  `enableBackgroundWindows` and `E/presentation.mjs` `showInactive` to
  `native/consent.cpp` `placeBehind`. A new Camoufox chrome window needs a confirmed
  initial placement and the foreground check on chrome `window.focus()`. On `show`,
  `restoreBackgroundWindow` resolves the exact owned
  Camoufox window by the Juggler root frame ID. Both engines use
  `common/window-placement.mjs` to restore minimized frames behind the working app.
  A person can raise either engine normally after placement.
- The window preference is frozen by `src/shared/preferences.mjs` `resolveWindowMode` in
  `src/mcp/gateway.mjs` `createGateway` and exposed by `status`. Preserve the preference
  in `saveUserPreferences` when the toolbar saves an automation-mode change.
- Shared labels: `src/shared/ui-strings.mjs` `CONTROL_STRINGS` (a new locale adds its key here)
  and `controlStrings`.
- Electron: `E/presentation.mjs` `STRINGS` (maps `CONTROL_STRINGS`; locale selection in the
  `PagePresentation` constructor), `toolbarHTML` and `shieldHTML` (markup, CSS, icons, the amber
  `#elevated` revert button, shield styling), `#state` (what each mode shows, including
  `elevated`), `#isElevated`, `#toolbarAction` (accepted actions and mode guards, including
  `revert-standard`), `TOOLBAR_HEIGHT`. `E/toolbar-preload.cjs` (`render`, `send`); action names
  match `#toolbarAction`. `E/pages.mjs` `#registerPage` wires `humanActions` to `E/control.mjs`
  (`setAutomationModeFromToolbar`, `revertToStandard`) and `E/consent.mjs` `installPageMenu`.
- Camoufox: `C/presentation.mjs` `toolbarLabels`, `formatPausedStatus`, `ALLOWED_BAR_ACTIONS`,
  `buildChromeToolbarBootstrap` (idempotent per token), `ChromeToolbarClient` (`sync`, `flash`,
  `#ensureMounted` retries until a positive mount count) and `CamoufoxPresentation.barEntry`.
  `C/control.mjs` handles `syncControlBar`, `onControlBarAction` and `#revertToStandard`.
- Check toolbar state and a user return after closing the first Camoufox window, both with a
  surviving window and when the next window opens after the close.
- Keep: chrome CSP and no navigation in chrome; the toolbar never resumes by itself; address bar
  and history only in native handoff; one-way `revert-standard` lowers the entire connection
  synchronously without clearing Stop or native handoff; no DOM chrome inside Camoufox pages
  (D31).

## R3 Handoff, Stop, resume, fail-closed

- For opt-in HTTP metadata, update `handoffHttpPolicy`, both toolbar status paths and `HandoffHttp.boundary` together. Keep recording permissions out of MCP arguments.
- Link redirect outcomes using the engine's previous request indicator in `HandoffHttp.record`. Retire pending associations on control changes and main CDP attachment changes. Export only indices into the retained metadata rows.

- Electron control entry points are `E/control.mjs` `pause`, `handoff` and `resume`. The mode
  transitions and input tracking live in `E/presentation.mjs` (`beginDrain`, `enterNative`,
  `beginReturn`, `finishReturn`, `failClosed`, `shieldKeyboard`, `shieldMouse`, `nativeKeyboard`,
  `nativeMouse`). `E/permissions.mjs` `admits` gates requests during native handoff.
- Camoufox control entry points are `C/control.mjs` `requestHandoff` and `onControlBarAction`
  (`pause`, `#handoff`, `#resume`). `C/presentation.mjs` `CamoufoxPresentation` manages
  `beginDrain`, `enterNative`, `beginReturn`, `finishReturn`, `failReturn`, `pauseInAutomation`
  and `failClosed`. Each engine's `pages.mjs` `PageRegistry.owned` gates caller access.
- Return failures (Electron): `E/control.mjs` `resume` (bounded by `RETURN_TIMEOUT_MS` from
  `src/browser/common/host-common.mjs`; stage and code metadata; reconnect before automation
  configuration, including a forced reconnect after an `automation-mode` failure; conservative
  `privatize(since, detachedWhilePrivate)`; no late commit or lost Stop). `E/control.mjs` `handoff`
  (distinct `human`, `shield`, `agent` and `inherited` sources; bounded drain re-wait for targets
  attaching during `setNativeMode`; the human Take control detach escape). `E/frames.mjs`
  (`setNativeMode`, `#probeDescendants`, `#retireIfDead`, `reconnect(force)`,
  `detachForRecovery`). `E/presentation.mjs` (`waitForRelease(signal)`, `enterNative` verifying
  the shield is hidden before the mode flips, `#nativeRelease`, `#state`, `#message`). Check
  simultaneous isolated handoffs, nested out-of-process iframe cross-origin navigation with
  fill-then-handoff, and a late actual read after timeout.
- Lost native releases: `E/presentation.mjs` `reconcileNativeControls` (revision, generation,
  mode and signal fence), `E/consent.mjs` `ConsentSurface.inputIdle` (strict bounded aggregate
  query), `native/consent.cpp` `inputIdle`, `inputContext`, `allInputReleased` (R15). Check
  unknown, held and foreground input, a newer input or Stop, and isolated-session login
  preservation. Focus alone never proves release.
- Keep: every row of `contracts.md` Handoff state machine.

## R4 Observation, perception, targeting, frames, input dispatch

- Walker (roles, names, text, sensitivity and handoff privatization, label proxies, occlusion,
  quiet, ids, the dispatch guard, trusted-input listeners): `src/browser/perception/walker.mjs`.
  `src/browser/perception/model.mjs` `composeModel` composes frames, `refs.mjs` `RefRegistry`
  holds ref identity and `render.mjs` owns text, budgets, diff and find. The engine
  `observation.mjs` modules use `perceive`, `liveRef`, `present` and `#screenshot` for ref
  lifetime and views. Shared projections and ref helpers live in `src/browser/common/host-common.mjs`.
- `E/frames.mjs` `FrameDriver` owns walker installation, `FRAME_CAP`, per-frame degradation
  in `#rebuild`, frame resolution (`describe`, `resolveObject`), point mapping (`pointFor`
  with `#ownersStable`, `toRoot`, `hitChain`), `armGuard`, `sensitivePresent`,
  `privatize`, `inputReady` and `presented`. Camoufox driver and page wiring follow R22.
- Target validation is `E/actions.mjs` `validate` or `C/actions.mjs` `#validateTarget`. Both
  action modules handle `#validatePoint`, `#perform` and `#arm`. Electron settles in
  `#afterDispatch` and Camoufox in `run`, both through `src/browser/common/settle.mjs`
  `settle` and `SETTLE_BOUNDS`.
- `pages.mjs` `PageRegistry.signal` posts through `src/browser/common/signals.mjs` `SignalQueue`.
  `drainPageSignals` (`src/browser/common/host-common.mjs`) supplies results. In each engine,
  `observation.mjs` `assertNoSensitive` guards evaluation and `control.mjs` `#beginPrivate`
  purges signals at handoff.
- Contract: `src/shared/contract.mjs` (`keys`, target fields, the words-only `find` rule in
  `validateArgs`).
- Derived from Mixdog (R13): role, name and state helpers `src/browser/perception/semantics.mjs`;
  target point and stable rect `src/browser/perception/target-point.mjs`; `find` ranking
  `src/browser/perception/match.mjs`; CDP execution fence `E/cdp-execution.mjs`; preflight retry
  `src/browser/common/actionability.mjs`.
- Keep: `contracts.md` Observation and input (privacy exclusions, ref lifetime, pipeline order,
  disposition, live regions in diffs) and D13–D19.
- Measure: when the projection changes, re-measure tokens on a large page with
  `src/browser/perception/render.mjs` `estimateTokens` and report the numbers.

## R5 JS dialogs, file uploads, downloads

- Electron dialogs flow from `E/frames.mjs` `Page.javascriptDialog*` and `E/dialogs.mjs`
  `BrowserDialogs` (D5) to `E/pages.mjs` (`nativeDialog`, `#humanDialog`, `handleDialog`).
  Camoufox uses `C/pages.mjs` `#nativeDialog` and `handleDialog`, with `C/driver.mjs`
  `CamoufoxFrameDriver.handleDialog`. The `handle_dialog` branches in both hosts dispatch beside
  the action lane.
- File pickers use `PageRegistry.#nativeFilePicker` in both engines. Electron forwards
  `Page.fileChooserOpened` through `E/frames.mjs`. In each engine, `PageActions.#perform` and
  `PageRegistry.respond` validate files through `PageRegistry.validateFiles` and
  `src/browser/common/host-common.mjs` `validateUploadFiles`.
- Downloads use `E/profiles.mjs` `#newProfile` (`will-download`) and `C/profiles.mjs`
  (`#newProfile`, `withProfileRuntime`) for destination setup. `C/pages.mjs` `onJugglerMessage`
  handles `Browser.downloadCreated` and `Browser.downloadFinished`. Native request state lives
  in `src/browser/common/requests.mjs` `BrowserRequests`.
- `control.mjs` `AutomationControl.status` publishes the engine capabilities (R6).
- Keep: refs are not approvals; a dispatched dialog response is never repeated
  (`DIALOG_UNCERTAIN`); uploads take local drive-letter regular files only, resolved to their real
  path, with network and device paths refused before any filesystem call and internal data files
  refused after resolution (`validateUploadFiles`).

## R6 Device or web permissions, delegation policy

- `E/permissions.mjs` `BrowserPermissions` owns `install`, `choose`, `#delegatedDevice`
  and `admits`. `E/permission-broker.mjs` `PermissionBroker` owns the ledger. Manual consent
  goes through `E/consent.mjs` `ConsentSurface` and `native/consent.cpp`.
- `src/shared/policy.mjs` owns `supported`, `BrowserPolicy` and the capability projections
  (`electronCapabilities`, `camoufoxCapabilities`) used by `AutomationControl.status`.
  Policy lives in `browser-policy.json`. Automation mode resolves through `src/shared/paths.mjs` `automationMode` and `src/shared/preferences.mjs`
  `resolveAutomationMode`. Trusted elevation and revert wiring follow R2. Sensitive input
  is gated in each engine's `actions.mjs` `#perform`.
- `C/profiles.mjs` `grantPermission` stores Camoufox grants and `#replayPermissionGrants`
  reapplies them on a new runtime.
- Keep: `requirements.md` C4, C5, C6 and `contracts.md` Authority and isolation, Observation and
  input, Native requests and permissions.

## R7 Profiles, data directories, connection lifetime

- `E/profiles.mjs` owns storage and cleanup in `profile`, `#newProfile` and `#disposeSession`.
  `C/profiles.mjs` binds named profiles with `#bindPersistentProfile` and manages runtime lifetime
  through `withProfileRuntime`, `#startRuntime`, `#ensureRuntime`, `#disposeRuntime`,
  `scheduleProfileIdle`, `#retireIdleProfile` and `#closeProfileSession`.
- `src/shared/paths.mjs` (`pluginData`, `connectionPaths`, `persistentProfilesEnabled`);
  `src/shared/profile-lock.mjs` (`resolveOwnedProfileDir`, `acquireProfileLock`,
  `releaseProfileLock`, `inspectProfiles`); `src/companion/main.mjs` (`userData`,
  `window-all-closed`); `src/companion/camoufox-main.mjs`; `src/mcp/gateway.mjs` `close` (keeps
  profiles).
- Keep: `requirements.md` C4 and AC18; profiles per connection and session; the companion
  outlives its last page window.

## R8 MCP transport, timeouts, process lifecycle

- Edit: `src/mcp/main.mjs` (server, `errorResult` envelope, EOF on stdin `end` and `close`);
  `src/mcp/gateway.mjs` (companion startup 20 s, `browse` call 120 s, `analyze` call 35 s,
  teardown exit wait 8 s); `src/shared/rpc.mjs` `RpcPeer` (framing, limits);
  `src/companion/server.mjs` (gateway PSK auth, `terminate`); `src/companion/main.mjs` and
  `src/companion/camoufox-main.mjs`; `native/bridge.cpp` (kill-on-close Job, D28) and
  `native/bridge-linux.c` (reaping supervisor) report the `WB_TREE_EXITED` receipt after teardown.
- `src/shared/lifecycle.mjs` owns the bounded process journal and the crash recovery permit.
  `gateway.recover` consumes the failed generation using its `connectionId` and the verified
  teardown receipt. `CamoufoxHost` allocates independent handle sequences per generation and
  fences the permit at protected controls and native requests. `ProfileSessions.#runtimeDisconnected`
  retires affected pages and temporary contexts and waits for cleanup before waking a runtime.
- Host teardown is in `BrowserHost` and `CamoufoxHost` (`close`, `#revoke`). The 25 s
  action bound is in each engine's `actions.mjs` `PageActions.run`.
- Keep: transport loss reports `replaySafe:false`; a reconnect serves new calls only.

## R9 Caller identity, connection authority, IPC handshake

- Edit, in order: `src/shared/paths.mjs` (`authorityMode`: unset or `connection` only, `hook`
  refused; `pluginData` requires an absolute `WB_DATA_DIR`) → `src/mcp/gateway.mjs`
  (`CONNECTION_CALLER`, `_lease` refusal, D26 `_channel` restamp, the single `gateway` pipe role)
  → `src/companion/server.mjs` (constant-time `sameKey`, single `gateway` exclusivity, a fresh
  `callId` from `randomUUID()`, connection-scoped `AbortController`) → `src/mcp/main.mjs` (static
  `browserTool` schema, `connectionInstructions`, `_lease` refusal).
- Keep: `contracts.md` Authority and isolation; never write pipe keys to disk; never accept
  `WB_AUTHORITY=hook` or `_lease`.

## R10 Server or tool rename

Avoid: a rename breaks existing registrations. Change together: the tool names in
`src/mcp/tool.mjs` `browserTool` and `analysisTool`, the tool-name checks and the server name
`win-browser` in `src/mcp/main.mjs`, and the package folder `win-browser` in
`scripts/package.mjs`, `scripts/clean-package.mjs` and `scripts/install-local.mjs` (`HOME`).

## R12 Electron upgrade

- Edit: `package.json` (`devDependencies.electron`, the `allowScripts` key) and
  `package-lock.json`; re-validate the `E/dialogs.mjs` adapter (D5).
- Every version string: `grep -rn "44\.9\.1" src scripts tests package.json` (code:
  `src/mcp/tool.mjs` instructions, `src/shared/policy.mjs`, `scripts/package.mjs`).
- Re-check D9 (occlusion) and D10 (`window.prompt`).

## R13 Code derived from Mixdog

- Files: `third_party/mixdog/provenance.json` `derived[].files`. Finder:
  `grep -rn 968ee089 src scripts`. The fork is not tracked: never fetch or merge newer Mixdog code
  (D23).
- Edit the file in place; in the same change update its row in the `THIRD_PARTY_NOTICES.md` Mixdog
  section, and `provenance.json` `derived[].files` when a derived file moves, splits or is added.
  The file keeps its one-line modification notice (D47); a new derived file gets the same line.
- Keep: each derived file's notice line and the `scripts/build.mjs` bundle banner cite the fork
  point in `provenance.json` `forkPoint`.

## R14 MCP SDK upgrade

Order: the `package.json` dependency and lockfile → the version-pinned exact patch in
`scripts/sdk-adapter.mjs` `adaptSdkCancellation` with `tests/scripts/sdk-adapter.test.mjs` → the
`THIRD_PARTY_NOTICES.md` Bundled MCP dependencies section → the SDK version assert in
`tests/package/layout.test.mjs`.

## R17 DevTools reads, page world, human DevTools

- Records, formats, limits, redaction, privacy windows: `src/browser/devtools/recorder.mjs`
  `DevToolsRecorder` (`attach`, `detach`, `record`, `boundary`, `consoleRows`, `networkRows`,
  `detail`, `bodyTarget`); `src/browser/devtools/protocol.mjs` (CDP and Juggler normalization;
  enable lists `LOG`, `RUNTIME`, `PERFORMANCE`); `src/browser/devtools/query.mjs`
  (`parseFilter`, `collapse`, `page`); `src/browser/devtools/privacy.mjs` `PrivacyWindows`;
  `src/browser/devtools/limits.mjs` `DEVTOOLS_LIMITS`; `src/browser/common/redact.mjs`
  (`redactURL`, `redactText`, `redactHeaders`, `redactBody`). A new CDP event or domain starts in
  `src/browser/devtools/cdp-recorder.mjs` `CdpRecorder.attach` and `record`.
- A new regex on page text: cut the input first (`redactClip`), keep it linear, and add the input
  to the 64 KiB adversarial test in `tests/browser/devtools.test.mjs`.
- Privacy windows follow page mode. `profile.devtoolsPrivacy` covers service and shared
  workers, set by `E/pages.mjs` `#registerPage` or `C/profiles.mjs` `#newProfile`. Transitions
  reach `E/control.mjs` `#devtoolsMode` and `C/control.mjs` `devtoolsMode`.
- `src/browser/devtools/reads.mjs` (`pageRead`, `responseBody`, `generatedScriptBytes`,
  `performanceSnapshot`, `selectElement`, `inspectNode`, `INSPECT_ELEMENT`) supplies DevTools
  projections. Each engine's `observation.mjs` `devtoolsRead` serves buffer and page queries.
  Lane inspection uses `E/observation.mjs` `#inspect` or `C/observation.mjs` `readLane`.
  Page-world input goes through `PageActions.run` in `actions.mjs` (R4).
- Electron CDP plumbing: `E/frames.mjs` (`#record` at the start of `enable` and after worker
  release, `devtoolsFlush`, `onMessage` forwarding and console-store discard, worker `Runtime`
  events as records only, `#trackPageWorld`, `pageContext`, `devtoolsCommand`,
  `evaluateUser(world)`). Camoufox plumbing: R22.
- Arguments: R1 (`src/shared/contract.mjs` `fields`, `devtoolsActions`, `validateArgs`;
  `src/mcp/tool.mjs`). Keep schema growth to one-line descriptions.
- Human DevTools starts at `E/consent.mjs` `installPageMenu` (`open-devtools`) and
  `E/control.mjs` `openDevTools`. `#devtoolsMode` and `resume` call `#closeDevTools`.
  `E/pages.mjs` `#registerPage` guards `devtools-opened` and frame `closed`.
- `DevToolsRecorder.since(cursor)` supplies counts through `drainPageSignals` in
  `src/browser/common/host-common.mjs`. Dialog-first refusals use `PageObservation.dialogFirst`
  through `buildDialogFirst` in the same shared module.
- Keep: `contracts.md` DevTools reads and Human DevTools; D11; no observation, PNG or ref change
  in DevTools outputs; nothing recorded outside `automation`, because recording during human
  control is off (it keeps a person's sign-in private).
- R23–R25 read the recorder through export and snapshot projections; changes to `browse`
  arguments, page results or recording admission stay in R17.

## R18 Script runner (`run`)

- Script API (what scripts can call): `src/browser/runner/api.mjs` `runnerApi` (self-contained;
  serialized with `toString`). A new method maps to an existing op or needs a new op below.
- Ops and their rules: `src/browser/runner/bridge.mjs` (`RUNNER_OPS` allowlist, `validateOp`
  shapes, `RETRY` auto-wait codes, `TERMINAL` and `pauseStatus`, seal on uncertain, step labels
  that never echo typed text). An op is one `execute` call; never add `run`, `handoff`,
  `respond`, `revoke`, points or page-world evaluate.
- Run lifecycle and report: `src/browser/runner/run.mjs` (`runScript`, `RUN_LIMITS`, watch for
  Stop and handoff, deadline, final views, `keepSignals` on the run caller, honored by
  `src/browser/common/host-common.mjs` `drainPageSignals`); bounds shared with
  `src/shared/contract.mjs` `RUN_BOUNDS`.
- Electron sandbox: `E/runner-sandbox.mjs` `createRunnerSandbox` (window preferences,
  `RUNNER_PARTITION` behind `RUNNER_PROXY`, request cancel, `RUNNER_CSP`, `routeOp` nonce and
  sender checks) and `E/runner-preload.cjs`, copied to `app/runner-preload.cjs` by
  `scripts/build.mjs` and passed by `src/companion/main.mjs` as `runnerPreloadPath`.
- Camoufox sandbox: `C/runner-sandbox.mjs` `createCamoufoxRunnerSandboxFactory` (R22).
- Each engine dispatches `run` to `scripts.mjs` `HostScripts.runScript` for sandbox selection
  and final views. `src/browser/common/script-options.mjs` `hostRunOptions` supplies caller,
  deadline and tab state. Arguments follow R1.
- Keep: `contracts.md` Script runner; D20 and D22; every op through the same gates; nothing
  resent; the seal holds after a caught uncertain step.

## R19 MCP host registration and guidance

- Edit: `src/mcp/tool.mjs` (`connectionInstructions` and `CONNECTION_INSTRUCTIONS`: at most 4096
  characters, critical rules first; static `browserTool` with no `_channel` and no `_lease`);
  `src/mcp/main.mjs` (always passes server instructions).
- Keep: the schema and instructions hold nothing that differs between server processes (D26).
  The registration command in `README.md`, `AGENTS.md` Commands and `build-release.md` Local
  install uses one server name (`win-browser`, plus optional `win-browser-hid`) and an absolute
  `WB_DATA_DIR`.

## R21 Browser sessions

- API: R1. The public `sessionId` is a browser `ctx<n>` handle, never the authenticated caller's
  `sessionId`. Only `open` and `close_session` select a browser session; tab actions keep `tabId`
  as their sole selector.
- Electron session storage uses `E/profiles.mjs` (`#newProfile`, `profile`, `#selectedSession`,
  `#disposeSession`). Keep the default `session.fromPath` directory. Temporary sessions use
  unique non-persistent partitions. `E/pages.mjs` `createPage` and `#registerPage` bind the
  session, with popups inheriting the opener's exact profile.
- Camoufox session storage uses `C/profiles.mjs` (`#newProfile`, `#defaultProfile`,
  `#bindPersistentProfile`, `selectedSession`, `#closeProfileSession`). Temporary sessions get
  isolated Juggler browser contexts. Named profiles lock through `src/shared/profile-lock.mjs`
  (D32). `C/pages.mjs` `openTab` and `#registerPage` carry the profile to the tab.
- Fence the profile synchronously on close and recheck profile and caller state after startup
  awaits. Close its pages and cancel downloads. Electron temporary-session cleanup reports data,
  auth, cache and connection stage failures. Keep retired ids and partitions retired and
  preserve the connection permission ledger.
- Both hosts' `execute` methods attach `sessionId` and `sessionName` to page and DevTools
  results. `src/mcp/tool.mjs` `statusLine` prints them. Toolbar labels follow R2.
- Keep: `contracts.md` Browser sessions, Observation and input, DevTools reads and Handoff state
  machine. Local same-origin fixtures must prove storage separation both ways, same-session
  sharing, scoped logout and close, tab and DevTools attribution, popup inheritance and handoff
  privacy.

## R22 Camoufox engine, Juggler and Firefox RDP, `#nav-bar` toolbar, engine routing

- Engine routing and runtime resolution: `src/shared/paths.mjs` (`engineMode`; `resolveCamoufox`,
  wrapped by `camoufoxExecutable`, in order: `WB_CAMOUFOX_PATH` → managed
  `<home>\engines\camoufox\<pin>` → package `camoufox\` or `runtime\camoufox\` →
  `%LOCALAPPDATA%\independent-windows-browser\engines\camoufox\<pin>` → legacy
  `win-browser-runtime\camoufox` → the `%LOCALAPPDATA%\camoufox` cache; `camoufoxPinId`,
  `loadCamoufoxProvenance`, `camoufoxMetaMatchesPin`), `src/shared/policy.mjs` (optional
  `"engine": "camoufox" | "electron"`, fail-closed), `src/mcp/gateway.mjs` (`--browser` vs
  `--browser-electron`), `native/bridge.cpp` (`--mcp`, `--browser` and `--setup-camoufox` run
  `app\mcp.cjs`, `app\companion-camoufox.cjs` and `app\setup.cjs` with `ELECTRON_RUN_AS_NODE=1`;
  `--browser-electron` runs `app\companion.cjs` as Electron main),
  `src/companion/camoufox-main.mjs`.
- Runtime setup: `src/setup/camoufox.mjs` `setupCamoufox` (`validateDownloadUrl`,
  `verifyZipEntries`, `downloadAndVerifyZip`, `verifyInstalledCamoufox`), `src/setup/main.mjs`
  (`bridge.exe --setup-camoufox` arguments), `scripts/setup-camoufox.mjs`; default destination
  `src/shared/paths.mjs` `defaultCamoufoxEngineDir`. Linux uses the x86_64 asset in
  `platformAssets`, the executable `camoufox`, and the XDG data home for a per-user install.
- Juggler and Firefox RDP: `C/juggler.mjs` (`CamoufoxProcess` with Windows `-wait-for-browser`,
  `chunkCamouEnv` for `CAMOU_CONFIG_*` and `CAMOU_PREFS_*`, `defaultCamouConfig`,
  `defaultCamouPrefs`, an ephemeral loopback RDP port; `JugglerTransport`) and `C/rdp.mjs`
  (`FirefoxRdpTransport`, `FirefoxRdpClient`: `watchTargets({ targetType: 'frame' })` only so
  dedicated workers never pause, `watchResources` for `network-event`, `console-message` and
  `stylesheet`, `eagerRead`, `pageEvaluate`, `inspectNode`, `getNetworkHeaders`,
  `getNetworkPostData`, `getNetworkResponseBody`).
- Perception and DevTools: `C/driver.mjs` `CamoufoxFrameDriver` (isolated
  worlds, `INPUT_BINDING` `__wbTrustedInput`, per-parent iframe owner resolution with
  `#ownerCache`, `DOM_PATH_EXPRESSION`, `pointFor`, `hitChain`, `armGuard`, `evaluateUser` routing
  `world:'page'` through RDP `pageEvaluate`, `handleDialog`); `src/browser/devtools/camoufox-recorder.mjs`
  (`recordJuggler`, `recordWebSocket` with the HTTP 101 merge, `recordRdp` filtering
  worker and service-worker rows with `innerWindowId === null` and indexing by `resourceId`,
  `rdpActorForEnrichment`, `enrichRdp`), `src/browser/devtools/recorder.mjs` `wsFrames`; `src/browser/devtools/protocol.mjs` (`mapJugglerCause`
  with the `ws-handshake` cause, `jugglerTimings`); `src/browser/devtools/reads.mjs`
  `responseBody`. `C/observation.mjs` `devtoolsRead` lazily enriches RDP evidence.
- `C/pages.mjs` `onJugglerMessage`, `#registerPage` and `#createPage` handle early messages and
  buffered attaches. `#createPage` attaches the available RDP watcher before first navigation.
  Runtimes and contexts live in `C/profiles.mjs` (R7, R21). Point validation is `C/actions.mjs`
  `#validatePoint` using `C/png.mjs` `pngClipMatchesTile` and `TILE`.
- Presentation and runner sandbox: `C/presentation.mjs` (`CamoufoxPresentation`,
  `ChromeToolbarClient` mounting `#wb-agent-nav-bar` once through parent-chrome RDP and syncing
  over token-authenticated `127.0.0.1` SSE plus action POST); `C/runner-sandbox.mjs`
  `createCamoufoxRunnerSandboxFactory` (single-use headless Camoufox with `defaultCamouPrefs`
  `hardenedRunner` (WebRTC and prefetch off, no RDP), dead proxy `127.0.0.1:9`, abort-all request
  interception, CSP `default-src 'none'`, nonce-checked bridge, clean bootstrap context reset).
- Packaging and notices: `scripts/build.mjs`, `scripts/build-native.mjs`, `scripts/package.mjs`
  (`licenses/camoufox/`), `scripts/install-local.mjs`, `third_party/camoufox/provenance.json`,
  `third_party/camoufox/NOTICE.md`, the `THIRD_PARTY_NOTICES.md` Camoufox section.
- Keep: `contracts.md` Authority and isolation, Browser sessions, Observation and input, DevTools
  reads, Script runner, Handoff state machine, Native requests and permissions, and D31; never
  call `watchTargets('worker')`, never inject DOM chrome into Camoufox windows, never drop the
  Electron engine for WebHID/WebUSB.

## R23 Analysis exports

- Contract and startup: `src/shared/analysis/contract.mjs` (`analysisSchema`, `electronAnalysisSchema`, `catalog`,
  `analysisCapabilities`, `validateAnalysisArgs`, `ANALYSIS_LIMITS`). Read and freeze the
  registration setting with `src/shared/paths.mjs` `analysisEnabled` in `src/mcp/main.mjs`.
  Update `src/mcp/tool.mjs` (`connectionInstructions`, `analysisTool`, `analysisResult`). Advertise
  the registered engine's branches and keep the full argument validator for typed refusals. Keep
  `browserTool` and `validateArgs` unchanged.
- Routing: `src/mcp/main.mjs` (`ListToolsRequestSchema` and `CallToolRequestSchema` handlers) and
  `src/mcp/gateway.mjs` `analyze` (cold companion and cancellation paths). Pass the tool identity
  through the authenticated `call` in `src/companion/server.mjs`. Keep the existing caller
  construction, channel stamp and `assertLive` abort. The selected engine's `host.mjs` routes
  `analyze` to `analysis.mjs` `HostAnalysis.analyze` outside `browse` argument validation.
- `HostAnalysis.analyze` passes `PageRegistry.owned` to the evidence services. Export admission
  uses the presentation gates of DevTools reads. Page and control events fence publication through
  `HostAnalysis.invalidateExport`. Connection close and revoke close the exporter.
  `DevToolsRecorder.exportSnapshot` projects the live ring; `exportBodyTarget` verifies record
  identity and privacy around `src/browser/devtools/reads.mjs` `responseBody`;
  `src/browser/devtools/evidence.mjs` `exportHttp` shapes HTTP evidence. Check complete JSON
  evidence before using `src/browser/common/redact.mjs` `maskCompleteJson`.
- Publication: `src/browser/analysis/export.mjs` `AnalysisExporter.export` with the module
  functions `project` and `publish` serializes the export projection to the versioned files and
  enforces the connection budget at publication. Derive the directory from
  `src/shared/paths.mjs` `connectionPaths` (`analysis`). Keep it inside the real-path upload
  protection (`src/shared/preferences.mjs` `isProtectedInternalPath`, called by
  `src/browser/common/host-common.mjs` `validateUploadFiles`). Test standard upload and
  file-picker `respond` through normal host entry points.
- Keep: `contracts.md` Authority and isolation, Browser sessions, DevTools reads and Analysis
  exports. Cover C11 with the fixtures in `testing.md` Analysis tests. Update the opt-in
  instructions in both shipped READMEs.

## R24 Camoufox investigations

- Contract and routing: `src/shared/analysis/contract.mjs` (`analysisSchema`,
  `validateAnalysisArgs`, `analysisHelp`, `analysisCapabilities`, `assertAnalysisEngine`,
  `INVESTIGATION_LIMITS`), `src/mcp/gateway.mjs` `analyze`, `src/mcp/tool.mjs`
  `connectionInstructions`. Route through the R23 pipe and caller. Reject unsupported or cold
  investigation calls at the gateway. `C/analysis.mjs` `HostAnalysis.analyze` validates the
  operation again. Keep the R23 Electron export route usable.
- Evidence: `src/browser/devtools/recorder.mjs` (`DevToolsRecorder` recording, privacy gates,
  `exportBodyTarget`, `investigationSnapshot`), `src/browser/devtools/evidence.mjs`
  (`firefoxStack`, `firefoxPosition`, `requestJson`, `textExcerpt`),
  `src/browser/devtools/reads.mjs` `generatedScriptBytes`, and `C/driver.mjs` (frame, navigation
  and context events). Extend the recorder projection and keep the raw engine identity private.
  Share body admission and redaction (`redactInvestigationText`). Keep console and network
  rendering in `browse` unchanged, including fields, cursors and masking.
  Resolve `networkId` or `networkIds` in the owned tab's recorder using the same HTTP eligibility
  as a full snapshot, then return the corresponding frozen IDs from `Investigation.capture`.
- `C/pages.mjs` `#registerPage` and `closePageRecord` invalidate evidence on navigation, dialog
  and tab close. `C/control.mjs` `devtoolsMode` handles privacy changes. `C/analysis.mjs`
  `HostAnalysis.invalidate`, `revoke` and `close` delegate to the evidence services.
  `src/browser/analysis/investigation.mjs` `Investigation` owns snapshot storage, queries and
  comparisons under `contracts.md` Analysis, Investigations.
- Sources: `src/browser/analysis/source-maps.mjs` `resolveOperatorMap` and
  `src/browser/common/operator-files.mjs` `readOperatorFile`. Validate the relation to observed
  generated bytes and operator build assets before exposing original positions. Reuse
  `src/browser/common/redact.mjs` for output text. A result without trusted source evidence keeps
  its generated position.
- Publication: `src/browser/analysis/export.mjs` `AnalysisExporter` (`export`, `invalidate`,
  `close`) projects selected snapshot evidence through the R23 atomic `publish`. Fence publication
  with snapshot validity and test agreement between the report index and the records returned
  over MCP.
- Keep: document the investigation workflow in both shipped READMEs; cover AC28–AC31 as in
  `testing.md` Analysis tests.

## R29 External capture, archives and shared reports

Keep both native launcher dispatch paths in agreement with the standalone entry points. In `report-main.mjs`, validate the bind address, public origin and TLS identity before listening. Keep authority separate from the bind address in `reportServer`. Both report transports use the same fresh library grants and sealed report verification. Use the packaged incident fixture to verify the published report, transport and per-user rights.

For capture, keep the socket address separate from the HTTP authority in `reverse-options.mjs` and `reverseHttpServer`. Only the configured upstream can receive a request. Validate the listener Host and browser Origin before forwarding and retain the upstream hostname for TLS verification and HAR projection. Exercise the configured proxy with both browsers and an independent HTTP client through the packaged command.

For selected entity storage, validate literal routes in `readReverseOptions` and require ZIP output before listening in `capture/main.mjs`. Check the entire byte-bounded response header block for end-to-end approval. `CaptureEntities` retains complete bytes within the direction cap, and `CaptureHar` applies the session budget only to exchanges that retire before shutdown. Keep body data out of stdout and `importHar`. Verify reopening with the separate archive command and importing only metadata through MCP.

## R28 Masked traffic inspection

Freeze `inspectionRegistration` at startup and keep the conditional descriptor in `browserTool` aligned with `validInspection` at both validation sites. Both engine adapters derive source evidence and display projections after recorder admission. Keep `inspection-source.mjs` private to the recorder path. Revalidate every completion-time capture and on-demand result before use. Extend `inspectEntity` and `decodeMessage` with bounded complete formats. `inspectTraffic` checks caller, control and recorder identity around each asynchronous read and before publishing a search or pair. Keep the default header/body projection, report rules and runner API separate from the opt-in descriptor. See `contracts.md` DevTools reads.

For WebSocket events, gate creation and every update before `SocketFrames.append`. CDP lookup binds the attachment and request ID. Retire live CDP sockets on detach or attachment replacement. Keep opt-in CDP sockets outside the HTTP report ring. Retain directional projections and comparison evidence off the transcript. Verify decoded sizes and source provenance on both pinned engines before changing the representation.

For HTTP headers, `CdpHeaderChains` counts the extra events announced by the redirect and response events for the current attachment. Update the admitted entries after validating the complete chain. Firefox RDP matches the channel ID, method and URL digest and uses the current watcher epoch. Revalidate the recorder token and caller after awaiting the actor. Keep captured text out of the projections and use `inspectNetworkHeaders` to verify the raw field boundaries against the structured fields before using order.

For Electron HTTP bodies, `FrameDriver` supplies the attachment-scoped passive stream command. `CdpBodyStreams` admits a bounded stream after response headers, validates the buffered prefix and data events, and publishes private evidence after successful completion and a recorder identity check. Keep discarded streams in the active count until the engine ends them or the attachment retires. `inspectTraffic` uses the completed stream as a comparison source and keeps the ordinary decoded-text projection.

For schema inspection, both page registries await `InspectionSchemas.ready` before the first navigation. Match the engine URL and method after recorder admission. Carry the response association by weak reference and require the observed MIME before calling `projectProtobuf`. Validate nested wire boundaries before reflection. Apply masks to all declared field names and aliases, and keep the schema projection separate from private byte evidence and reports.

## R27 Fixture traffic

Keep `fixtureEndpoint`, the gateway and `FixtureTraffic.execute` in agreement on the registered endpoint and the caller. Exercise `cancelPageInterception` against the pinned engine whenever a protocol or lifecycle change affects Stop. For response breakpoints, confirm the original response is held before signalling, and release the held channel on every retirement path. Keep HEAD permission on the original GET in `CamoufoxRecorder` and check it in `DevToolsRecorder.assertFixtureSource`. Verify edits on the consenting channel in `editFixtureResponse`, preserve Firefox’s framing and recover edit receipts without a second dispatch. Project `modifiedBy` through the recorder, investigations and cases. See `contracts.md` Fixture traffic.

## R25 Incident cases

- Contract: `src/shared/analysis/contract.mjs` (`catalog`, `branches`, `CASE_LIMITS`,
  `isInvestigation`, `isReportRead`); the advertised schema merges branch properties and stays
  under 6000 bytes, while validation enforces each branch. Update `src/mcp/tool.mjs`
  `analysisTool` description and keep the server instructions.
- Recording: `src/browser/devtools/evidence.mjs` `correlationOf` through `mergeCorrelation` at the
  request and response sites in `src/browser/devtools/{cdp-recorder,camoufox-recorder}.mjs`; `src/browser/devtools/recorder.mjs`
  (`#humanTransition`, `humanControlWindows`, `coverageTimes`, `investigationSnapshot` fields);
  `src/browser/devtools/reads.mjs` `responseBody` options `errorCodes` and `excerpt`
  (`errorCodesOf`, `textExcerpt`). Keep `browse` rows unchanged.
- Evidence: `src/browser/analysis/investigation.mjs` `Investigation` (`capture` with `retainFor`,
  `retain`, `release`, `access`, `stateOf`, `compare` with `crossPage`, `invalidate` detaching held
  snapshots) and `src/browser/analysis/cases.mjs` `Cases` (`caseOp`, `snapshot`, `attach`,
  `correlate`, `compare`, `reproduce`, `publication`, `onSnapshotDisposed`). Pure logic goes to
  `src/shared/analysis/compare.mjs`, `src/shared/analysis/case-logic.mjs` (`correlate`,
  `reproduce`) and `src/shared/analysis/case-report.mjs` (`sealReport`, `verifyReport`) so the
  gateway and the verifier recompute the same results.
- Routing: `C/analysis.mjs` `HostAnalysis.analyze`; `src/mcp/gateway.mjs` `analyze` (report reads through
  `readReport`, `openReport` and `verifyReport`; cold `case open`);
  `src/browser/analysis/export.mjs` `AnalysisExporter.publishCase`.
- Response previews and pages: `src/shared/analysis/result-view.mjs`, called by
  `Cases` and the gateway report reads. Apply it to responses after retaining full derived records.
- Keep: `contracts.md` Analysis (Exports, Investigations, Cases). Record every
  new evidence kind with `source` and `layer`, and every derived result with `algorithm`,
  `inputs` and `references`, so `verifyReport` can recompute it.

## R26 Move or split a module

The companion entries `src/companion/main.mjs` and `src/companion/camoufox-main.mjs` import
their engine hosts. A moved host entry updates those imports and the corresponding
replacement hook in `tests/companion/termination.test.mjs` where applicable.
