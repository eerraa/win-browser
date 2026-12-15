# Architecture

Owns: processes, call path, source layout, module map, import direction, Electron hooks,
engine facts, page model, window composition, data layout and package layout.
Not here: rules (`contracts.md`), where a request lands (`AGENTS.md` Edit table,
`change-map.md`), build and package steps (`build-release.md`).
Update when: a process, entry point, module, named symbol, Electron hook, engine fact, data
path or package path is added, moved, renamed or removed.

## Processes

```text
MCP host (any standard MCP stdio host)
└─ MCP (stdio)  bin/bridge.exe --mcp              → runtime/electron.exe app/mcp.cjs                ELECTRON_RUN_AS_NODE=1
     ├─ gateway (default Camoufox)
     │          bin/bridge.exe --browser          → runtime/electron.exe app/companion-camoufox.cjs ELECTRON_RUN_AS_NODE=1
     │             └─ camoufox.exe (-juggler-pipe -silent -wait-for-browser --start-debugger-server <ephemeral-port>)
     │                  └─ #nav-bar Agent Control toolbar (confirmed parent-chrome RDP bootstrap, retried until confirmed; SSE state + action POST on token-authenticated 127.0.0.1 HTTP)
     └─ gateway (WB_ENGINE=electron, for WebHID/WebUSB)
                bin/bridge.exe --browser-electron → runtime/electron.exe app/companion.cjs          Electron main
                   ⇅ local IPC (Windows named pipe or POSIX socket), newline JSON (RpcPeer), one authenticated role "gateway"
CLI setup       bin/bridge.exe --setup-camoufox   → runtime/electron.exe app/setup.cjs              ELECTRON_RUN_AS_NODE=1
```

- Authority (`src/shared/paths.mjs` `authorityMode`): plain MCP stdio connection authority only. `WB_DATA_DIR` (absolute) is required; `WB_AUTHORITY` may be unset, empty or `connection`; `hook` and unknown values fail closed.
- `native/bridge.cpp` resolves the package root from the final path of its own executable (junctions resolved, so a process tree never loads files of a later install), clears `NODE_OPTIONS` and `NODE_PATH`, and creates the child inside its kill-on-close Job (`PROC_THREAD_ATTRIBUTE_JOB_LIST`, D28).
- One live companion per MCP server process, spawned on the first operational call of each browser generation. Channel: fresh UUID passed as `WB_CHANNEL`; key: 32 random bytes (base64url) passed as `WB_IPC_KEY` and kept in process memory. Ready line `WB_READY <channel>` on stdout within 20 s.
- Pipe: `\\.\pipe\independent-browser-<sha256(data\0channel)[:32]>`.

## Call path

1. The agent calls `browse` (static schema, `required: ['action']`, no `_channel` or `_lease`).
2. `src/mcp/main.mjs` refuses a supplied `_lease` (`INVALID_ARGUMENT`), answers `status` through `gateway.status()` (cold before the companion starts) and forwards other calls to `gateway.execute(args, signal)`.
3. `src/mcp/gateway.mjs` answers cold `list_profiles` without a companion, otherwise starts the companion once, stamps its own `_channel` (D26) and sends `call{args}` over the PSK-authenticated `gateway` pipe (120 s timeout).
4. `src/companion/server.mjs` validates the channel, strips `_channel`/`_lease`, builds a per-call caller `{sessionId: CONNECTION_CALLER, callId, signal, assertLive}` on the connection-scoped `AbortController` and calls `host.execute`.
5. `BrowserHost.execute` (`src/browser/electron/host.mjs`) or `CamoufoxHost.execute`
   (`src/browser/camoufox/host.mjs`) validates with `validateArgs` and routes through `#execute`.
   - `PageActions.run` (`actions.mjs`) handles lane work with a per-tab `FenceQueue` and a 25 s
     bound. Input runs target preparation and guarded dispatch before settle. Reads and settled
     actions use `PageObservation.perceive` and `present` (`observation.mjs`) when a view is needed.
   - `PageObservation.devtoolsRead` serves console, network and performance outside the lane.
     `inspect` uses `PageObservation.read` (Electron) or `readLane` (Camoufox) in the lane.
   - `HostScripts.runScript` (`scripts.mjs`) passes the engine's sandbox and final-view callback
     to `src/browser/runner/run.mjs` `runScript`. `RunnerBridge` (`bridge.mjs`) dispatches ops
     through the host's `execute` under the run caller (`keepSignals`).
6. `toolResult` (`src/mcp/tool.mjs`) renders page results as text (`statusLine` + body), attaches a screenshot only on request, keeps `JSON_ACTIONS` as JSON and sets `isError`.

Analysis (`analyze`, opt-in by `WB_ANALYSIS=1`):

| Path | Flow |
| --- | --- |
| Local fixture (R27) | `fixtureEndpoint` reads the registration URL. `gateway.traffic` routes a live caller to `FixtureTraffic.execute`. `fixture-replay.mjs` consumes an eligible public record and attributes the new isolated browser fetch (optional en/ko Accept-Language) to its source by method and one-use marker. The recorder retains the original response’s HEAD permission for source eligibility. `PageRegistry.onJugglerMessage` attaches `modifiedBy` at dispatch. `cancelPageInterception` cancels the pinned Juggler page’s pending map and disables it in one Firefox parent event-loop turn using the existing RDP connection. `watchFixtureResponse` follows the selected Juggler request’s current channel across its internal redirect. At `http-on-examine-response` it compares channel identity before reading fixture consent. `FixtureTraffic.response` confirms suspension before signalling the tab. On explicit resolution `editFixtureResponse` applies approved fields to that channel. A traceable stream listener consumes the original bytes and delivers the UTF-8 replacement on successful completion. Firefox keeps the original Content-Length. The Firefox timer and host cleanup release the same hold. Snapshots preserve original status and omit body-derived server evidence when a fixture edit could have changed those bytes. A per-target receipt identifies the request and channel edit disposition when the host checks again after a lost acknowledgement. The toolbar return path in `AutomationControl` waits for cleanup of retired rules in its profile. `throttleFixtureDownload` attaches Firefox’s `NetworkThrottleManager` to the selected channel; a watcher-level rate would also affect unrelated URLs. |
| External HTTP reverse proxy (R29) | Both native launchers route `--reverse-http`, `--local-http-proxy`, `--reverse-https` and `--reverse-app` to `app/capture.cjs` in Node mode. `reverse-options.mjs` validates listener, upstream and optional archive route parameters. `main.mjs` owns listener and socket shutdown. `reverseHttpServer` streams each accepted HTTP/1 exchange to the fixed upstream address and verifies the configured HTTPS identity. Completion metadata goes to stdout. `CaptureEntities` stages bounded entity bytes for matching exchanges and checks upstream approval. `CaptureHar` projects outcomes and includes approved, complete entities within its archive budget. ZIP output passes the in-memory HAR through `sealSessionBytes`. `publishNewFile` creates the destination on clean shutdown |
| Shared reports (R25, R29) | `--serve-reports` serves the person-managed `analysis-library` on IPv4 loopback. `--serve-reports-https` takes a bind IP, public origin and TLS identity from the operator. Both launchers route to `report-main.mjs`. `reportServer` checks HTTP authority and access on each read, verifies the sealed files with `verifyReport` and projects the granted summary or evidence |
| Local encrypted sessions (R29) | `--archive` starts `src/capture/archive-main.mjs` in Node mode. `sessionFile` stores the exact operator file as one AES-256 ZIP member or authenticates it before publishing the restored bytes through a new hard link |
| SAZ evidence export (R23) | `AnalysisExporter.export` feeds the projected HAR to `exportSaz` and writes the resulting bytes in the same staged bundle, with the same source checks and size limit |
| SAZ evidence import (R25) | `Cases.attach` selects a slug through `readOperatorFile`. `importSaz` streams archived HTTP messages into a bounded start-line reader and gives the case projected HTTP metadata per archive session. Original archive bytes are hashed before admission |
| Handoff HTTP metadata (R3, R17) | `handoffHttpPolicy` freezes registration opt-in. Each `PageRegistry` supplies `handoffHttpMode` with control and toolbar state. `HandoffHttp` pairs main-session arrivals independently of the ordinary network recorder. Only unfiltered `DevToolsRecorder.networkRows` includes completed pairs after return |
| Masked traffic inspection (R28) | `inspectionRegistration` freezes the registration settings. Juggler `CamoufoxRecorder.recordJuggler` and CDP `CdpRecorder.record` admit events through the per-tab recorder before storing bounded projected headers and request data. Both hosts route `network.inspection` through `PageObservation.devtoolsRead` to `inspectTraffic`. The recorder mints and rechecks record tokens around completion-time captures and on-demand body reads. Tab-local entries own private comparison evidence by weak reference. The gateway returns projected records through `toolResult`. Reports branch at the recorder snapshot and retain their own allowlist |
| Export (R23) | `src/mcp/main.mjs` fixes `analysisEnabled` at startup. `gateway.analyze` serves discovery and cold metadata and forwards `call{tool:"analyze"}`. The hosts delegate to `HostAnalysis.analyze` (`analysis.mjs`), which passes `PageRegistry.owned` checks to `AnalysisExporter.export` outside the lane. The exporter reads `DevToolsRecorder.exportSnapshot` and wraps bounded body reads in `exportBodyTarget`. Page and control events call `HostAnalysis.invalidateExport` to fence publication |
| Investigation (R24, Camoufox) | The gateway refuses cold or unsupported calls. Camoufox `HostAnalysis.analyze` routes capture through `Cases.snapshot` and queries through `Investigation.read`. `DevToolsRecorder.investigationSnapshot` projects admitted records. `resolveOperatorMap` reads the map named by the decoded script digest. `Investigation.selection` supplies selected evidence to `AnalysisExporter.export` with a membership and privacy guard |
| Case (R25, Camoufox) | Investigation snapshots copy the latest eligible Camoufox sockets through `src/browser/devtools/socket-evidence.mjs` (`socketEvidence`, `socketView`). Camoufox Juggler and RDP project cookie attributes from separate response header rows before headers are collapsed. Camoufox `HostAnalysis.analyze` routes case requests to `Cases`, which retains and reads snapshots through `Investigation.retain` and `access`. `report {op:"publish"}` → `AnalysisExporter.publishCase` → `sealReport`. The gateway answers `report verify`/`open` and `get {reportId}` from `src/shared/analysis/case-report.mjs`, cold and on Electron |

