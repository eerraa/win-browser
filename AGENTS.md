# AGENTS.md

Entry point for agents maintaining this repository. Read this file, then only the docs its
Edit table names.

Read order for a task: this file (Edit table) → the `change-map.md` steps → the
`contracts.md` sections they name → `testing.md`.

## Identity

| Key | Value |
| --- | --- |
| Product | Independent Windows Browser (`win-browser`): one packaged MCP stdio server folder registered at a stable install path (`<root>\win-browser\current\bin\bridge.exe`, `build-release.md` Local install) in any standard MCP stdio host |
| Agent surface | MCP tool `browse` (33 shared actions for pages, sessions, DevTools and `run`, plus Camoufox `recover`; text results with persistent `e<n>` refs and diffs) and the opt-in tool `analyze` (exports R23, investigations R24, incident cases R25). Opt-in `browse.network.inspection` projects and searches masked traffic and compares engine originals (R28). An optional `traffic` tool exercises an operator-registered loopback fixture on Camoufox (R27). Plain MCP stdio connection authority, static engine-tuned server instructions (`connectionInstructions`), no host hooks |
| Runtime | Default Camoufox 158.0.1-beta.41 (patched Firefox 158; pure-Node Juggler pipe, local Firefox RDP, native `#nav-bar` Agent Control toolbar), installed by `bin\bridge.exe --setup-camoufox` into `<home>\engines\camoufox\158.0.1-beta.41`. Electron 44.9.1 is bundled under `runtime\` as the Node runtime (`ELECTRON_RUN_AS_NODE=1`) and as the engine for WebHID/WebUSB (`WB_ENGINE=electron` or `browser-policy.json` `"engine": "electron"`) |
| Platform | Windows x64. Linux x86_64 has a native package tested under Ubuntu WSL2/Xvfb; desktop-specific coverage is in `plan.md` X1. macOS awaits a host. Development needs Node.js ≥ 22.19 |
| Repository | `github.com/eerraa/win-browser` (public), branch `main` |
| Version | `0.14.0`. Version locations and releases: `build-release.md` |
| Languages | Code and agent docs: English. `README.md` (English) and `README.ko.md` (Korean), both shipped. Toolbar UI: en and ko |

## Docs

Each fact has one owner; other docs link to it. Every doc under `docs/agents/` opens with
Owns, Not here and Update when.

| Doc | Owns | Not here | Read when |
| --- | --- | --- | --- |
| `AGENTS.md` | identity, doc list, hard rules, repo map, commands, Edit table, done criteria | how code connects, rules, symbol-level steps | always first |
| `docs/agents/requirements.md` | requirements C1–C16, acceptance criteria, covering suites and real-device status per criterion | behavior rules, test procedures | scoping a change; reporting verification |
| `docs/agents/architecture.md` | processes, call path, source layout and import direction, module map, Electron hooks, engine facts, page and window model, data and package layout | rules, edit steps, build steps | locating code, tracing a flow |
| `docs/agents/contracts.md` | binding behavior rules with their reasons | requirements, code locations, protocol detail | before any behavior change or review |
| `docs/agents/change-map.md` | symbol-level edit steps and rules to keep per Edit table ID | which files, tests and docs | implementing a request |
| `docs/agents/testing.md` | suites, prerequisites, expected counts, live harnesses, where to add tests, real-device check procedure, test rules | criteria and their status, build steps | verifying a change |
| `docs/agents/build-release.md` | pins, build and package pipeline, clean package build, versioning, release, local install, licensing upkeep | notice texts, verification | building, packaging, upgrading, releasing |
| `docs/agents/decisions.md` | decisions in force with their reason and revisit trigger | the rules themselves | proposing a design change; "why not X?" |
| `docs/agents/plan.md` | planned phases: scope, order, entry conditions, the docs and tests each phase changes | rules, rationale, procedures | choosing or scoping the next work |
| `README.md`, `README.ko.md` | end-user overview, Quick Start, safety (both shipped); extended reference in `docs/usage.md`, `docs/usage.ko.md` | maintainer detail | user-visible behavior changes |
| `THIRD_PARTY_NOTICES.md` | third-party provenance and licenses (shipped) | when to update it (`build-release.md` Licensing) | pins, derived Mixdog files or patches change |

Doc rules:
- Update the owning doc in the same change as the code; the Edit table lists the docs per request.
- Cite `path` + symbol, never line numbers. Tables and paths over prose.
- State facts and rules with short reasons. No progress notes, work logs, histories, deliberations or rejected-option stories; real-device status per criterion lives in `requirements.md`.
- Write a limit as its reason and the way to extend it, never as "won't implement".
- Code carries no comments. Module roles, symbols and non-obvious engine facts belong in `architecture.md`; reasons in `decisions.md`. Each Mixdog-derived file keeps one line stating that it was modified (Apache-2.0 §4(b), R13, D47); its changes are listed in `THIRD_PARTY_NOTICES.md`.
- A new recurring change pattern gets an Edit table row, and `change-map.md` steps when files alone are not enough.

## Hard rules

1. Standard MCP stdio contract only. Never patch installed MCP hosts, call a private host bridge, depend on a host's built-in Browser Use, or assume an undocumented host extension API.
2. `requirements.md` and `contracts.md` are binding. Never weaken them to pass a test, auto-resume Stop, handoff or denial, or replay executed or uncertain input.
3. Never copy external browser profiles, cookies or accounts. Never use real accounts for login, posting, payment or deletion during verification.
4. User-only steps (unless explicitly requested by the user): MCP host registration (`claude mcp add`/`remove`, `/mcp` reconnect, host config edits), host restarts, and OS consent prompts.
5. An implementation or fix request covers a development branch here and verified concern-scoped local commits, not deferred to the end; reuse the same task's branch and never implement directly on `main`; investigation or review requests grant nothing. Push, tag, release and remote changes only on explicit user request.
6. Code derived from Mixdog is an independent fork of 1.3.4 (`968ee089`), recorded in `third_party/mixdog/provenance.json`; Mixdog is not tracked or re-synced. Edit derived files in place and, in the same change, keep their change notice, the provenance record and `THIRD_PARTY_NOTICES.md` current (R13).
7. Report verification per layer (unit, live Electron/Camoufox, packaged MCP, real device).
8. `build/`, `dist/`, `node_modules/` and `%TEMP%` test directories are generated. Never commit them. Never delete a `dist/` package without asking.

## Repo map

| Path | Responsibility |
| --- | --- |
| `src/mcp/` | MCP stdio server, static `browse` and `analyze` schemas, result text, engine-tuned server instructions, gateway that spawns and owns the companion over an authenticated named pipe |
| `src/companion/` | named-pipe RPC server (`server.mjs`) and one entry per engine: `camoufox-main.mjs` (default) and `main.mjs` (Electron) |
| `src/browser/camoufox/` | Camoufox host and its modules, Juggler and Firefox RDP drivers, `#nav-bar` toolbar, hardened runner sandbox |
| `src/browser/electron/` | Electron host and its modules, CDP frames, window presentation and preloads, permissions, dialogs, consent, runner sandbox, user agent |
| `src/browser/common/` | engine-neutral host helpers, automation mode, lanes, settle, signals, native requests, redaction, guarded operator files |
| `src/browser/perception/` | walker source and the pure text projection: model, refs, render, `find` |
| `src/browser/devtools/` | CDP and Camoufox recording adapters, privacy windows, evidence extraction and reads for both engines |
| `src/browser/analysis/` | `analyze` exports, investigations, incident cases, source maps |
| `src/browser/runner/` | `run` script API, op bridge and run loop |
| `src/shared/` | modules used by more than one process, without Electron: `browse` contract, RPC, paths, policy, preferences, profile lock, UI strings; `analysis/` holds the `analyze` contract, comparisons, correlation and report sealing |
| `src/setup/` | Camoufox runtime installer (`bridge.exe --setup-camoufox`) |
| `native/` | `bridge.cpp` launcher, `consent.cpp` Windows consent and input-idle helper |
| `scripts/` | `build.mjs`, `build-native.mjs`, `package.mjs`, `clean-package.mjs` (clean package and release folder), `install-local.mjs`, `setup-camoufox.mjs`, `sdk-adapter.mjs` |
| `tests/shared/`, `tests/companion/`, `tests/scripts/`, `tests/setup/` | core unit tests (`npm test`) |
| `tests/browser/` | engine unit tests on Electron and Camoufox fixtures (`test:browser`) |
| `tests/native/` | native helper test (`test:native`) |
| `tests/live/` | real Electron and Camoufox tests (`test:live`) |
| `tests/package/` | packaged folder and MCP end to end (`test:package`, Camoufox and `WB_ENGINE=electron`) |
| `tests/fixtures/` | local test sites and probes |
| `browser-policy.json` | shipped default delegation policy |
| `third_party/mixdog/`, `third_party/camoufox/` | Mixdog fork record and notices; Camoufox MPL-2.0 provenance and notices |
| `THIRD_PARTY_NOTICES.md`, `LICENSE` | shipped notices; project license |
| `docs/agents/` | this doc system; not shipped |

