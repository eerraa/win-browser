# Build and release

Owns: pins, build and package pipeline, clean package build, versioning, release
procedure, local install, MCP host registration and licensing upkeep.
Not here: notice texts (`THIRD_PARTY_NOTICES.md`, `third_party/`), verification
(`testing.md`), package contents (`architecture.md` Package layout).
Update when: a pin, build or package step, version location, release or install step,
host registration or notice section changes.

## Pins

| Item | Pin | Source of truth |
| --- | --- | --- |
| Platform | Windows x64 | guard in `scripts/build-native.mjs` |
| Node.js | ≥ 22.19.0 | `package.json` `engines` |
| Camoufox (default engine) | 158.0.1-beta.41 (Firefox 158, MPL-2.0); Windows ZIP size and SHA-256 in `asset`, Linux x86_64 in `platformAssets.linux-x64` | `third_party/camoufox/provenance.json`; asserted in `tests/package/layout.test.mjs` |
| Electron (Node runtime and WebHID/WebUSB engine) | 44.9.1 | `package.json` `devDependencies`, `allowScripts` |
| esbuild | 0.28.2 | `package.json` `devDependencies`, `allowScripts` |
| SAZ ZIP reader | `@zip.js/zip.js` 2.25.1, native streams in process | `package.json`, `licenses/npm-packages.json` |
| Protobuf descriptor reader | `@bufbuild/protobuf` 2.17.0 | `package.json`, `third_party/protobuf-es/`, `licenses/npm-packages.json` |
| MCP SDK (bundled, patched) | 1.32.1 | `package.json` `dependencies`; `scripts/sdk-adapter.mjs`; asserted in `tests/package/layout.test.mjs` |
| Mixdog fork point (not tracked) | 1.3.4 at `968ee08965e75c3fa1999ab8d18d20e45229fc89` | `third_party/mixdog/provenance.json` `forkPoint` |
| Native compiler | MinGW-w64 `g++` on PATH; not pinned, so rebuilds are not byte-identical | package `licenses/native/provenance.json` |

Not needed: Visual Studio, ATL/MFC, depot_tools, a custom Electron build.

On Linux x86_64, `npm run build:native` uses the system C compiler and libc to build
`build/bridge`. The launcher needs procfs with child lists, pidfd support and `close_range`.

Linux x86_64 uses its native Electron npm distribution and the same bundle, notices and
package layout. On a Linux checkout with dependencies installed, `npm run package:clean`
builds a new candidate. `-- --release` archives HEAD in `dist/releases/linux-x64/v<ver>/`
as a tar.gz so executable modes survive extraction. The installer checks the release
platform, preserves executable modes when deduplicating, and switches the owned
`current` symlink by rename. Linux pruning inspects this user's executable paths in procfs.

## Pipeline

| Step | Command | Produces |
| --- | --- | --- |
| deps | `npm ci` | `node_modules/` |
| Electron runtime | `node node_modules/electron/install.js` (when install scripts were skipped) | `node_modules/electron/dist/` |
| Camoufox runtime (development, live tests) | `npm run setup:camoufox -- [--zip <abs zip>] [--dest <abs dir>]` (`scripts/setup-camoufox.mjs`) | default `%LOCALAPPDATA%\independent-windows-browser\engines\camoufox\<pin>` (`src/shared/paths.mjs` `defaultCamoufoxEngineDir`) |
| bundle | `npm run build` (`scripts/build.mjs`) | `build/app/{mcp,companion,companion-camoufox,setup,capture,archive,report-service}.cjs` and source maps from `src/mcp/main.mjs`, `src/companion/main.mjs`, `src/companion/camoufox-main.mjs`, `src/setup/main.mjs`, `src/capture/main.mjs`, `src/capture/archive-main.mjs`, `src/capture/report-main.mjs`; copies of `src/browser/electron/toolbar-preload.cjs` and `src/browser/electron/runner-preload.cjs` as `build/app/toolbar-preload.cjs` and `build/app/runner-preload.cjs`; `build/bundle-inputs.json` |
| native | `npm run build:native -- "<licenses dir>"` (`scripts/build-native.mjs`) | `build/native-consent.exe` (`native/consent.cpp`, including hidden-window placement), `build/bridge.exe` (`native/bridge.cpp`), `build/licenses/native/` (compiler license texts, `provenance.json`) |
| package | `npm run package` (`scripts/package.mjs`) | a new `dist/win-browser-XXXXXX/win-browser/`; prints JSON with `directory` |
| clean package | `npm run package:clean -- "<abs licenses dir>"` | native, bundle and package in a temp copy of the working tree (Clean package build); a new `dist/win-browser-XXXXXX/win-browser/`; prints JSON with `directory` |
| release folder | `npm run package:clean -- "<abs licenses dir>" --release` | the same from the committed `HEAD`: `dist/releases/v<ver>/` (Release) |
| verify | `$env:WB_PACKAGE_DIR="<directory>"; npm run test:package` | — |