- Teardown: MCP stdin EOF → `server.close` → `gateway.close` → `shutdown` → companion exits; profiles stay. Closing the last page window never ends the companion (`window-all-closed` in `src/companion/main.mjs`; Camoufox respawns on the next `open`, AC18).
- Revoke: companion `terminate` aborts the connection caller signal and exits; the gateway waits up to 8 s and reports `processTeardownConfirmed`.
- Recovery: the Camoufox launcher writes `WB_TREE_EXITED` on its private stdout after its Windows Job or Linux supervisor reaps the process tree. The gateway checks the old generation and permit before `recover` rotates its authenticated pipe and prepares a fresh companion. The protected permit is removed synchronously before a control boundary takes effect. Camoufox uses disjoint ranges for tab, session, element and screenshot handles. Browser-only loss is contained by `ProfileSessions.#runtimeDisconnected`.

## Source layout

| Folder | Holds | Imports |
| --- | --- | --- |
| `src/mcp/` | MCP stdio server, `browse`/`analyze` schemas, result text, gateway | `shared/` only, so the MCP bundle carries no engine code |
| `src/companion/` | named-pipe RPC server and one entry per engine | `browser/`, `shared/` |
| `src/browser/electron/` | Electron host modules, CDP frames, window presentation, permissions, dialogs, consent, runner sandbox, preloads | `electron`, every `browser/` folder except `camoufox/` |
| `src/browser/camoufox/` | Camoufox host modules, Juggler and RDP drivers, `#nav-bar` toolbar, runner sandbox; pure Node | every `browser/` folder except `electron/` |
| `src/browser/common/` | engine-neutral host helpers, automation mode, lanes, settle, signals, native requests, redaction, guarded operator files | `shared/`; `host-common.mjs` and `signals.mjs` also `perception/render.mjs` |
| `src/browser/perception/` | walker source and the pure text projection | `common/redact.mjs` only |
| `src/browser/devtools/` | CDP and Camoufox recording adapters, shared records and DevTools reads | `common/`, `shared/` |
| `src/browser/analysis/` | `analyze` exports, investigations, cases, source maps | `common/`, `devtools/`, `shared/` |
| `src/browser/runner/` | `run` script API, op bridge and run loop; sandbox injected by the engine | `shared/` |
| `src/shared/` | modules used by more than one process; no Electron | nothing outside `shared/` |
| `src/shared/analysis/` | `analyze` contract, comparisons, correlation, report sealing | `shared/` |
| `src/setup/` | Camoufox runtime installer | `shared/` |

`electron/` and `camoufox/` never import each other. `common/redact.mjs` and `perception/*` have no protocol, DOM or Electron imports. Nothing under `src/` imports `build/`.

## Module map

### `src/mcp/`, `src/companion/`, `src/setup/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `src/mcp/main.mjs` | MCP stdio server; env validation fail-closed; `browse`, opt-in `analyze`; `_lease` refusal; error envelope; EOF shutdown | `main` |
| `src/mcp/tool.mjs` | static `browse` schema with Camoufox-only `recover`, result shaping, status line, engine-tuned server instructions | `browserTool`, `connectionInstructions`, `CONNECTION_INSTRUCTIONS`, `toolResult`, `errorResult`, `statusLine` |
| `src/mcp/gateway.mjs` | owns the companion: frozen policy and preference snapshot, cold `status`/`list_profiles`, shared startup, process diagnostics, one PSK pipe per generation, explicit recovery for new calls, revoke confirmation, cold report reads | `createGateway`, `CONNECTION_CALLER` |
| `src/companion/server.mjs` | named-pipe RPC server, constant-time key check, one `gateway` role, per-call caller, teardown; Electron-free | `createCompanionServer`, `CONNECTION_CALLER`, `normalizePrefsSnapshot` |
| `src/companion/camoufox-main.mjs` | default Camoufox companion entry (`ELECTRON_RUN_AS_NODE=1`) | — |
| `src/companion/main.mjs` | Electron companion entry and lifecycle hooks | — |
| `src/setup/camoufox.mjs` | Camoufox download, verification and extraction: HTTPS allowlist, streamed size and SHA-256 against `provenance.json`, platform-specific executable and ZIP entry checks (Windows system tar, Linux Info-ZIP unzip), atomic staging rename, idempotent reuse | `setupCamoufox`, `validateDownloadUrl`, `verifyZipEntries`, `downloadAndVerifyZip`, `verifyInstalledCamoufox` |
| `src/setup/main.mjs` | CLI entry bundled as `app/setup.cjs` | — |

### Engine host modules

The paths below exist under both `src/browser/electron/` and `src/browser/camoufox/`.

| Path | Class | Role |
| --- | --- | --- |
| `host.mjs` | `BrowserHost` (Electron), `CamoufoxHost` | Assembles connection services, dispatches `browse` and `analyze`, coordinates revocation and close |
| `profiles.mjs` | `ProfileSessions` | Owns profile and session state. Electron binds Chromium sessions and clears temporary partitions. Camoufox also manages runtime startup, idle reclamation and profile locks |
| `control.mjs` | `AutomationControl` | Routes trusted toolbar actions, Stop, handoff and return. Extends the shared `AutomationMode` |
| `pages.mjs` | `PageRegistry` | Registers and looks up pages. Handles close, popups, protocol callbacks and per-page native requests |
| `actions.mjs` | `PageActions` | Runs the per-tab lane with target validation, guarded input and settlement. Camoufox creates bubbling `select` events with `ownerDocument.createEvent` because the walker world's `Event` constructor produces trusted events in Firefox 158 |
| `observation.mjs` | `PageObservation` | Composes page views, resolves refs, captures screenshots and serves DevTools reads |
| `scripts.mjs` | `HostScripts` | Admits script runs and supplies sandbox selection and final views |
| `analysis.mjs` | `HostAnalysis` | Routes exports on both engines and investigations and cases on Camoufox. Owns analysis service invalidation and close |

### `src/browser/electron/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `frames.mjs` | CDP attach, frame tree (at most `FRAME_CAP` frames; setup failures become unavailable frames), walker installation, per-frame snapshots, quiet probes outside the execution fence, targeting and hit chain, dispatch guard, sensitive checks, paint-holding wait, native mode with focus emulation, page-world contexts, DevTools event forwarding | `FrameDriver`: `snapshot`, `quiet`, `describe`, `inspectTarget`, `resolveObject`, `inView`, `pointFor`, `hitChain`, `armGuard`, `disarmGuard`, `sensitivePresent`, `privatize`, `inputReady`, `setNativeMode`, `evaluateUser`, `devtoolsCommand`, `devtoolsFlush`; `FRAME_CAP`, `INPUT_BINDING` |
| `cdp-execution.mjs` | CDP command fence: after a cancelled or timed-out command, later commands wait until the dispatch and any termination settle (derived, R13) | `createBrowserCdpExecution` |
| `presentation.mjs` | one window per page (toolbar, page view, shield), mode machine, toolbar IPC, en/ko strings, occlusion | `PagePresentation`, `TOOLBAR_HEIGHT`, `STRINGS` |
| `toolbar-preload.cjs` | toolbar controller in the toolbar's isolated preload world; shipped as `app/toolbar-preload.cjs` | — |
| `permissions.mjs` | Chromium permission and device handlers → broker, requests, consent; policy gating | `BrowserPermissions` |
| `permission-broker.mjs` | connection permission ledger: shared prompts, exact-scope reuse, terminal deny, revoke | `PermissionBroker` |
| `dialogs.mjs` | JS dialog adapter around `dialog.showMessageBox`, paired with CDP events | `BrowserDialogs`, `showManualMessageBox` |
| `consent.mjs` | `native-consent.exe` prompts and input-idle query, native page menu, Disconnect confirmation | `ConsentSurface`, `confirmDisconnectDialog`, `installPageMenu` |
| `runner-sandbox.mjs` | hidden sandboxed runner window, network-less partition, nonce-checked IPC | `createRunnerSandbox`, `routeOp`, `RUNNER_CHANNEL`, `BOOTSTRAP_URL` |
| `runner-preload.cjs` | exposes `__wbBridge.call` with the run's nonce; shipped as `app/runner-preload.cjs` | — |
| `user-agent.mjs` | removes the `IndependentWindowsBrowser/` and `Electron/` UA tokens | `configureBrowserIdentity` |