Folders, modules, symbols and import direction: `architecture.md` Source layout and Module map.

## Commands

| Purpose | Command | Needs |
| --- | --- | --- |
| Setup | `npm ci`; `node node_modules/electron/install.js` | network |
| Bundle | `npm run build` | node_modules |
| Core tests | `npm test` | node_modules |
| Browser unit tests | `npm run test:browser` | node_modules |
| Live tests | `npm run test:live` | node_modules, unlocked desktop, Camoufox runtime |
| Native helpers | `npm run build:native -- "<MinGW licenses dir>"` | MinGW-w64 `g++` |
| Native test | `npm run test:native` | native helper (`WB_INPUT_HELPER` supported), MinGW-w64 `g++` |
| Package | `npm run package` | build, native helpers |
| Clean package | `npm run package:clean -- "<abs MinGW licenses dir>"` (working tree → `dist/win-browser-XXXXXX/win-browser`) | node_modules, MinGW-w64 `g++` |
| Release folder (explicit user request) | `npm run package:clean -- "<abs MinGW licenses dir>" --release` (HEAD → `dist/releases/v<ver>/`) | clean committed tree, MinGW-w64 `g++` |
| Package tests | `$env:WB_PACKAGE_DIR="<abs>\win-browser"; npm run test:package` | package |
| Local install | `npm run install:local -- "<abs install root>" [<release dir>] [<camoufox dir>] [--no-prune]` (default `dist/releases/v<ver>`) → `<root>\win-browser\current` junction to `<root>\win-browser\versions\v<ver>\win-browser` | release folder |
| Camoufox setup | `npm run setup:camoufox -- [--zip <abs zip>] [--dest <abs dir>]` or packaged `bin\bridge.exe --setup-camoufox [--zip <abs zip>]` | network or local ZIP |
| Claude Code registration (user step) | `claude mcp add --scope user win-browser -e WB_ENGINE=camoufox -e WB_DATA_DIR=<abs dir> -- <abs install root>\win-browser\current\bin\bridge.exe --mcp`; undo `claude mcp remove --scope user win-browser`; other hosts: `build-release.md` Local install | local install |
| Real-device check | procedure in `testing.md` Real-device checks; criteria in `requirements.md` | fresh package, user registration, PC not in use |

