# Change map

Owns: per Edit table ID, the symbol-level edit order, the rules to keep and extra steps
(finders, measurements).
Not here: which files, tests and docs a request touches (`AGENTS.md` Edit table), module
roles (`architecture.md` Module map), test procedures (`testing.md`).
Update when: a symbol named here is renamed, moved or removed, or a request gains a step or
a rule to keep.

`E` = `src/browser/electron/`, `C` = `src/browser/camoufox/`, as in the `AGENTS.md` Edit
table. "Both hosts" means `E/host.mjs` and `C/host.mjs`. R11, R15, R16 and R20 have no
steps here.

## R1 `browse` action or argument

- Edit, in order: `src/shared/contract.mjs` (`fields`, `inputActions`, `keys`, `validateArgs`)
  → `src/mcp/tool.mjs` (`browserTool` `inputSchema` property and description; `JSON_ACTIONS`
  when the result is structured data rather than a page) → `E/host.mjs` (`#execute` for
  immediate actions; `#run`, `#validate` and `#perform` for lane work) and `C/host.mjs`
  (`#execute`; `#run`, `#readLane`, `#validateTarget` and `#perform`). In both hosts call
  `markSent` right before dispatch and return page results through `#present`.
- Then update the per-engine `browserTool` digests in `tests/shared/contract.test.mjs`.
- Keep: `contracts.md` Observation and input and Result vocabulary (`isError`). Every mutating
  action belongs in `inputActions`. Both hosts implement every action in
  `src/shared/contract.mjs` `actions`.

## R2 Toolbar, window chrome, labels, languages

- Trusted elevation: `src/browser/common/automation-mode.mjs` `AutomationMode.elevateByPerson`.
- Shared labels: `src/shared/ui-strings.mjs` `CONTROL_STRINGS` (a new locale adds its key here)
  and `controlStrings`.
- Electron: `E/presentation.mjs` `STRINGS` (maps `CONTROL_STRINGS`; locale selection in the
  `PagePresentation` constructor), `toolbarHTML` and `shieldHTML` (markup, CSS, icons, the amber
  `#elevated` revert button, shield styling), `#state` (what each mode shows, including
  `elevated`), `#isElevated`, `#toolbarAction` (accepted actions and mode guards, including
  `revert-standard`), `TOOLBAR_HEIGHT`. `E/toolbar-preload.cjs` (`render`, `send`); action names
  match `#toolbarAction`. `E/pages.mjs` `#registerPage` `humanActions`,
  `#setAutomationModeFromToolbar`, `#revertToStandard`. Native menu: `E/consent.mjs`
  `installPageMenu` (including `revert-standard`).
- Camoufox: `C/presentation.mjs` `toolbarLabels`, `formatPausedStatus`, `ALLOWED_BAR_ACTIONS`,
  `buildChromeToolbarBootstrap` (idempotent per token), `ChromeToolbarClient` (`sync`, `flash`, `#ensureMounted` retry until a positive mount count),
  `CamoufoxPresentation.barEntry`. `C/control.mjs` `syncControlBar`, `onControlBarAction`,
  `triggerControlBarAction`, `#elevateByPerson`, `#revertToStandard`.
- Keep: chrome CSP and no navigation in chrome; the toolbar never resumes by itself; address bar
  and history only in native handoff; one-way `revert-standard` lowers the entire connection
  synchronously without clearing Stop or native handoff; no DOM chrome inside Camoufox pages
  (D31).

## R3 Handoff, Stop, resume, fail-closed

- Electron: `E/presentation.mjs` (`beginDrain`, `enterNative`, `beginReturn`, `finishReturn`,
  `failClosed`, `shieldKeyboard`, `shieldMouse`, `nativeKeyboard`, `nativeMouse`, frame event
  handlers); `E/control.mjs`, `E/pages.mjs` (`pause`, `handoff`, `resume`, `owned`); `E/permissions.mjs`
  `admits` (requests during native handoff).