### `src/browser/camoufox/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `juggler.mjs` | NUL-delimited Juggler pipe transport and process lifecycle (`-wait-for-browser`, `CAMOU_CONFIG_*`, `CAMOU_PREFS_*`, ephemeral loopback RDP port) | `CamoufoxProcess`, `JugglerTransport`, `chunkCamouEnv`, `defaultCamouConfig`, `defaultCamouPrefs` |
| `driver.mjs` | frame driver over Juggler and RDP with the `FrameDriver` seam of `electron/frames.mjs`: isolated walker, eval and DevTools worlds, trusted-input binding, iframe owner mapping, per-frame snapshots, points, hit chain, dispatch guard, element inspection, performance, dialogs | `CamoufoxFrameDriver`, `FRAME_CAP`, `INPUT_BINDING` |
| `rdp.mjs` | local Firefox RDP client: `console` expressions, page-world evaluate, `inspect` rules and listeners, worker and service-worker network events, lazy headers and bodies, `chromeEval` for the toolbar | `FirefoxRdpTransport`, `FirefoxRdpClient` |
| `presentation.mjs` | handoff, Stop and return state machine, localized pause labels, per-process `#nav-bar` toolbar client (profile badge, trusted Elevate and Revert, nonce-verified one-shot mount, token-authenticated SSE and action POST) | `CamoufoxPresentation`, `ChromeToolbarClient`, `formatPausedStatus` |
| `runner-sandbox.mjs` | hardened headless Camoufox per `run`: WebRTC off, dead proxy, request abort-all, CSP `default-src 'none'`, nonce-checked bridge binding | `createCamoufoxRunnerSandboxFactory`, `CAMOUFOX_BOOTSTRAP_URL` |
| `png.mjs` | 8-bit RGB/RGBA PNG decoder and 32×32 tile comparator for point validation (D18) | `decodePngPixels`, `pngClipMatchesTile` |

### `src/browser/common/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `script-options.mjs` | Run caller, request ownership, deadline option and tab interruption state | `hostRunOptions` |
| `automation-mode.mjs` | Connection mode configuration and persisted trusted elevation | `AutomationMode` |
| `window-placement.mjs` | Bounded calls to the Windows placement helper for a known HWND and PID | `placeWindowBehind` |
| `host-common.mjs` | helpers and constants both hosts compose: caller checks, upload validation, signal draining, result presentation, ref lookup and retirement, waits, error tagging | `TILE`, `SHORT_SETTLE`, `NATIVE_REQUEST_ACK_GRACE_MS`, `MIN_POINT_OPACITY`, `MAX_SESSION_TABS`, `MAX_TEMPORARY_SESSIONS`, `RETURN_TIMEOUT_MS`, `canElevate`, `ownerPages`, `assertLiveCaller`, `validateUploadFiles`, `drainPageSignals`, `buildDialogFirst`, `buildPendingUncertain`, `buildUnobserved`, `lookupLiveRef`, `failStaleRef`, `resolveFrameRef`, `retirePerceivedRefs`, `presentModel`, `waitForCondition`, `tagNotDispatchedError`, `classifyRunError` |
| `queue.mjs` | per-key FIFO lane; abort settles the caller while the operation keeps fencing | `FenceQueue` |
| `settle.mjs` | bounded post-dispatch settle and navigation arming | `armNavigation`, `settle`, `SETTLE_BOUNDS` |
| `signals.mjs` | per-session signal queue and one-line formats | `SignalQueue`, `formatSignals` |
| `requests.mjs` | native request registry: `requestRef`/`optionRef`, 120 s TTL, withdraw | `BrowserRequests` |
| `operator-files.mjs` | guarded read of an operator file in a fixed data-root folder (regular file, no links, stable identity, size bound) | `readOperatorFile` |
| `redact.mjs` | bounded linear redaction of URLs, text, headers and bodies; no dependencies | `clip`, `redactClip`, `redactURL`, `redactText`, `redactHeaders`, `redactBody`, `maskCompleteJson`, `redactInvestigationText` |
| `actionability.mjs` | retries read-only preflight failures until a deadline (derived, R13) | `waitForBrowserActionable`, `BrowserActionabilityError` |

### `src/browser/perception/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `walker.mjs` | isolated-world walker source: per-frame snapshot with checkpoint, persistent element ids, rendered text, embedded-content names, sticky sensitivity and handoff privatization, label proxies, occlusion, quiet; describe/target/resolve/inView/hit helpers; dispatch guard; trusted-input listeners | `walkerInstallSource`, `describeExpression`, `targetPointExpression`, `resolveExpression`, `armGuardExpression`, `sensitivePresentExpression`, `privatizeExpression`, `hitExpression` |
| `semantics.mjs` | role, accessible-name and state helper sources the walker composes (derived, R13) | `ELEMENT_SEMANTICS` |
| `target-point.mjs` | stable-rect measurement and ref-to-point resolver behind `targetPointExpression` (derived, R13) | `BROWSER_STABLE_RECT`, `browserRefPointExpression` |
| `match.mjs` | `find` ranking (derived, R13) | `rankBrowserSemanticMatch` |
| `model.mjs` | frame snapshots → one root-coordinate model; hidden or unavailable frames degrade | `composeModel`, `subtree` |
| `refs.mjs` | connection-wide `e<n>` registry; retire on removal, rename, document or generation change | `RefRegistry`, `REF_PATTERN` |
| `render.mjs` | text projection: snapshot, diff, find, text, header; token budgets | `renderSnapshot`, `renderDiff`, `renderFind`, `renderText`, `renderHeader`, `BUDGETS` |

### `src/browser/devtools/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `recorder.mjs` | per-page bounded console, exception, log and network records for both engines, page and profile privacy windows, export and investigation projections | `DevToolsRecorder` (`attach`, `detach`, `boundary`, `record`, `recordJuggler`, `exportSnapshot`, `investigationSnapshot`) |
| `cdp-recorder.mjs` | CDP attach, replay cutoff, network buffer allocation, stylesheets and event ingestion | `CdpRecorder` (`attach`, `detach`, `record`, `attachmentId`, `isReplay`) |
| `cdp-header-chains.mjs` | bounded per-attachment HTTP extra events, redirect association and terminal updates of admitted records | `CdpHeaderChains` |
| `cdp-body-streams.mjs` | attachment-scoped passive response streams, byte completeness and private evidence | `CdpBodyStreams`, `streamedEntitySource` |
| `camoufox-recorder.mjs` | Juggler frame and document attribution, WebSocket events, Firefox RDP worker resources and enrichment | `CamoufoxRecorder` (`recordJuggler`, `recordWebSocket`, `recordRdp`, `rdpActorForEnrichment`, `enrichRdp`) |
| `limits.mjs` | buffer, row and size limits; row helpers | `DEVTOOLS_LIMITS`, `compact`, `sessionKey`, `firstLine` |
| `privacy.mjs` | wall-clock spans in which recording was not allowed; late events inside them are dropped | `PrivacyWindows` |
| `protocol.mjs` | CDP and Juggler normalization: enable commands, console levels and text, timings, remote values, initiators, request causes | `cdpTimings`, `jugglerTimings`, `consoleText`, `remoteValue`, `initiator`, `mapJugglerCause` |
| `evidence.mjs` | analysis evidence from HTTP records: export rows, correlation headers, OAuth and error codes, text excerpts, complete-JSON request bodies, Firefox stack positions, MIME helpers | `exportHttp`, `exportUrl`, `evidenceHeaders`, `correlationOf`, `mergeCorrelation`, `oauthOf`, `errorCodesOf`, `textExcerpt`, `requestJson`, `firefoxStack`, `firefoxPosition`, `safeMime`, `TEXT_MIME` |
| `inspection.mjs` | read, metadata-filtered search and verdict-first comparison across admitted recorder projections with post-await checks | `inspectTraffic`, `invalidateInspection` |
| `inspection-source.mjs` | private original samples, typed body fingerprints and per-header comparison | `entitySource`, `headerSource`, `compareSources`, `originalView` |
| `inspection-entity.mjs`, `message-codecs.mjs` | bounded headers, entity byte provenance, JSON source spans and framed message decoders | `inspectHeaders`, `inspectEntity`, `inspectRequest`, `inspectResponse`, `decodeMessage` |
| `inspection-schemas.mjs`, `protobuf-projection.mjs` | connection-owned descriptor registry, entry-bound response schema, Protobuf wire validation and masked projection | `InspectionSchemas`, `bindResponseSchema`, `responseSchema`, `projectProtobuf` |
| `header-evidence.mjs` | masked header projections and HTTP/1 ASCII block verification against structured fields | `inspectNetworkHeaders` |
| `socket-frames.mjs` | bounded message normalization, transcript metadata and off-transcript directional projections | `SocketFrames.append`, `inspectSocketMessage` |
| `query.mjs` | console and network row filters, inspection candidate filtering, collapse and paging | `parseFilter`, `matchesNetworkFilter`, `collapse`, `page` |
| `reads.mjs` | reads outside recording: response bodies, generated script bytes, side-effect-free page reads, performance, element selection and inspection | `responseBody`, `generatedScriptBytes`, `pageRead`, `performanceSnapshot`, `selectElement`, `inspectNode`, `INSPECT_ELEMENT` |