Prerequisites and caveats: `testing.md`, `build-release.md`.

## Edit table

Where a request lands: files to edit, tests to update or run, docs to update. Symbol-level
steps and rules to keep: `change-map.md` under the same ID (R11, R15, R16 and R20 need
none). `E` = `src/browser/electron/`, `C` = `src/browser/camoufox/`; harnesses are in
`tests/live/`; `mcp.test.mjs` and `layout.test.mjs` are in `tests/package/`.

| ID | Request | Edit | Tests | Docs |
| --- | --- | --- | --- | --- |
| R1 | New or changed `browse` action or argument | `src/shared/contract.mjs`, `src/mcp/tool.mjs`, dispatch in `E/host.mjs` and `C/host.mjs`, action owner per `change-map.md` R1 | `tests/shared/contract.test.mjs` (enumerates every action), `tests/browser/host.test.mjs`, `tests/browser/camoufox.test.mjs`; real browser effect: `scenarios.mjs`, `camoufox.test.mjs`; MCP-visible: `mcp.test.mjs` | `CONNECTION_INSTRUCTIONS`, both READMEs The `browse` Tool |
| R2 | Toolbar, window chrome, labels, languages | `E/{presentation,control,pages,consent,window-placement}.mjs`, `E/toolbar-preload.cjs`, `C/{presentation,control,window-placement}.mjs`, `src/shared/ui-strings.mjs`, `src/browser/common/automation-mode.mjs`. For a new chrome file, also `scripts/build.mjs` and `scripts/package.mjs` | toolbar tests in `tests/browser/host.test.mjs` (on `tests/browser/electron-fixture.mjs`) and `tests/browser/camoufox.test.mjs`; the `toolbar: …` check in `scenarios.mjs`, probes in `presentation.mjs`; a new chrome file also `layout.test.mjs` | both READMEs (button names), `CONNECTION_INSTRUCTIONS` (button names agents cite), `architecture.md` Window composition |
| R2 | Windows background placement and window preference | `C/{control,host,window-placement}.mjs`, `E/{control,presentation,window-placement}.mjs`, `src/browser/common/window-placement.mjs`, `src/companion/camoufox-main.mjs`, `src/mcp/gateway.mjs`, `src/shared/preferences.mjs`; native helper follows R15 | `tests/shared/preferences.test.mjs`, `tests/browser/{host,camoufox}.test.mjs`, `tests/native/consent.test.mjs`, `tests/live/{browser-host,camoufox}.test.mjs`, `mcp.test.mjs` | both READMEs and usage guides, `contracts.md` Focus, `architecture.md`, `requirements.md` AC7, `testing.md`, `CONNECTION_INSTRUCTIONS` |
| R3 | Handoff, Stop, resume, fail-closed behavior and opt-in handoff metadata | `src/browser/devtools/handoff-http.mjs`, `E/{presentation,control,pages,permissions}.mjs`, `C/{presentation,control,pages}.mjs` | handoff, Stop, drain and fail-closed tests in `tests/browser/host.test.mjs` and `tests/browser/camoufox.test.mjs`; `scenarios.mjs`, `sessions-harness.mjs` | `contracts.md` Handoff state machine, both READMEs Safety Model & Configuration, `CONNECTION_INSTRUCTIONS` |
| R4 | Observation, perception, text results, refs, settle, signals, targeting, frames, input dispatch | `src/browser/perception/*`, `E/{frames,actions,observation}.mjs`, `C/{driver,actions,observation}.mjs`, `src/browser/common/{settle,signals,host-common}.mjs`, `src/shared/contract.mjs` | `tests/browser/perception.test.mjs`, `frames.test.mjs`, `host.test.mjs`, `camoufox.test.mjs`, `tests/shared/contract.test.mjs`; `perception-harness.mjs`, `security-harness.mjs`, `review-harness.mjs`, `observation-harness.mjs`, `workers-harness.mjs`, `scenarios.mjs`; nested-frame test in `mcp.test.mjs` | `contracts.md` Observation and input, `CONNECTION_INSTRUCTIONS` |
| R5 | JS dialogs, file uploads, downloads | `E/{dialogs,profiles,pages,frames}.mjs`, `C/{profiles,pages,driver}.mjs`, `src/browser/common/requests.mjs`. Upload dispatch follows R4 | `tests/browser/dialogs.test.mjs`, `requests.test.mjs`, `host.test.mjs`, `camoufox.test.mjs`; `autonomous-harness.mjs`; request test in `mcp.test.mjs` | both READMEs Limitations, `CONNECTION_INSTRUCTIONS` |
| R6 | Device or web permissions, delegation policy | `E/{permissions,permission-broker,consent,control}.mjs`, `C/{profiles,control}.mjs`, `src/shared/policy.mjs`, `browser-policy.json`, `native/consent.cpp` | `tests/browser/permission-broker.test.mjs`, `policy.test.mjs`, permission tests in `host.test.mjs`; `autonomous-harness.mjs`, device checks in `scenarios.mjs`; `layout.test.mjs` (shipped policy) | both READMEs Safety Model & Configuration, `CONNECTION_INSTRUCTIONS`, `contracts.md` Native requests and permissions |
| R7 | Profiles, data directories, connection lifetime | `E/profiles.mjs`, `C/profiles.mjs`, `src/shared/{paths,profile-lock}.mjs`, `src/companion/{main,camoufox-main}.mjs`, `src/mcp/gateway.mjs`. Connection lifecycle follows R8 | isolation tests in `tests/browser/host.test.mjs` and `camoufox.test.mjs`; teardown and last-tab tests in `mcp.test.mjs` | `architecture.md` Data layout, `requirements.md` AC18, `README.md` |
| R8 | MCP transport, timeouts, process lifecycle and crash recovery | `src/mcp/{main,gateway}.mjs`, `src/shared/{rpc,lifecycle}.mjs`, `src/companion/*`, `E/host.mjs`, `C/{host,profiles,juggler,pages,presentation,control}.mjs`, action deadlines in `E/actions.mjs` and `C/actions.mjs`, `native/bridge.cpp`, `native/bridge-linux.c` | `tests/shared/rpc.test.mjs`, `tests/companion/termination.test.mjs`, `tests/browser/camoufox.test.mjs`, `mcp.test.mjs` (EOF, teardown, recovery), `tests/native/linux/bridge.test.mjs` | `architecture.md` Processes and Call path, `contracts.md` Authority and isolation, `requirements.md` AC18, `testing.md` |
| R9 | Caller identity, connection authority, IPC handshake | `src/shared/paths.mjs`, `src/mcp/{gateway,main}.mjs`, `src/companion/server.mjs` | `tests/shared/paths.test.mjs`, `tests/companion/termination.test.mjs`; connection-authority tests in `mcp.test.mjs` | `contracts.md` Authority and isolation |
| R10 | Server or tool rename (avoid) | `src/mcp/{tool,main}.mjs`, `scripts/package.mjs` | `layout.test.mjs` | `README.md`, Identity |
| R11 | Version bump | the files in `build-release.md` Versioning | — | Identity |
| R12 | Electron upgrade | `package.json`, `package-lock.json`, `E/dialogs.mjs`, `src/shared/policy.mjs`, `src/mcp/tool.mjs`, `scripts/package.mjs` | version strings in `tests/browser/user-agent.test.mjs`, `tests/companion/fixture.mjs`, `autonomous-harness.mjs`, `mcp.test.mjs`; every suite, live and package included | `README.md`, `THIRD_PARTY_NOTICES.md`, `build-release.md` Pins, Identity |
| R13 | Code derived from Mixdog | the derived file (`third_party/mixdog/provenance.json` `derived[].files`); the record itself when a file moves, splits or is added | the tests of the file's area (R4); `layout.test.mjs` (fork record, Mixdog notices) | `THIRD_PARTY_NOTICES.md` Mixdog rows |
| R14 | MCP SDK upgrade | `package.json`, `package-lock.json`, `scripts/sdk-adapter.mjs` | `tests/scripts/sdk-adapter.test.mjs`; SDK version assert in `layout.test.mjs` | `THIRD_PARTY_NOTICES.md` SDK section, `build-release.md` Pins |
| R15 | Native helpers | `native/bridge.cpp`, `native/consent.cpp`, `scripts/build-native.mjs` | `tests/native/consent.test.mjs`; package suite (launcher termination and junction tests in `mcp.test.mjs`) | `THIRD_PARTY_NOTICES.md` Native helpers |
| R16 | Browser identity (Electron user agent) | `E/user-agent.mjs` | `tests/browser/user-agent.test.mjs`, `tests/companion/fixture.mjs`; identity baseline in `tests/live/browser-host.test.mjs` | both READMEs Safety Model & Configuration |
| R17 | DevTools reads (console, network, inspect, performance), page-world evaluate, human DevTools | `src/browser/devtools/*`, `E/{observation,frames,control,consent}.mjs`, `C/{observation,driver,rdp,control}.mjs`. Arguments follow R1 and page-world input follows R4 | `tests/browser/devtools.test.mjs`, `frames.test.mjs`, `host.test.mjs`, `camoufox.test.mjs`, `tests/shared/contract.test.mjs`; `devtools-harness.mjs`, `camoufox.test.mjs`; DevTools test in `mcp.test.mjs` | `contracts.md` DevTools reads and Human DevTools, `CONNECTION_INSTRUCTIONS`, both READMEs The `browse` Tool, `architecture.md` Electron hooks |
| R18 | Script runner (`run`): script API, ops, sandbox, run report | `src/browser/runner/*`, `src/browser/common/script-options.mjs`, `E/{scripts,runner-sandbox}.mjs`, `E/runner-preload.cjs`, `C/{scripts,runner-sandbox}.mjs`, `src/companion/main.mjs`, `scripts/build.mjs`. Arguments follow R1 | `tests/browser/runner.test.mjs`, run tests in `host.test.mjs` and `camoufox.test.mjs`, `tests/shared/contract.test.mjs`; `runner-harness.mjs`; run test in `mcp.test.mjs` | `contracts.md` Script runner, `CONNECTION_INSTRUCTIONS`, both READMEs The `browse` Tool |
| R19 | MCP host registration and guidance: server instructions, static schema without `_channel` and `_lease` | `src/mcp/tool.mjs` (`connectionInstructions`, `CONNECTION_INSTRUCTIONS`, `browserTool`), `src/mcp/main.mjs` | `tests/shared/contract.test.mjs` (schema, instruction length); connection-authority tests in `mcp.test.mjs` | both READMEs Quick Start, `build-release.md` Local install |
| R20 | Clean package build, release folder, local install | `scripts/clean-package.mjs`, `scripts/install-local.mjs`, `package.json` `scripts` | `tests/scripts/install-local.test.mjs`; `test:package` on its package; for `--release`, also on the extracted ZIP | `build-release.md` Clean package build, Release and Local install |
| R21 | Browser sessions: create, select, list, close, storage isolation, labels | `E/{profiles,pages}.mjs`, `C/{profiles,pages}.mjs`. Dispatch and arguments follow R1. Toolbar labels follow R2 | `tests/shared/contract.test.mjs`, `tests/browser/host.test.mjs`, `tests/browser/camoufox.test.mjs`; `sessions-harness.mjs`, `camoufox.test.mjs`, toolbar check in `scenarios.mjs`, `devtools-harness.mjs`; session tests in `mcp.test.mjs` | `contracts.md` Browser sessions, `architecture.md` Page model, Window composition and Data layout, `requirements.md` AC22, `README.md`, `CONNECTION_INSTRUCTIONS` |
| R22 | Camoufox engine, Juggler and Firefox RDP, `#nav-bar` toolbar, engine routing, runtime setup | `C/*`, `src/companion/camoufox-main.mjs`, `src/browser/devtools/*`, `src/shared/{paths,policy}.mjs`, `src/mcp/gateway.mjs`, `src/setup/*`, `native/bridge.cpp` | `tests/browser/camoufox.test.mjs`, `tests/shared/paths.test.mjs`, `tests/browser/policy.test.mjs`, `tests/setup/camoufox.test.mjs`; `tests/live/camoufox.test.mjs`; `layout.test.mjs`, `mcp.test.mjs` | `architecture.md`, `contracts.md`, `build-release.md`, `testing.md`, `THIRD_PARTY_NOTICES.md`, `README.md`, `CONNECTION_INSTRUCTIONS` |
| R23 | Opt-in `analyze` exports | `src/shared/analysis/contract.mjs`, `src/shared/{paths,preferences}.mjs`, `src/mcp/{main,gateway,tool}.mjs`, `src/companion/server.mjs`, `E/analysis.mjs`, `C/analysis.mjs`, `src/browser/analysis/export.mjs`, `src/browser/devtools/{recorder,cdp-recorder,camoufox-recorder,evidence,reads}.mjs`, `src/browser/common/{redact,host-common}.mjs` | `tests/browser/analysis.test.mjs`, `devtools.test.mjs`, `tests/shared/contract.test.mjs`, `tests/shared/preferences.test.mjs`; `tests/live/analysis.test.mjs`; `mcp.test.mjs` on both engines | `contracts.md` Analysis, `requirements.md` C11 and AC24–AC27, `architecture.md`, `testing.md`, both READMEs, `connectionInstructions` |
| R24 | Camoufox investigations and evidence reports | `src/shared/analysis/contract.mjs`, `src/mcp/{gateway,main,tool}.mjs`, `C/{analysis,pages,control}.mjs`, `C/driver.mjs`, `src/browser/analysis/{investigation,source-maps,export}.mjs`, `src/browser/devtools/*`, `src/browser/common/redact.mjs`, `src/shared/preferences.mjs` | `tests/browser/investigation.test.mjs` with the R23 units; `tests/live/investigation.test.mjs` with the R23 live test; `mcp.test.mjs` | `contracts.md` Analysis, `requirements.md` C12 and AC28–AC31, `architecture.md`, `testing.md`, both READMEs, `connectionInstructions` |
| R25 | Incident cases: case actions, external evidence, correlation, reproduction, sealed reports and their verification | `src/shared/analysis/*`, `src/browser/analysis/{cases,investigation,operator-files,export}.mjs`, `src/browser/devtools/*`, `C/analysis.mjs`, `src/mcp/{gateway,tool}.mjs`, `src/shared/preferences.mjs` | `tests/shared/case-report.test.mjs`, `tests/shared/contract.test.mjs`, `tests/browser/cases.test.mjs` with the R23 and R24 units; `tests/live/incident.test.mjs` with the R23 and R24 live tests; `mcp.test.mjs` | `contracts.md` Analysis, `requirements.md` C13 and AC32–AC37, `architecture.md`, `testing.md`, both READMEs, the `analyze` description |
| R26 | Move, split or rename a module | the moved modules and every importer (relative specifiers); `scripts/build.mjs` for copied preloads; `third_party/mixdog/provenance.json` and `THIRD_PARTY_NOTICES.md` for derived files; string paths in tests such as the hook list in `tests/companion/termination.test.mjs` | `npm test`, `npm run test:browser`, `npm run build`; `test:package` on a fresh package when a shipped path changes | `architecture.md` Source layout and Module map, Repo map and this table, `change-map.md` |
| R27 | Opt-in Camoufox fixture traffic | `src/shared/fixture-traffic.mjs`, MCP gateway and companion routes, `C/{fixture-traffic,fixture-replay,traffic-fence,pages,control}.mjs`, DevTools evidence and analysis | unit `fixture-traffic.test.mjs`, live `fixture-traffic.test.mjs`, packaged `mcp.test.mjs` | architecture, contracts, requirements, testing, both READMEs |
| R28 | Registration traffic inspection, custom masks and Protobuf schemas | `src/shared/inspection-{policy,args}.mjs`, R17 dispatch and recording, `src/browser/devtools/{inspection,inspection-entity,inspection-source,inspection-schemas,protobuf-projection,header-evidence,cdp-header-chains,cdp-body-streams,message-codecs,socket-frames,socket-evidence}.mjs`, common redaction and R23 evidence | unit `inspection*`, live `inspection`, packaged `mcp` on both engines | architecture, contracts, requirements, testing, both READMEs |
| R29 | Operator-started external HTTP reverse capture, encrypted session files and shared report service | `src/capture/*`, `native/bridge.cpp`, `native/bridge-linux.c`, `scripts/build.mjs` | packaged `layout`, `mcp` | architecture, contracts, requirements, testing, both READMEs |
| — | Not listed | the module's row in `architecture.md` Module map, then the nearest row above | as that row | as that row; add a row here |

## Done criteria

This list is complete; no other check is required. Intermediate steps run only the touched
part's checks; the full set runs once, on the final candidate. A measured criterion the user
sets for a task is that task's done criterion. Checks outside this list run only on user
request and are reported as unverified, never as passed.

| Change | Done checks | Not a done criterion |
| --- | --- | --- |
| Code, tests, scripts, config or native sources (its Edit table row, or Not listed) | The tests in the row's Tests column pass (commands and expected counts: `testing.md` Suites); when they include `tests/package/` files, `test:package` passes on a fresh package (`build-release.md` Clean package build). The docs in the row's Docs column, plus `README.md` or `CONNECTION_INSTRUCTIONS` (`src/mcp/tool.mjs`) when user- or agent-visible behavior changed. Real-device status in `requirements.md` back to `not verified` for criteria on a changed path | Suites outside the row; real-device checks (`testing.md` Real-device checks); live sites; hardware this PC lacks |
| Docs only (Markdown text; no shipped file added, moved or renamed) | `git diff --check` | Builds, packages, suites, live runs, real-device checks |

Every change: no generated files committed (Hard rule 8); `%TEMP%` test directories a run
left are removed (prefixes in `testing.md` Suites).