- Camoufox: `C/presentation.mjs` `CamoufoxPresentation` (`beginDrain`, `enterNative`,
  `beginReturn`, `finishReturn`, `failReturn`, `pauseInAutomation`, `failClosed`); `C/control.mjs`, `C/pages.mjs`
  (`pause`, `#handoff`, `#resume`, `owned`, `onControlBarAction`).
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
  Frame composition: `src/browser/perception/model.mjs` `composeModel`. Ref lifetime:
  `src/browser/perception/refs.mjs` `RefRegistry` and the hosts' `#perceive` and `#liveRef`
  (`lookupLiveRef`, `retirePerceivedRefs` in `src/browser/common/host-common.mjs`). Text,
  budgets, diff and find: `src/browser/perception/render.mjs`. Settle bounds:
  `src/browser/common/settle.mjs` `SETTLE_BOUNDS`. Signals: `src/browser/common/signals.mjs`
  (`SignalQueue`, `formatSignal`) and the hosts' `#signal` and `#drainSignals`
  (`drainPageSignals`).
- Electron: `E/frames.mjs` `FrameDriver` (walker installation and `FRAME_CAP`, `#rebuild`
  per-frame degradation, `snapshot`, `quiet`, `describe`, `resolveObject`, `inView`, `prepare`,
  `pointFor` with `#ownersStable`, `toRoot`, `hitChain`, `armGuard`, `sensitivePresent`,
  `privatize`, `inputReady`, `presented`, target and worker attach, `INPUT_BINDING`);
  `E/observation.mjs`, `E/actions.mjs`, `E/pages.mjs`, `E/control.mjs` (`read`, `perceive`, `present`, `#screenshot`, `validate`, `#validatePoint`,
  `#perform`, `#arm`, `#afterDispatch`, `assertNoSensitive`, `signal`, `#beginPrivate`).
- Camoufox: `C/driver.mjs` `CamoufoxFrameDriver` (R22); `C/observation.mjs`, `C/actions.mjs`, `C/pages.mjs`, `C/control.mjs` (`readLane`, `perceive`,
  `present`, `#screenshot`, `#validateTarget`, `#validatePoint`, `#perform`, `#arm`,
  `assertNoSensitive`, `signal`, `#beginPrivate`).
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

- Dialogs: `E/dialogs.mjs` `BrowserDialogs` (Electron-pinned adapter, D5); `E/pages.mjs`
  `nativeDialog`, `#humanDialog` and the `handle_dialog` branch of `#execute`; `E/frames.mjs`
  `Page.javascriptDialog*` events. Camoufox: `C/pages.mjs` `#nativeDialog` and the
  `handle_dialog` branch of `#execute`; `C/driver.mjs` `handleDialog`.
- Uploads: `E/pages.mjs` `#nativeFilePicker`, `validateFiles`, upload in `#perform`;
  `E/frames.mjs` `Page.fileChooserOpened`; `C/pages.mjs` `#nativeFilePicker`, `validateFiles`.
  Both hosts validate through `src/browser/common/host-common.mjs` `validateUploadFiles`.
- Downloads: `E/profiles.mjs` `#newProfile` (`will-download`); `C/profiles.mjs` `withProfileRuntime`
  (`downloadOptions`) and `#onJugglerMessage` (`Browser.downloadCreated`,
  `Browser.downloadFinished`). Request registry: `src/browser/common/requests.mjs`
  `BrowserRequests`.
- Capabilities: each host's `status()` through `src/shared/policy.mjs` `electronCapabilities`
  and `camoufoxCapabilities`.
- Keep: refs are not approvals; a dispatched dialog response is never repeated
  (`DIALOG_UNCERTAIN`); uploads take local drive-letter regular files only, resolved to their real
  path, with network and device paths refused before any filesystem call and internal data files
  refused after resolution (`validateUploadFiles`).

## R6 Device or web permissions, delegation policy