The inspection sources have different fidelity:

| Source | Request | Response or frame |
| --- | --- | --- |
| Juggler HTTP | Base64 POST data; header entries from the engine list | Base64 entity body; eviction and truncation flags |
| Electron CDP | Complete canonical base64 post-data entries in sequence prove byte provenance. Decoded post text needs a matching length and retains text provenance. Header association follows the announced extra events | Binary replies and verified response streams supply entity bytes. Ordinary text replies supply characters. Validated HTTP/1 header blocks supply order and source whitespace when the extra-event object confirms the fields |
| Firefox RDP HTTP | Exact channel ID, method and URL digest connect a Juggler record to a live RDP watcher actor. An ASCII request block may supply order and whitespace | `visitOriginalResponseHeaders` supplies original field rows. Firefox can reconstruct its response header block with combined values. The structured list supplies comparison evidence |
| Firefox RDP worker | Headers can be projected on enrichment. Missing recorded body evidence stays unavailable | Long-string reads require the complete substring and matching size; base64 data stays unavailable for inspection pending worker byte verification |
| WebSocket | Last admitted outgoing data message | Last admitted incoming data message. Both pinned engines expose binary messages as base64. Camoufox Juggler exposes text as byte-valued code units, then `SocketFrames` validates UTF-8. Electron CDP exposes decoded text. CDP binds socket IDs to the live debugger attachment and anchors monotonic event time to the handshake wall time when available |

### `src/browser/analysis/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `export.mjs` | masked HAR projection, selected evidence index, connection budget, atomic publication, case report publication | `AnalysisExporter` (`export`, `publishCase`, `invalidate`, `close`) |
| `investigation.mjs` | connection-owned snapshots, scoped queries, comparison, evidence projection, retention for cases | `Investigation` (`capture`, `read`, `selection`, `compare`, `retain`, `release`, `access`, `invalidate`, `close`) |
| `cases.mjs` | incident cases: held snapshots, page views, user reports, operator logs and scenarios, correlation, comparisons, reproduction, report assembly | `Cases` (`caseOp`, `snapshot`, `attach`, `correlate`, `compare`, `reproduce`, `get`, `publication`, `onSnapshotDisposed`) |
| `source-maps.mjs` | bounded resolution of recorded positions against matching operator source maps | `resolveOperatorMap`, `tracePositions`, `readOperatorMap` |

### `src/browser/runner/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `run.mjs` | one script run: compile check (`node:vm`, compile only), sandbox, bridge, deadline, Stop and handoff watch, report; Electron-free | `runScript`, `runnerSource`, `RUN_LIMITS` |
| `bridge.mjs` | op allowlist and argument shapes; one `execute` call per op; seal on uncertain; auto-wait | `RunnerBridge`, `validateOp`, `RUNNER_OPS`, `pauseStatus` |
| `api.mjs` | script-facing Playwright-like API serialized into the sandbox | `runnerApi`, `RUNNER_API_SOURCE` |

### `src/shared/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `contract.mjs` | `browse` action table, argument validation, keys, URL rules, error type | `actions`, `inputActions`, `keys`, `validateArgs`, `pageURL`, `addressURL`, `fail`, `BrowserHostError` |
| `paths.mjs` | authority, automation and engine modes, data root, connection directory, endpoint name (`local-endpoint.mjs` selects the transport and checks the socket directory), Camoufox binary resolution | `authorityMode`, `automationMode`, `engineMode`, `persistentProfilesEnabled`, `resolveCamoufox`, `camoufoxExecutable`, `pluginData`, `connectionPaths`, `validChannel` |
| `policy.mjs` | `browser-policy.json` load, validation and snapshot; engine capabilities and `list_profiles` metadata | `BrowserPolicy`, `ELECTRON_LIST_PROFILES`, `camoufoxCapabilities`, `electronCapabilities` |
| `preferences.mjs` | `<dataRoot>/user-preferences.json` atomic load and save; `automationMode` precedence `env > policy > user-preferences > standard`; protected data-root paths refused by uploads | `PREFERENCES_FILE`, `loadUserPreferences`, `saveUserPreferences`, `resolveAutomationMode`, `isProtectedInternalPath` |
| `profile-lock.mjs` | persistent profile discovery, canonical-path guards, serialized stale-lock recovery, token-verified `.lock` (also used cold by the gateway) | `DEFAULT_PROFILES`, `resolveOwnedProfileDir`, `acquireProfileLock`, `releaseProfileLock`, `inspectProfiles` |
| `lifecycle.mjs` | bounded, projected process events, protected recovery permit, Camoufox handle ranges | `recordLifecycle`, `recentLifecycle`, `fenceRecovery`, `browserHandleSequence` |
| `ui-strings.mjs` | en/ko toolbar and Disconnect strings for both engines | `CONTROL_STRINGS`, `controlStrings` |
| `rpc.mjs` | newline-JSON request, response, event and cancel; 16 MiB frames; 256 in flight | `RpcPeer` |
| `async.mjs` | abortable pause; timeout and signal bound | `pause`, `bounded` |
| `analysis/contract.mjs` | `analyze` validation, engine-specific schema and help, capabilities and limits | `analysisSchema`, `electronAnalysisSchema`, `validateAnalysisArgs`, `analysisHelp`, `analysisCapabilities`, `ANALYSIS_LIMITS`, `INVESTIGATION_LIMITS`, `CASE_LIMITS` |
| `analysis/compare.mjs` | record and snapshot comparison, redirect chains; shared by browser and verifier | `compareRecords`, `recordCompareInput`, `compareSnapshots`, `snapshotIndex`, `redirectPath` |
| `analysis/result-view.mjs` | response previews and pages for case and report indexes, search and derived records | `projectLists`, `projectMatches`, `projectAnalysisRecord`, `summarizeResult` |
| `analysis/case-logic.mjs` | correlation ledger and reproduction judgment | `correlate`, `reproduce`, `identifiersOf`, `recordIdentifiers` |
| `src/browser/analysis/har-import.mjs` | Projects an operator-supplied HTTP archive into case evidence with its original entry indexes | `importHar` |
| `analysis/case-report.mjs` | marked HTTP evidence, per-snapshot response-class counts, duration summaries and request waterfalls from selected network evidence, report sealing, verification, reading from the connection or `analysis-library`, summaries | `sealReport`, `verifyReport`, `readReport`, `openReport`, `reportRecord`, `canonical` |

### `native/`

| Path | Role | Key symbols |
| --- | --- | --- |
| `native/bridge-linux.c` | Linux x86_64 launcher resolves its executable through procfs. A session-isolated subreaper observes the launcher pidfd and reaps owned descendants, including children in new sessions, before normal exit. | `launch`, `supervise`, `drain` |
| `native/bridge.cpp` | launcher modes `--mcp`, `--browser`, `--browser-electron`, `--setup-camoufox`; final-path package root; child created in its Job | `wmain`, `packageRoot`, `quoteArg` |
| `native/consent.cpp` | Windows `UserConsentVerifier` helper (`--availability` or prompt) and `--input-idle` aggregate input state | — |

## Electron hooks

Files are under `src/browser/electron/`.