- The licenses dir must contain `gcc/COPYING3`, `gcc/COPYING.RUNTIME`,
  `mingw-w64/COPYING.MinGW-w64-runtime.txt` and `winpthreads/COPYING`. MinGW-w64 ships it next
  to `bin`: `"$(Split-Path (Split-Path (Get-Command g++).Source))\licenses"`.
- `WB_PACKAGE_DIR` is the printed `directory`: an absolute Windows path with backslashes
  (`testing.md` Prerequisites).
- `scripts/build.mjs` bundles CommonJS for `node22` with `electron` external, applies the SDK
  patch (`adaptSdkCancellation`) and writes a banner citing the Mixdog fork point.
- The SDK patch matches files under `<repo>/node_modules/@modelcontextprotocol/sdk` by real path.
  In a copied tree, copy `node_modules` (only `electron` may be a junction); otherwise the patch
  silently skips and the package cancellation tests fail.
- `scripts/package.mjs` copies an explicit list: the top-level policy, READMEs, notices and
  `LICENSE`; `node_modules/electron/dist` as `runtime/`; `build/app` as `app/`; `build/licenses`
  as `licenses/`; the native helpers into `bin/`; `third_party/mixdog/{LICENSE,NOTICE.md,provenance.json}`
  as `licenses/mixdog/`; `third_party/camoufox/{NOTICE.md,provenance.json}` as
  `licenses/camoufox/`; `native/*.cpp` as `sources/native/`. npm license texts come from the real
  bundle graph (`build/bundle-inputs.json`) into `licenses/npm/` and `licenses/npm-packages.json`;
  a bundled package without a LICENSE, COPYING or NOTICE file fails packaging. The pinned
  `@bufbuild/protobuf` 2.17.0 npm archive uses the upstream texts from `third_party/protobuf-es/`.
- A new shipped file needs `scripts/package.mjs` and `tests/package/layout.test.mjs`;
  `layout.test.mjs` also checks the Mixdog notices against the blob ids in the fork record.

## Clean package build

`npm run package:clean -- "<abs licenses dir>"` (`scripts/clean-package.mjs`) builds in an
isolated copy, so the repo `build/` never holds native helpers that live harnesses would pick up
(`testing.md` Live harnesses). Run `test:package` from the repo with `WB_PACKAGE_DIR` set to the
printed `directory`.

1. Copy `SOURCES` (`src`, `scripts`, `native`, `third_party`, `browser-policy.json`, `README.md`,
   `README.ko.md`, `THIRD_PARTY_NOTICES.md`, `package.json`, `LICENSE`) to a fresh
   `%TEMP%\win-browser-build-*`.
2. Refuse when `package.json` `version` differs from `VERSION` in `src/mcp/main.mjs`.
3. Copy `node_modules` there, with `electron` as a junction to the repo's.
4. In that dir run `scripts/build-native.mjs <licenses dir>`, `scripts/build.mjs` and
   `scripts/package.mjs`.