- Edit: `E/permissions.mjs` `BrowserPermissions` (`install` handlers, `choose` chooser flow,
  `#delegatedDevice` delegated selection, `admits`); `E/permission-broker.mjs` `PermissionBroker`
  (ledger rules); `src/shared/policy.mjs` (`supported`, `BrowserPolicy` schema including optional
  `automationMode` and `engine`) with `browser-policy.json`; `src/shared/paths.mjs`
  `automationMode` (`WB_AUTOMATION_MODE`); `src/shared/preferences.mjs`
  (`resolveAutomationMode`, `saveUserPreferences`); `E/consent.mjs` `ConsentSurface` and
  `native/consent.cpp` (manual OS consent); `E/host.mjs` `status()` capabilities,
  `#revertToStandard`, the `SENSITIVE_INPUT_REFUSED` check. Camoufox grants: `C/host.mjs`
  `grantPermission`, `#replayPermissionGrants`.
- Keep: `requirements.md` C4, C5, C6 and `contracts.md` Authority and isolation, Observation and
  input, Native requests and permissions.

## R7 Profiles, data directories, connection lifetime

- Edit: `E/profiles.mjs` `profile`, `#newProfile`; `C/profiles.mjs` `#defaultProfile`,
  `#bindPersistentProfile`, `withProfileRuntime`, `#retireIdleProfile`, `#closeProfileSession`;
  `src/shared/paths.mjs` (`pluginData`, `connectionPaths`, `persistentProfilesEnabled`);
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
  `src/companion/camoufox-main.mjs`; both hosts' `#run` (25 s action bound);
  `native/bridge.cpp` (kill-on-close Job, D28).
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
  `DevToolsRecorder.attach` and `record`.
- A new regex on page text: cut the input first (`redactClip`), keep it linear, and add the input
  to the 64 KiB adversarial test in `tests/browser/devtools.test.mjs`.
- Privacy: page windows follow the page mode; `profile.devtoolsPrivacy` (`E/pages.mjs`
  `#registerPage`) covers service and shared workers. Mode transitions reach both hosts'
  `#devtoolsMode`.
- Reads: `src/browser/devtools/reads.mjs` (`pageRead`, `responseBody`, `generatedScriptBytes`,
  `performanceSnapshot`, `selectElement`, `inspectNode`, `INSPECT_ELEMENT`) → `E/observation.mjs`
  (`devtoolsRead`, `#inspect`, routing in `#execute` and `#run`). Keep the host interface narrow;
  formatting stays in `src/browser/devtools/`.
- Electron CDP plumbing: `E/frames.mjs` (`#record` at the start of `enable` and after worker
  release, `devtoolsFlush`, `onMessage` forwarding and console-store discard, worker `Runtime`
  events as records only, `#trackPageWorld`, `pageContext`, `devtoolsCommand`,
  `evaluateUser(world)`). Camoufox plumbing: R22.
- Arguments: R1 (`src/shared/contract.mjs` `fields`, `devtoolsActions`, `validateArgs`;
  `src/mcp/tool.mjs`). Keep schema growth to one-line descriptions.
- Human DevTools: `E/consent.mjs` `installPageMenu` (`open-devtools` item); `E/control.mjs`
  (`openDevTools` with `devtoolsOpening`, `#closeDevTools` from `#devtoolsMode` and `#resume`,
  the `devtools-opened` guard, frame `closed`).
- Result signals: `DevToolsRecorder.since(cursor)` → `#drainSignals` (counts only, through
  `drainPageSignals`). Dialog-first refusals: `#dialogFirst` (`buildDialogFirst`).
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
- Host: `E/host.mjs` `#runScript` (routing, final `#run` observe-after); `C/host.mjs` the `run`
  branch of `#execute` (`runScript` with `createSandbox`). Arguments through R1
  (`src/shared/contract.mjs` `fields.run`; `src/mcp/tool.mjs` `script`, `timeoutMs`).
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
- Electron storage and lifecycle: `E/profiles.mjs`, `E/pages.mjs`, `E/host.mjs` `#newProfile`, `profile`, `#selectedSession`,
  `#sessionInfo`, `#disposeSession`, `assertSessionCreation`, `createPage`, `#registerPage`,
  `#execute`, `close`. Preserve the default `session.fromPath` and its existing directory.
  Temporary profiles use unique non-persistent partitions; popups inherit the exact profile.