| Concern | Hook | File |
| --- | --- | --- |
| Page creation | `WebContentsView` with the caller's `session.fromPath(profiles/<hash>)` or an owned temporary `session.fromPartition` | `pages.mjs` `createPage` and `profiles.mjs` `profile` and `#newProfile` |
| Temporary session cleanup | `clearData`, `clearAuthCache`, `clearCodeCaches`, `clearHostResolverCache`, `closeAllConnections` after its contents are destroyed | `profiles.mjs` `#disposeSession` |
| Popups | `setWindowOpenHandler` → `createWindow` adopts Chromium's contents | `pages.mjs` `#registerPage` |
| Navigation guard | page `will-frame-navigate` → `pageURL`; chrome documents block all navigation | `pages.mjs`, `presentation.mjs` |
| Downloads | `will-download` → `downloads/<hash>/<uuid>-<name>` | `profiles.mjs` `#newProfile` |
| CDP | `webContents.debugger` 1.3: `Page.javascriptDialogOpening/Closed`, `Page.fileChooserOpened`, `Input.*`, `DOM.*`, `Runtime.*` | `frames.mjs` |
| CDP DevTools recording | page and iframe sessions at the start of `enable` (before `Runtime.enable`), workers after their startup release: `Network.enable` with the buffers in `DEVTOOLS_LIMITS`, `Log.enable`, `Performance.enable` (main), `Runtime.enable` (workers); `Runtime.discardConsoleEntries` every `DEVTOOLS_LIMITS.discardEvery` console events; one `Runtime.getIsolateId` round trip per session (`devtoolsFlush`) before a return | `frames.mjs` `#record`, `devtoolsFlush`, `onMessage`; `src/browser/devtools/cdp-recorder.mjs` |
| CDP DevTools reads | `Runtime.evaluate` (`throwOnSideEffect`), `Network.getResponseBody`, `Performance.getMetrics`, `Page.createIsolatedWorld`; `inspect`: `DOM.describeNode`, lazy `CSS.enable`, `DOM.getDocument`, `DOM.pushNodesByBackendIdsToFrontend`, `CSS.getMatchedStylesForNode`, `DOM.resolveNode`, `DOMDebugger.getEventListeners` | `src/browser/devtools/reads.mjs` through `FrameDriver.devtoolsCommand`/`send` |
| Human DevTools | `openDevTools({mode:'detach'})`, `closeDevTools`, `isDevToolsOpened`, `devtools-opened`, `devtools-closed` | `control.mjs` `openDevTools` and `#closeDevTools`, `pages.mjs` `#registerPage` |
| Permissions | `setPermissionCheckHandler`, `setPermissionRequestHandler`, `select-hid-device`, `select-usb-device`, `<kind>-device-removed`, `setDevicePermissionHandler(null)` | `permissions.mjs` |
| Refused APIs | `setDisplayMediaRequestHandler`, `select-serial-port`, `select-bluetooth-device` | `permissions.mjs`, `pages.mjs` |
| JS dialogs | wrapped `dialog.showMessageBox` | `dialogs.mjs` |
| Human input | shield and page `before-input-event`, `before-mouse-event` | `presentation.mjs` |
| Window state | frame `hide`, `minimize`, `show`, `restore`, `resize`; `render-process-gone` | `presentation.mjs`, `pages.mjs` |

## Engine facts

Non-obvious engine and protocol behavior the code depends on. Keep each fact when changing its symbol.

### Camoufox and Firefox

| Module | Symbol | Fact |
| --- | --- | --- |
| `src/browser/camoufox/juggler.mjs` | `chunkCamouEnv` | Camoufox config and prefs travel as `CAMOU_CONFIG_1..N` and `CAMOU_PREFS_1..N` chunks because a Windows environment value is size-capped. |
| `src/browser/camoufox/juggler.mjs` | `CamoufoxProcess` `launchNonce` (`WB_LAUNCH_NONCE`) | A per-launch nonce survives the `-wait-for-browser` launcher-to-browser handoff; the toolbar mount checks it to prove the browser is ours. |
| `src/browser/camoufox/rdp.mjs` | `FirefoxRdpClient` | Watch only `frame` targets: `watchTargets('worker')` pauses new dedicated workers. Parent-process `watchResources('network-event')` still reports worker and service-worker requests, with `innerWindowId: null`. |
| `src/browser/camoufox/rdp.mjs` | `FirefoxRdpClient.eagerRead` | Firefox eager evaluation returns `{type:'undefined'}` without an exception when it aborts on a side effect, so an `undefined` result is probed before it is reported. |
| `src/browser/electron/frames.mjs` | `FrameDriver.#initializeTarget` | CDP can send a worker script's request start to the parent and its loading finish to the worker session. Queue passive recording immediately after dispatching the startup release because waiting for its acknowledgement can lose the finish. The release acknowledgement still gates input and handoff. |
| `src/browser/camoufox/rdp.mjs` | `FirefoxRdpClient.chromeEval`, `chromeRead` | Closing a Firefox chrome window can retire the cached parent console actor. A protocol `noSuchActor` drops that actor from the cache. A read-only probe can reacquire it once. A mutating evaluation propagates the failure so cleanup or toolbar return can check the resulting state. |
| `src/browser/camoufox/rdp.mjs` | `FirefoxRdpClient.pageEvaluate` | Camoufox isolates Juggler `Runtime.evaluate` worlds from page globals, so `world:"page"` goes through the RDP console actor. |
| `src/browser/camoufox/pages.mjs` | `#createPage` | The RDP watcher attaches before the first navigation, otherwise worker network and eager console reads miss the first load. |
| `src/browser/devtools/protocol.mjs` | `consoleText` | Camoufox Juggler sends primitives as `{value}` without a `type`. Its JSON transport omits `value` for JavaScript `undefined`, leaving an empty remote object. |
| `src/browser/camoufox/profiles.mjs` | `#bindPersistentProfile` | The per-slug reservation and capacity check run synchronously before any `await`, so concurrent binds cannot race past the cap. |
| `src/browser/camoufox/profiles.mjs` | `#closeProfileSession` | A persistent profile's `.lock` is released only after the process exit is confirmed, because Firefox allows one process per profile. |
| `src/browser/camoufox/driver.mjs` | `CamoufoxFrameDriver` | Page-scoped Juggler events go to the recorder with an undefined session id, so main-frame records carry no `in` and child-frame records `in:'iframe'`, as on Electron. |
| `src/browser/camoufox/presentation.mjs` | Disconnect confirmation | Gecko's `confirmEx` always maps Escape and window close to `BUTTON_POS_1`; making it the default too means Enter, Escape and × cancel and only a click on Disconnect (button 0) revokes. |
| `src/browser/camoufox/presentation.mjs` | `buildChromeToolbarBootstrap`, `ChromeToolbarClient` | A window-independent privileged scope in parent chrome owns the event stream and retry timer. A repeated bootstrap reuses the same controller after a lost RDP reply. Closing a window removes its toolbar reference. The controller keeps the latest state for surviving and newly opened windows. |
| `src/browser/camoufox/runner-sandbox.mjs` | `createCamoufoxRunnerSandboxFactory` | At most one unused spare process waits, loaded only with the bootstrap URL; a run consumes it and a new spare starts. Firefox may suppress `load` on `data:` URLs, so readiness is the bootstrap commit plus the main context. |
| `tests/live/fixture-traffic.test.mjs` | `Network.setRequestInterception` | On the pinned engine, disabling interception on a page resumes all its intercepted requests. An explicit abort before disable cancels the identified request. `protocol.domains.Network.methods` in the runtime has request interception, fulfil, resume, abort, extra request headers and response-body retrieval. The response notification has no continuation token. The bundled Firefox WebDriver BiDi `network.provideResponse` accepts a body only in `beforeRequestSent`; response body reads in Juggler return recorded bytes. Firefox DevTools `NetworkObserver` checks local-file overrides at `http-on-before-connect`, before a server response exists. |
| `src/browser/devtools/camoufox-recorder.mjs` | `recordJuggler` | Juggler emits `NS_ERROR_DOM_NETWORK_ERR` when it closes a keepalive 2xx beacon after a successful response. |
| `src/browser/devtools/camoufox-recorder.mjs` | `recordJuggler` | Juggler reports worker errors as frame-only `uncaughtError` events; the owner frame is not the emitting document. Network and navigation events arrive in either order; only a commit with the same id resolves a pending document. |
| `src/browser/devtools/camoufox-recorder.mjs` | `recordRdp` | Frame requests (non-null `innerWindowId`) come from Juggler with `requestId` equal to `String(resourceId)`; RDP worker records are deduplicated against them. |
| `src/browser/devtools/protocol.mjs` | `jugglerTimings` | Firefox channel timestamps are absolute microseconds; zero marks an unavailable endpoint even when the other endpoint is set. |
| `src/browser/devtools/evidence.mjs` | `firefoxStack` | `SavedFrame.formatStack` positions are one-based UTF-16; Juggler `ScriptLocation` is zero-based. |
| `src/browser/devtools/reads.mjs` | `generatedScriptBytes`, `responseBody` | Juggler `ResponseStorage` returns content-decoded bytes as base64 or marks the entry evicted; it does no charset decoding. |
| `src/browser/camoufox/profiles.mjs` | `withProfileRuntime` | `coord.activeOps++` and `#cancelProfileIdle` run before the first await, because an idle retirement queued in between would retire the runtime the caller is about to use. |
| `src/browser/camoufox/profiles.mjs` | `#replayPermissionGrants` | `Browser.grantPermissions` grants live only in the running Camoufox process, so a woken or AC18-respawned runtime replays the `allow` grants of the same owner and profile that policy still permits. |
| `src/browser/camoufox/juggler.mjs` | `CamoufoxProcess.start` | `MOZ_DISABLE_SAFE_MODE_KEY=1` is set because a Shift key held in another app while Camoufox launches otherwise opens Firefox Safe Mode. |
| `src/browser/camoufox/juggler.mjs` | `CamoufoxProcess.start` | `CAMOU_CONFIG_1` is always set, hardened runner included, because without it Camoufox runs its full fallback probe in the parent and first content process (+3.2 s cold boot). |
| `src/browser/camoufox/rdp.mjs` | `FirefoxRdpClient#onEvent` | An `evaluationResult` can arrive in the same TCP chunk as its `evaluateJSAsync` reply, before the waiter is registered, so unmatched results are buffered by `resultID` (`#earlyEvalResults`). |