5. Copy the package into a new `dist/win-browser-XXXXXX/win-browser` in the repo.
6. Remove the `electron` junction first, then the temp copy, so no recursive delete reaches the
   repository runtime. A junction that cannot be removed keeps the temp copy and fails the run.

## Versioning

Bump together: `package.json` `version`; `package-lock.json` root `version` and
`packages[""].version`; `VERSION` in `src/mcp/main.mjs` (the MCP handshake and `status` report
it); the ZIP name in the Quick Start of `README.md` and `README.ko.md`; `AGENTS.md` Identity.

## Release (explicit user request only)

1. Bump the version (Versioning) and commit. All suites pass on that tree.
2. `npm run package:clean -- "<abs licenses dir>" --release` refuses uncommitted tracked
   changes, a version that differs between `package.json` and `src/mcp/main.mjs`, and an existing
   `dist/releases/v<ver>`. It runs the clean package build on `git archive` of `HEAD` with
   `core.autocrlf=false`, after checking every exported file against its blob id in the commit,
   and writes `dist/releases/v<ver>/`:
   - `win-browser/`: the package; this path has no random part and matches the ZIP content.
   - `win-browser-v<ver>-windows-x64.zip`: `tar -a -c -f` (Windows `tar.exe`) of `win-browser`,
     the folder at the archive root with `/` separators; `<zip>.sha256` holds
     `<sha256>  <zip name>` (two spaces, LF).
   - `win-browser-v<ver>-files.sha256`: one `<sha256>  win-browser/<path>` line per packaged file.
   - `release.json`: version, source commit, runtime, ZIP name and digest, file count.
3. Run `test:package` on `dist/releases/v<ver>/win-browser`, and on the `win-browser` of the ZIP
   extracted to a fresh temp dir.
4. On explicit request only: tag `v<ver>` on that commit, push, then create the GitHub release on
   `eerraa/win-browser` with the ZIP and its `.sha256`. Release notes: an English summary
   (optional Korean section) covering interface, default policy, per-layer verification counts,
   limits and the unpinned compiler. Check that the uploaded asset digest equals the local
   sha256.
5. Hosts registered at the stable path pick up the release after Local install, on their next
   connection, with no registration change.

Published releases are the `v<ver>` git tags and their GitHub releases.

## Local install

`npm run install:local -- "<abs install root>" [<release dir>] [<camoufox dir>] [--no-prune]`
(`scripts/install-local.mjs` `install`). The release dir defaults to
`dist/releases/v<package.json version>`; `-` keeps a positional argument at its default. One
install home per machine (D29, D35):