- Camoufox storage and lifecycle: `C/profiles.mjs`, `C/pages.mjs` `#newProfile`, `#defaultProfile`,
  `#bindPersistentProfile`, `selectedSession`, `#sessionInfo`, `assertSessionMutationAllowed`,
  `#closeProfileSession`, `#createPage`, `#registerPage`; one Juggler `BrowserContext` per session;
  named persistent profiles lock through `src/shared/profile-lock.mjs` (D32).
- Close fences the profile synchronously, closes its pages, cancels its downloads, clears session
  data, auth, caches and connections in bounded stages and reports every failure. Re-check
  profile and caller state after startup awaits. Never reuse a retired id or partition, or reset
  the connection permission ledger.
- Attribution: `E/host.mjs` `execute` attaches `sessionId` and `sessionName` to page and DevTools
  results; `src/mcp/tool.mjs` `statusLine` prints them. R2 for toolbar state, preload and
  window-title labels.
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
  `src/shared/paths.mjs` `defaultCamoufoxEngineDir`.
- Juggler and Firefox RDP: `C/juggler.mjs` (`CamoufoxProcess` with Windows `-wait-for-browser`,
  `chunkCamouEnv` for `CAMOU_CONFIG_*` and `CAMOU_PREFS_*`, `defaultCamouConfig`,
  `defaultCamouPrefs`, an ephemeral loopback RDP port; `JugglerTransport`) and `C/rdp.mjs`
  (`FirefoxRdpTransport`, `FirefoxRdpClient`: `watchTargets({ targetType: 'frame' })` only so
  dedicated workers never pause, `watchResources` for `network-event`, `console-message` and
  `stylesheet`, `eagerRead`, `pageEvaluate`, `inspectNode`, `getNetworkHeaders`,
  `getNetworkPostData`, `getNetworkResponseBody`).
- Perception, actions, DevTools and sessions: `C/driver.mjs` `CamoufoxFrameDriver` (isolated
  worlds, `INPUT_BINDING` `__wbTrustedInput`, per-parent iframe owner resolution with
  `#ownerCache`, `DOM_PATH_EXPRESSION`, `pointFor`, `hitChain`, `armGuard`, `evaluateUser` routing
  `world:'page'` through RDP `pageEvaluate`, `handleDialog`); `src/browser/devtools/recorder.mjs`
  (`recordJuggler`, `recordWebSocket` with the HTTP 101 merge, `wsFrames`, `recordRdp` filtering
  worker and service-worker rows with `innerWindowId === null` and indexing by `resourceId`,
  `rdpActorForEnrichment`, `enrichRdp`); `src/browser/devtools/protocol.mjs` (`mapJugglerCause`
  with the `ws-handshake` cause, `jugglerTimings`); `src/browser/devtools/reads.mjs`
  `responseBody`; `C/host.mjs` `CamoufoxHost` (early Juggler message buffering in `earlyMessages`
  and `bufferedAttaches`, the default profile at `profiles\camoufox`, the point tile check
  `pngClipMatchesTile` from `C/png.mjs` with `TILE`, lazy RDP enrichment, one `BrowserContext` per
  session).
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

- Contract and startup: `src/shared/analysis/contract.mjs` (`analysisSchema`, `catalog`,
  `analysisCapabilities`, `validateAnalysisArgs`, `ANALYSIS_LIMITS`). Read and freeze the
  registration setting with `src/shared/paths.mjs` `analysisEnabled` in `src/mcp/main.mjs`.
  Update `src/mcp/tool.mjs` (`connectionInstructions`, `analysisTool`, `analysisResult`). Keep
  `browserTool` and `validateArgs` unchanged.