### Electron and Chromium

| Module | Symbol | Fact |
| --- | --- | --- |
| `src/browser/electron/frames.mjs` | `inputReady` | Paint holding: Chromium defers a newly committed local root's commits until first contentful paint (at most 500 ms) and drops input meanwhile while still acknowledging it; an iframe may be its own local root. |
| `src/browser/common/host-common.mjs` | `paintHoldingExpression` | The paint-holding wait ends on a real `first-contentful-paint` from `PerformanceObserver`, which page script cannot forge, capped after `responseStart`. |
| `src/browser/electron/frames.mjs` | `presented` | A visible view's new document has no copyable surface until it presents a frame; two animation frames prove one. |
| `src/browser/electron/frames.mjs` | auto-attach filter | Only known target kinds are admitted; an excluded worker would stay paused with no session to release it. |
| `src/browser/electron/frames.mjs` | descendant probes | Chromium can tear down grandchild targets on a cross-origin main-frame navigation without `Target.detachedFromTarget`; a probe sent at the moment of detachment can lose its reply, so one follow-up probe runs after teardown. |
| `src/browser/electron/frames.mjs` | `toRoot` | `DOM.getBoxModel` is relative to the CDP target root, not the parent document; the parent's target-root content box is inverted before composing points. |
| `src/browser/electron/frames.mjs` | `INPUT_BINDING` | The input binding exists only in contexts named after the walker world (`Runtime.addBinding` `executionContextName`), so page scripts cannot call it. |
| `src/browser/electron/cdp-execution.mjs` | `createBrowserCdpExecution` | Chromium never answers a command in flight on a detached child target until the page is destroyed, so detach settles those commands. A script held by an open dialog is terminated only when the dialog is answered. |
| `src/browser/devtools/cdp-recorder.mjs` | `record` | Chromium keeps one `requestId` per redirect chain and replaces its response data, so an earlier hop's body is never served. `Runtime.enable` and `Log.enable` replay entries of a target that ran before attach; replays are cut off. |
| `src/browser/devtools/evidence.mjs` | `requestJson` | Chromium reports upload elements; file-backed elements carry no bytes, so such a body never counts as complete JSON. |
| `src/browser/devtools/reads.mjs` | `pageRead` | V8 `throwOnSideEffect` is best effort, not a boundary; an evaluation past its timeout ends with the protocol error `Execution was terminated`, not `exceptionDetails`. One object group per read keeps a concurrent read's objects alive. |
| `src/browser/electron/actions.mjs` | `#perform` scroll | A synthetic wheel targets whatever is under the point and its acknowledgement races layout, so scroll moves the verified overflow container directly. |
| `src/browser/electron/actions.mjs` | `#perform` keys | A key that produces a character is sent as `keyDown`, so Chromium also inserts the character (forms submit, textareas break lines); other keys are `rawKeyDown`. |
| `src/browser/electron/pages.mjs` | `#registerPage` popups | `createWindow` keeps Chromium's opener, session and POST navigation; the adopted view's initial document is never replaced. |
| `src/browser/electron/permissions.mjs` | `BrowserPermissions` | Devices are never custom-granted because that callback does not identify the frame; Chromium's chooser callback keeps the per-origin grant. HID removal supplies `{frame, device}`, USB removal `(device, webContents)`. |
| `src/browser/electron/presentation.mjs` | occlusion switch | `CalculateNativeWinOcclusion` must be disabled before `app.ready`, the only time the switch applies. |
| `src/browser/electron/dialogs.mjs` | `BrowserDialogs` | The real dialog close event, not the message-box promise, is the cleanup fence; cancellation or timeout cannot release it. |
| `src/browser/electron/user-agent.mjs` | `configureBrowserIdentity` | Runs after `app.setName` and before any session or WebContents exists, or the tokens stay in the user agent. |
| `src/browser/devtools/reads.mjs` | `inspectNode` | Page event listeners belong to the main world, so the node is resolved there (`DOM.resolveNode` without a context) for `DOMDebugger.getEventListeners`, not in an isolated world. |
| `src/browser/devtools/recorder.mjs` | `#live` | CDP requestIds are browser-wide: an OOPIF document or worker script request starts on its parent's session and ends on its own, so entries key by requestId alone and a re-report stays one row. |
| `src/browser/electron/cdp-execution.mjs` | `sendCdp` | While the page awaits a dialog answer (`awaitingDialog`), an interrupt sends no `Runtime.terminateExecution`: V8 would kill the script right after `handle_dialog`, losing the reported value. |
| `src/browser/electron/consent.mjs` | `ConsentSurface.prompt` | Approval needs a Windows UserConsentVerifier `verified` result and a passing `revalidate()` afterward; a message-box click, web input or a late result for a stale descriptor never approves. |
| `src/browser/electron/frames.mjs` | `#rebuild` | `Page.createIsolatedWorld` with an existing `worldName` returns that document's existing context, so an unchanged contextId on the same session means the same document and keeps its `documentId`. |
| `src/browser/electron/frames.mjs` | `evaluate` | `Runtime.evaluate` never sets `userGesture:true`, so walker and agent evaluations never gain user activation and browser activation requirements stay intact. |
| `src/browser/electron/frames.mjs` | `send` | `mouseReleased` and `keyUp` go straight to `debugger.sendCommand`, outside the execution fence and the aborted actor signal, so a held press is still released after Stop; the lane awaits that reply. |
| `src/browser/electron/host.mjs` | `#execute` (`handle_dialog`) | `handle_dialog` answers outside the tab's `FenceQueue` lane, because the lane is parked on the input or evaluation that the dialog blocks and would never admit it. |
| `src/browser/electron/pages.mjs` | `#guestPreferences` | `focusOnNavigation:false` keeps a navigation from moving OS keyboard focus into the shielded page view. |
| `src/browser/electron/presentation.mjs` | `PagePresentation` | CDP key dispatch emits no page `before-input-event` while CDP mouse dispatch does emit `before-mouse-event`, so only page keyboard events fail closed outside native-handoff. |
| `src/browser/electron/presentation.mjs` | `PagePresentation.close` | WebContentsViews are not destroyed with their BrowserWindow, so `close()` closes the shield and page webContents itself to release both renderers. |
| `src/browser/electron/runner-sandbox.mjs` | `createRunnerSandbox` (`destroy`) | Runs share one partition and can share a renderer process, so `destroy` calls `forcefullyCrashRenderer` only when no other live run uses that OS process, then destroys the window. |

### Engine-neutral

| Module | Symbol | Fact |
| --- | --- | --- |
| `src/browser/perception/walker.mjs`, `src/browser/perception/match.mjs`, `src/browser/runner/api.mjs` | `walkerInstallSource`, `rankBrowserSemanticMatch`, `runnerApi` | These are serialized with `Function.prototype.toString` into pages or the sandbox, so they must not close over module scope. |
| `src/browser/perception/walker.mjs` | local ids | Local ids restart in every document and encode role and name; an id means nothing without its `documentId`. |
| `src/browser/common/redact.mjs` | patterns | Every pattern runs on page text cut to a bounded length and is linear (no nested or overlapping quantifiers), so page content cannot stall the host. |
| `src/browser/common/settle.mjs` | `settle` | Readiness counts only after the latest navigation start, and a navigation the action starts late is awaited, so the old document is never observed as the new one. |
| `src/browser/analysis/source-maps.mjs` | `tracePositions` | Source map deltas may move backwards; each requested UTF-16 position keeps the greatest-lower-bound mapping on its generated line. |

### Rule mechanisms

Where the code enforces `contracts.md` rules.