| Path | Content |
| --- | --- |
| `<root>\win-browser` | managed install home (a real directory) |
| `<root>\win-browser\current` | directory junction to `versions\v<ver>\win-browser`; the stable path every host registers (`...\current\bin\bridge.exe`) |
| `<root>\win-browser\versions\v<ver>\win-browser` | one SHA-256 verified install per version, including the bundled Electron `runtime\`; never overwritten |
| `<root>\win-browser\engines\camoufox\<pin>` | shared Camoufox runtime per pin, installed by `current\bin\bridge.exe --setup-camoufox` or adopted at install |

1. Verify the release folder's `win-browser/` against `win-browser-v<ver>-files.sha256`: exactly
   the listed files, each with its sha256.
2. Refuse an unrelated folder at `<root>\win-browser` (neither a managed home nor a legacy
   junction).
3. Stage `versions\v<ver>\win-browser`: hard-link files with the same size and sha256 from
   installed sibling versions (`versions\v*`, legacy `<root>\win-browser-versions\v*`) on the same
   volume, copy the rest, verify every staged file again, then rename into place. An existing
   `v<ver>` is reused only when it verifies; it may be running, so it is never replaced or
   modified in place.
4. Adopt a verified Camoufox into `engines\camoufox\<pin>` by hard links, from `<camoufox dir>` or
   legacy `<root>\win-browser-runtime\camoufox`, when its `camoufox.exe` exists and `version.json`
   matches the pinned version and `sha256`. The source stays intact. Without one, run
   `current\bin\bridge.exe --setup-camoufox` afterwards.
5. Switch `current` atomically to the new version. A legacy `<root>\win-browser` junction
   migrates to the managed home, with rollback on error.
6. Unless `--no-prune`: remove each idle `versions\v*` and legacy `win-browser-versions\v*` that no
   running process has its image in (`Win32_Process.ExecutablePath`) and whose directory can be
   renamed away; report the rest as `inUse` for a later install. Remove `engines\camoufox\*` that
   no installed version pins and no process runs from; remove legacy `win-browser-runtime` once
   no legacy version remains and no process runs from it.

A running connection keeps its version: the launcher resolves the junction when it starts
(`architecture.md` Processes). The next connection (new session, `/mcp` reconnect, host restart)
starts the new version; `status.version` shows which one runs.

### Host registration

User steps unless the user asks the agent (`AGENTS.md` Hard rule 4). Each host and registration
gets its own absolute `WB_DATA_DIR`. `win-browser` pins `WB_ENGINE=camoufox`; for WebHID/WebUSB
add `win-browser-hid` with `WB_ENGINE=electron` and a separate `WB_DATA_DIR`. Other registration
variables: `README.md` Safety Model & Configuration.

| Host | Registration |
| --- | --- |
| Claude Code | `claude mcp add --scope user win-browser -e WB_ENGINE=camoufox -e WB_DATA_DIR=<abs dir> -- <root>\win-browser\current\bin\bridge.exe --mcp` (optional `win-browser-hid` with `WB_ENGINE=electron` and `<abs dir>-hid`); to replace, `claude mcp remove --scope user <name>` first; check with `claude mcp get <name>` |
| Codex | `codex mcp add win-browser --env WB_ENGINE=camoufox --env WB_DATA_DIR=<abs dir> -- <root>\win-browser\current\bin\bridge.exe --mcp`, or `~/.codex/config.toml` `[mcp_servers.win-browser]` and `[mcp_servers.win-browser-hid]` |
| Pi | `pi mcp add win-browser --env WB_ENGINE=camoufox --env WB_DATA_DIR=<abs dir> -- <root>\win-browser\current\bin\bridge.exe --mcp`, or `~/.pi/agent/mcp.json` |
| Antigravity | `~/.gemini/config/mcp_config.json` `mcpServers.win-browser` (`WB_ENGINE: "camoufox"`) and optional `mcpServers.win-browser-hid` (`WB_ENGINE: "electron"`, separate `WB_DATA_DIR`), each with `command: "<root>\\win-browser\\current\\bin\\bridge.exe"`, `args: ["--mcp"]` |
| Generic MCP host | a local stdio server with `command: "<root>\\win-browser\\current\\bin\\bridge.exe"`, `args: ["--mcp"]` and an absolute `env.WB_DATA_DIR` |

## Licensing

| `THIRD_PARTY_NOTICES.md` section | Update when |
| --- | --- |
| Mixdog browser source (independent fork) | a derived file changes, moves or is added (`third_party/mixdog/provenance.json` `derived`) |
| Camoufox (Mozilla Firefox 158 runtime) | the Camoufox pin or `third_party/camoufox/` changes |
| Electron | the Electron pin changes |
| Bundled MCP dependencies | the SDK pin or the `scripts/sdk-adapter.mjs` patch changes, or a new bundled npm package appears |
| Native helpers | `native/` or `scripts/build-native.mjs` changes |

- The package `LICENSE` is the repository `LICENSE` (Apache-2.0). `licenses/mixdog/` ships
  Mixdog's unmodified `LICENSE` and `NOTICE.md` and the fork record; `licenses/camoufox/` ships
  `third_party/camoufox/NOTICE.md` and `provenance.json`.
- The bundle banner in `scripts/build.mjs` and each derived file's header cite the fork point;
  keep them equal to `third_party/mixdog/provenance.json` `forkPoint`.