- Routing: `src/mcp/main.mjs` (`ListToolsRequestSchema` and `CallToolRequestSchema` handlers) and
  `src/mcp/gateway.mjs` `analyze` (cold companion and cancellation paths). Pass the tool identity
  through the authenticated `call` in `src/companion/server.mjs`. Keep the existing caller
  construction, channel stamp and `assertLive` abort. Dispatch to the selected engine's host
  `analyze` outside `browse` argument validation.
- Admission and snapshot: both hosts' `analyze` reuse `#owned` and the presentation state used by
  DevTools reads, and the presentation invalidation paths for Stop, handoff, close and revoke.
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
  investigation calls at the gateway and validate the operation again at the host. Keep the R23
  Electron export route usable.
- Evidence: `src/browser/devtools/recorder.mjs` (`DevToolsRecorder` recording, privacy gates,
  `exportBodyTarget`, `investigationSnapshot`), `src/browser/devtools/evidence.mjs`
  (`firefoxStack`, `firefoxPosition`, `requestJson`, `textExcerpt`),
  `src/browser/devtools/reads.mjs` `generatedScriptBytes`, and `C/driver.mjs` (frame, navigation
  and context events). Extend the recorder projection and keep the raw engine identity private.
  Share body admission and redaction (`redactInvestigationText`). Keep console and network
  rendering in `browse` unchanged, including fields, cursors and masking.
- Lifecycle: `C/pages.mjs`, `C/control.mjs`, `C/host.mjs` (`owned`, `devtoolsMode`, `navigatePage`, `closePageRecord`,
  `invalidate`, `#revoke`) and `src/browser/analysis/investigation.mjs` `Investigation`
  (connection-scoped snapshot storage, typed query and comparisons under the evidence and
  lifetime rules in `contracts.md` Analysis, Investigations).
- Sources: `src/browser/analysis/source-maps.mjs` `resolveOperatorMap` and
  `src/browser/analysis/operator-files.mjs` `readOperatorFile`. Validate the relation to observed
  generated bytes and operator build assets before exposing original positions. Reuse
  `src/browser/common/redact.mjs` for output text. A result without trusted source evidence keeps
  its generated position.
- Publication: `src/browser/analysis/export.mjs` `AnalysisExporter` (`export`, `invalidate`,
  `close`) projects selected snapshot evidence through the R23 atomic `publish`. Fence publication
  with snapshot validity and test agreement between the report index and the records returned
  over MCP.
- Keep: document the investigation workflow in both shipped READMEs; cover AC28–AC31 as in
  `testing.md` Analysis tests.

## R25 Incident cases

- Contract: `src/shared/analysis/contract.mjs` (`catalog`, `branches`, `CASE_LIMITS`,
  `isInvestigation`, `isReportRead`); the advertised schema merges branch properties and stays
  under 6000 bytes, while validation enforces each branch. Update `src/mcp/tool.mjs`
  `analysisTool` description and keep the server instructions.
- Recording: `src/browser/devtools/evidence.mjs` `correlationOf` through `mergeCorrelation` at the
  recorder's request and response sites; `src/browser/devtools/recorder.mjs`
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
- Routing: `C/host.mjs` `analyze`; `src/mcp/gateway.mjs` `analyze` (report reads through
  `readReport`, `openReport` and `verifyReport`; cold `case open`);
  `src/browser/analysis/export.mjs` `AnalysisExporter.publishCase`.
- Keep: `contracts.md` Analysis (Exports, Investigations, Cases). Record every
  new evidence kind with `source` and `layer`, and every derived result with `algorithm`,
  `inputs` and `references`, so `verifyReport` can recompute it.

## R26 Move or split a module

Keep host entry points stable for companion imports and test hooks. Move state with its owner and run the owning engine fixtures after each split. Find host services in the engine tables in `architecture.md` Module map.