| Module | Symbol | Fact |
| --- | --- | --- |
| `src/browser/electron/actions.mjs` | `#perform` | Input admission (`PageRegistry.owned` with `input`, `presentation.assertAutomation(generation)`) and `markSent` run inside the guarded CDP command just before it is sent. |
| `src/browser/perception/walker.mjs` | `armGuardExpression` | A press the dispatch guard catches on another element is released far outside the viewport so no click forms; stray keys and text are cancelled in the same turn. |
| `src/browser/perception/walker.mjs` | `isSensitive` | Flags `type=password`, `AUTOCOMPLETE_SECRET`, `SECRET` in name, id, `aria-label`, `placeholder` or label, numeric `inputmode` with `maxlength` ≤ 8, 4+ one-digit boxes, `-webkit-text-security`. |
| `src/browser/perception/walker.mjs` | `isSensitive` | Sensitivity is sticky per document in a `WeakSet`, so a show-password toggle keeps a field sensitive. |
| `src/browser/perception/walker.mjs` | `embeddedName` | An empty-named control takes, in tree order, its rendered embedded content's `aria-labelledby`, `aria-label`, `img` `alt`, an `svg`'s own `title`, then `title`. |
| `src/browser/perception/walker.mjs` | `renderedText` | Unrendered elements add no name text, except an `aria-labelledby` target, whose text nodes outside `script`, `style`, `template` and `noscript` count. |
| `src/browser/perception/walker.mjs` | `walkerInstallSource` | A checkbox, radio or file input hidden behind its label (opacity 0, tiny box, `display:none`) is emitted with the label's box; pointer input avoids nested interactive descendants. |
| `src/browser/perception/walker.mjs` | `walkerInstallSource` | Picker controls whose trusted `input`/`change` counts as page input: single-row `select`; `date`, `datetime-local`, `month`, `week`, `time`, `color`; inputs with a `datalist`. |
| `src/browser/perception/walker.mjs` | `walkerInstallSource` | Live regions that diffs always print: roles `alert`, `status`, `log`, `marquee` and `aria-live` containers. |
| `src/browser/camoufox/driver.mjs` | `INPUT_BINDING` | Trusted-input reports use Juggler `Page.addBinding` scoped by `worldName` to the walker world. |
| `src/browser/electron/frames.mjs` | `INPUT_CREDIT_MS` | Each dispatched `mousePressed`, `rawKeyDown` or character `keyDown` takes one input credit; every dispatched command also takes a value credit. |
| `src/browser/electron/frames.mjs` | `setNativeMode` | `Emulation.setFocusEmulationEnabled` is on in `automation` and off in `native-handoff`, on the page and every out-of-process iframe session. |
| `src/browser/electron/frames.mjs` | `#isSessionGoneError` | A child session retires only on Chromium session-gone errors; `setNativeMode` skips failed iframe targets, and live child startup fences are kept. |
| `src/browser/electron/frames.mjs` | iframe startup | An iframe target whose initialization failed stays paused at startup and never blocks the page. |
| `src/browser/electron/presentation.mjs` | `PagePresentation` | `showInactive` awaits `E/window-placement.mjs` `placeWindowBehind`. The Windows helper verifies the top-level HWND and PID. Hidden frames move to `HWND_BOTTOM` before Electron displays them. `native/consent.cpp` `placeBehind` reads the minimized frame’s saved placement and applies it with `SetWindowPlacement` and `SW_SHOWNOACTIVATE` under a temporary empty region. A direct `ShowWindow` can activate a previously focused Electron frame. The helper checks foreground ownership before lowering the frame and restoring its region. Visible, non-minimized frames keep their order. On Linux, Electron can report a visible frame while X11 still has it minimized. For minimized frames, `showInactive` calls `restore` and waits for the window manager to acknowledge restoration before reporting visibility. |
| `src/browser/camoufox/window-placement.mjs` | `enableBackgroundWindows`, `restoreBackgroundWindow` | A process-nonce-checked chrome observer runs before the first `Browser.newPage` in a headed Windows runtime. It gates chrome `window.focus()` on the native foreground HWND because Firefox startup and Juggler input call it after initial placement. It places each new browser chrome window at `HWND_BOTTOM` with `SWP_NOACTIVATE`, showing it if needed. A missing handle, failed focus guard, foreground activation or failed placement closes the new window. For `show`, the pinned Juggler's root frame ID is `mainframe-<browserId>`. Chrome looks up that exact browser ID to identify a minimized HWND for the shared native placement helper. The taskbar cue uses `win.getAttention()`. |
| `src/browser/electron/control.mjs` | `resume`, `handoff` | Retry after an `automation-mode` failure forces `driver.reconnect`; Take control on a wedged debugger calls `detachForRecovery` and sets `detachedWhilePrivate`. |
| `src/browser/electron/presentation.mjs` | `waitForRelease` | The release wait honors the drain abort signal, so Stop unblocks the tab lane at once. |
| `src/browser/electron/presentation.mjs` | `#suppressShieldTakeover` | In elevated automation, shield input is `preventDefault`ed and released through `#nativeRelease`, without held-shield controls or `unknownGesture`. |
| `native/consent.cpp` | `--input-idle` | Idle needs, before and after sampling, the exact foreground HWND and PID, the thread's `UOI_IO` input desktop, hook-control access, token integrity, equal UIAccess, unchanged last-input time. |
| `native/consent.cpp` | `--input-idle` | Physical state is the `GetAsyncKeyState` high bit for every key and mouse button: a guarded point-in-time poll, not an atomic all-key snapshot. |
| `src/browser/camoufox/presentation.mjs` | `ChromeToolbarClient` | The `#nav-bar` toolbar lives in parent chrome behind a 32-byte-token loopback endpoint; no DOM enters web content and `outerHeight - innerHeight` stays 0. |
| `src/browser/camoufox/rdp.mjs` | `FirefoxRdpClient.eagerRead` | `console` expressions run through RDP `evaluateJSAsync` with `eager:true` within `DEVTOOLS_LIMITS.evaluationMs`. |
| `src/browser/camoufox/rdp.mjs` | `FirefoxRdpClient.inspectNode` | `inspect` finds elements with walker `querySelector` (shadow roots via `children`), rules with `pageStyle.getApplied`, listeners with `getEventListenerInfo`. |
| `src/browser/devtools/camoufox-recorder.mjs` | `recordJuggler` | Camoufox rows carry redirect chains, `dnsMs`/`tcpMs`/`tlsMs`/`ttfbMs`, TLS, cache and Service Worker flags and bodies, and WebSocket handshakes merged onto the `websocket` entry. |
| `src/browser/devtools/evidence.mjs` | `errorCodesOf` | Error-code values are kept only as integers 0–99999 or `CODE_VALUE` tokens that start with a letter, so OTP-shaped values stay masked. |
| `src/browser/camoufox/runner-sandbox.mjs` | `BRIDGE_BINDING` | The runner bridge is a Juggler `Page.addBinding` removed from `globalThis` after capture and accepted only from the bootstrap document's main context. |
| `src/browser/camoufox/runner-sandbox.mjs` | `createCamoufoxRunnerSandboxFactory` | The dead proxy is `Browser.setContextProxy` to `127.0.0.1:9` with no bypass, beside request interception that aborts everything but the bootstrap. |
| `src/browser/camoufox/juggler.mjs` | `defaultCamouPrefs` | With `hardenedRunner`, prefs disable `media.peerconnection` and DNS prefetch for the runner process. |
| `src/browser/electron/runner-sandbox.mjs` | `RUNNER_PROXY` | The runner partition uses the fixed dead proxy `http://127.0.0.1:9` with `<-loopback>`, so preconnects and proxied WebRTC reach nothing. |
| `src/browser/runner/run.mjs` | `runnerSource` | The wrapper deletes `RTCPeerConnection` and related WebRTC constructors before the script runs; bootstrap pages set `x-dns-prefetch-control: off`. |
| `src/browser/runner/run.mjs` | `syntaxError` | The script is parsed by the dynamic-function parser as one async function body, then the wrapped program is compiled with `vm.Script`; nothing runs. |
| `src/browser/analysis/export.mjs` | `AnalysisExporter` | Bundles stage in `analysis/.partial-<id>/` and publish as `analysis/<id>/` (`exp_<uuid>`, `rpt_<uuid>`) by one same-directory rename. |
| `src/companion/server.mjs` | `createCompanionServer` | `hello` checks the channel, the 43-character base64url key in constant time and role `gateway`; a second gateway gets `Gateway already connected`. |
| `src/browser/common/settle.mjs` | `settle` | Settle polls requests the action started; text-only mutations never extend the structural quiet window. |
| `src/browser/common/host-common.mjs` | `SHORT_PROBE_ACTIONS` | `scroll`, `fill`, `type`, `select` and `upload` use a 20 ms navigation probe on both hosts, still catching late navigations across the quiet window. |

## Page model

| State | Owner and use |
| --- | --- |
| Connection | `host.mjs` holds `RefRegistry`, `SignalQueue` and the per-tab `FenceQueue`. The caller's authenticated `sessionId` owns pages and profiles |
| Browser session | `profiles.mjs` `ProfileSessions` caches the caller's default and maps `ctx<n>` to the owner, name, storage, lifecycle, downloads and profile DevTools privacy state |
| Page | `pages.mjs` `PageRegistry.#registerPage` allocates `t<n>` and binds the profile, presentation, frame driver and DevTools recorder. Electron adds the window and its views. Camoufox adds the runtime, Juggler session and target ids. Popups inherit the opener's profile. The registry applies the opener's pause or handoff when admitting a popup |
| Observation | `observation.mjs` `PageObservation` allocates `s<n>`. The record holds the latest `model`, the `base` for text diffs, `shot` for point validation and `cursor` for DevTools signals. `presentModel` (`src/browser/common/host-common.mjs`) advances the diff base and drains signals unless the caller carries `keepSignals` |
| Admission and return | `pages.mjs` `PageRegistry.owned` checks caller, page and input admission. `control.mjs` `AutomationControl` tracks `paused`, `privateSince`, return attempt and failure. `actions.mjs` `PageActions.run` records `actorGeneration` while the lane is active |
| Mode change | `AutomationControl.invalidate` clears `modelFresh` and fences analysis publication. Electron `#devtoolsMode` updates profile privacy and the DevTools menu and closes human DevTools outside handoff. Camoufox `devtoolsMode` updates profile privacy and RDP resource watching and fences investigations. Refs retire through perception or document and generation checks |

On Electron, `AutomationControl.resume` bounds a human return and leaves an unfinished lane
fenced. `PagePresentation.reconcileNativeControls` (`src/browser/electron/presentation.mjs`)
uses `ConsentSurface.inputIdle` (`src/browser/electron/consent.mjs`) to check tracked held controls
during a trusted return. A new input, mode, generation or cancellation makes the proof stale.

## Window composition

```text
BrowserWindow "frame"  default 1120×820; its own webContents is the toolbar (data: URL + toolbar-preload.cjs)
├─ page   WebContentsView  y = TOOLBAR_HEIGHT (44); owner's profile session
└─ shield WebContentsView  same bounds, transparent; visible except in native-handoff
```

- Chrome documents (toolbar, shield): private in-memory partition per window, CSP `default-src 'none'`, sandboxed.
- Script runner (`src/browser/electron/runner-sandbox.mjs`): a hidden, unfocusable `BrowserWindow` per run on a `data:` bootstrap page with `runner-preload.cjs`, shared in-memory partition `wb-runner` (every other request cancelled, dead fixed proxy, cleared after each run), CSP `default-src 'none'`; IPC `wb-runner:op (nonce, op, args)` handled by `routeOp`.
- IPC: toolbar → main `independent-browser:toolbar {action, value?, trusted?}`; main → toolbar `independent-browser:state` (url, secure, editable, canGoBack, canGoForward, loading, notice, chip, primary, returnAll, secondary, elevate, elevated, disconnect).
- Toolbar actions: `ready`, `back`, `forward`, `reload`, `stop-loading`, `navigate`, `take-control`, `resume`, `resume-all`, `resume-other`, `stop-automation`, `elevate` (`trusted:true`), `revert-standard`, `disconnect` (`trusted:true` and native `confirmDisconnectDialog`).
- Native menu (`consent.mjs` `installPageMenu`): Stop automation, Resume automation, Human handoff, Elevate automation (when unpinned and not reverted), Revert connection to standard mode (while elevated), Accept and Dismiss pending page dialog, Open DevTools (while the person has control), Revoke permissions and close connection (guarded by `confirmDisconnectDialog`).
- Locale: `app.getLocale()` starting with `ko` selects `STRINGS.ko`, otherwise `STRINGS.en`.
- Session label: `pages.mjs` `PageRegistry.#registerPage` passes `{id, name, temporary}` as `browserSession`; the toolbar renders `name (ctx<n>)` through `textContent` and the window title appends it, so page code cannot change it.

## Data layout

Root: `WB_DATA_DIR`, an absolute directory set by the MCP host registration (`src/shared/paths.mjs` `pluginData`).

| Path | Content | Lifetime |
| --- | --- | --- |
| `connections/<channel>/electron/` | Electron userData | kept |
| `user-preferences.json` | `{version:1, automationMode:"standard"\|"elevated"}`, the person's preference (read at startup below env and policy; written atomically by a trusted toolbar click or a direct edit; refused by uploads) | kept across restarts and upgrades |
| `profiles/camoufox-<slug>/`, `profiles/camoufox-<slug>.lock` | named persistent Camoufox profiles (`default`, `work`, `personal`, user slugs); the implicit default falls back to the per-connection `profiles/camoufox/` (`ephemeral-busy`) on a live conflict, explicit binds fail `PROFILE_IN_USE` | kept across restarts, upgrades and `close_session`; lock removed after process exit |
| `connections/<channel>/profiles/<sha256(callerId)>/` | default Electron profile | kept within its connection directory |
| `connections/<channel>/profiles/camoufox/` | Camoufox default when persistence is disabled or the persistent default is busy | kept within its connection directory |
| memory-only `independent-session-<uuid>` partition | temporary browser session storage (Electron) | cleared on session close or connection end |
| `connections/<channel>/downloads/<sha256(callerId)>/` | downloads for the Electron default or the ephemeral Camoufox default | kept |
| `connections/<channel>/downloads/<sha256(callerId + NUL + "profile:" + slug)>/` | downloads for a persistent Camoufox profile | kept |
| `connections/<channel>/downloads/<sha256(callerId + NUL + ctxId)>/` | temporary session downloads | kept; pending downloads cancelled on session close |
| `connections/<channel>/analysis/<exportId>/` | opt-in exports and case reports (`contracts.md` Analysis) | kept after connection end |
| `connections/<channel>/lifecycle/` | recovery permit and two bounded process journal segments, refused by uploads | journal kept after connection end |
| connection memory | masked investigation snapshots, mapped positions, cases and the snapshots they hold | bounded by `INVESTIGATION_LIMITS` and `CASE_LIMITS`; gone at connection end |
| `analysis-inbox/<slug>.jsonl`, `analysis-scenarios/<slug>.json` | operator server logs and reproduction scenarios | operator-managed, read-only to analysis, refused by uploads |
| `analysis-library/rpt_<uuid>/` | case reports a person copied to share with later connections | person-managed, read-only to analysis, refused by uploads |
| `analysis-sources/<sha256>.map` | operator source maps paired with recorded script digests | operator-managed, read-only to analysis |

## Package layout

Linux x86_64 candidates use `bin/bridge`, `runtime/electron`, the platform runtime pin and the shared app bundles. The Electron host accepts null native helper paths on Linux; consent verification denies and the idle query reports unknown. The Linux Electron launcher defaults to C.UTF-8 when the caller supplies no character locale; Chromium needs it for non-ASCII file selection. Linux file selection checks mount types and checks path components through O_PATH descriptors relative to a held parent directory descriptor so validation never opens device contents. Linux installs select the active version through a `current` symlink.

`npm run package` → `dist/win-browser-XXXXXX/win-browser/`:
`browser-policy.json`, `bin/bridge.exe`, `bin/native-consent.exe`, `runtime/` (Electron, the bundled Node and `WB_ENGINE=electron`), `app/{mcp,companion,companion-camoufox,setup}.cjs` with maps, `app/toolbar-preload.cjs`, `app/runner-preload.cjs`, `licenses/mixdog/` (`LICENSE`, `NOTICE.md`, `provenance.json`), `licenses/camoufox/` (`NOTICE.md`, `provenance.json`), `licenses/native/`, `licenses/npm/`, `licenses/npm-packages.json`, `sources/native/*.cpp`, `LICENSE`, `README.md`, `README.ko.md`, `THIRD_PARTY_NOTICES.md`.

Local install (`build-release.md` Local install): `<root>\win-browser\current` is a junction to `<root>\win-browser\versions\v<ver>\win-browser`; the pinned Camoufox runtime is stored once under `<root>\win-browser\engines\camoufox\<version>\`. `resolveCamoufox` also accepts `WB_CAMOUFOX_PATH`, `camoufox/` inside the package, `%LOCALAPPDATA%\independent-windows-browser\engines\camoufox\<version>\`, the legacy `win-browser-runtime\camoufox\` and a pin-matched local Camoufox cache.

`npm run package:clean` (`scripts/clean-package.mjs`) builds in a temp copy and keeps only this folder; `--release` lays out `dist/releases/v<ver>/`: `win-browser/`, `win-browser-v<ver>-windows-x64.zip`, its `.sha256`, `win-browser-v<ver>-files.sha256` and `release.json` (version, source commit, ZIP digest).
