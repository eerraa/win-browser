# Third-party source and runtime notices

## Mixdog browser source (independent fork)

Mixdog, Copyright (c) 2026 tribgames, Apache License 2.0.

- Repository: https://github.com/tribgames/mixdog
- Fork point: version 1.3.4, commit `968ee08965e75c3fa1999ab8d18d20e45229fc89`
- Upstream tracking: none. This project carries an independent fork of the
  files below; Mixdog changes after the fork point are not tracked or applied.
- Mixdog's unmodified `LICENSE` and `NOTICE.md` and the fork record
  (`provenance.json`, with the original files' git blob ids): `licenses/mixdog/`

Derived files (paths in this project's source repository). Each carries a
one-line notice that it was modified, which the bundled `app/*.cjs.map` source
maps embed; its changes are listed here:

| Original file (`apps/desktop/src/main/browser/`) | Derived file | Changes |
| --- | --- | --- |
| `cdp-execution.ts` | `src/browser/electron/cdp-execution.mjs` | TypeScript types removed; the CDP request timeout imported from `./command` is a local constant (15 s); code comments removed |
| `actionability.ts` | `src/browser/common/actionability.mjs` | TypeScript types removed; `pause` comes from this project's async helper instead of `./settle`; code comments removed |
| `stable-rect.ts` | `src/browser/perception/target-point.mjs` (`BROWSER_STABLE_RECT`) | scrolling removed from the measurement: the host prepares the exact target and ancestor viewports first, so geometry and hit testing stay mutation-free; TypeScript types and code comments removed |
| `snapshot-scripts.ts` | `src/browser/perception/target-point.mjs` (`browserRefPointExpression`), `src/browser/perception/semantics.mjs` (`compact`, `inferRole`, `accessibleName`, `stateList`) | only these are kept; the snapshot expression is not used. The ref-point resolver reads its element from the renamed isolated-world global `__independentTargetSnapshot`, avoids nested interactive descendants (such as links inside consent checkbox `<label>` proxies) and probes left-edge checkbox positions. The accessible name reads labels, `aria-labelledby` targets and element content through an owned rendered-text helper instead of `textContent`/`innerText`, and its `textContent` fallback is removed, so style, script and unrendered text never become names; code comments removed |
| `semantic-query.ts` | `src/browser/perception/match.mjs` | only the element matcher is kept; TypeScript types and code comments removed |

The independent perception walker composes the role, name and state helpers;
`match.mjs` ranks `find` matches and `target-point.mjs` supplies the target
point expression. The independent host owns lifecycle, permissions, profiles,
observation authority, human presentation and MCP. The queue's
actual-operation fence is an independent implementation of the invariant of
Mixdog's command queue and CDP execution fence at the fork point.

No agent runner, default agent settings, installed core, private bridge,
password-import sidecar or legacy folder-plugin implementation is included.
The complete Mixdog NOTICE is preserved for reference; its unrelated
components are not claims that those components are shipped here.

## Camoufox (Mozilla Firefox 158 runtime)

Camoufox `158.0.1-beta.41` (patched Mozilla Firefox 158.0.1, MPL-2.0) is the
default browser engine, launched out-of-process via its Juggler pipe and local
read-only Firefox DevTools Remote Debugging Protocol (RDP). Provenance and
MPL-2.0 source availability notices are included under `licenses/camoufox/`
(pinned asset `camoufox-158.0.1-beta.41-win.x86_64.zip`, `1,320,075,455` bytes,
SHA-256 `2644bd14f1cc345c768f6a70b576bcc87eb3d0bf0df54856d6fe0bbc3027515f`).
The Linux x86_64 setup uses the same upstream release and license. Its archive, size and
SHA-256 are recorded under `platformAssets.linux-x64` in the same provenance file.
In managed single-root installations, the unmodified Camoufox directory is
stored once under `<home>/engines/camoufox/158.0.1-beta.41/` (or per-user under
`%LOCALAPPDATA%/independent-windows-browser/engines/camoufox/158.0.1-beta.41/`,
or `camoufox/` inside the package, or at `WB_CAMOUFOX_PATH`) and can be
provisioned with `bin/bridge.exe --setup-camoufox`.

## Electron

Electron 44.9.1 is obtained from its pinned npm package and official runtime.
The complete runtime is included under `runtime/`, including its original
`LICENSE` and `LICENSES.chromium.html`. It serves as the bundled Node.js
runtime (`ELECTRON_RUN_AS_NODE=1`) for the MCP server, Camoufox setup CLI, and Camoufox
companion, and as the explicit fallback browser engine (`WB_ENGINE=electron` or
`browser-policy.json` `"engine": "electron"`) for WebHID/WebUSB workflows.
Chromium, Node.js and their bundled third-party components retain the terms in
those original notices.

## Bundled MCP dependencies

Only packages appearing in the compiler's actual bundled import graph are
included in `licenses/npm-packages.json`. Their package versions, declared
licenses and unmodified license/NOTICE files are preserved under `licenses/npm/`.
The MCP SDK is `@modelcontextprotocol/sdk` 1.32.1, MIT, Anthropic PBC.

Bundled-source change: `dist/esm/shared/protocol.js`, `Protocol._oncancel`,
replaces the falsy `requestId` guard with `requestId === undefined` so valid
JSON-RPC request ID `0` reaches the SDK's original cancellation handling.
The exact version and source match are build requirements. Installed dependency
files remain unmodified; the source map records the adapted input.
The SDK's `sourceMappingURL` comments are removed while bundling to avoid
chaining incomplete published TypeScript maps. The distribution map embeds the
actual JavaScript inputs, including the adapted protocol implementation.

## Session archives

`@zip.js/zip.js` 2.25.1 by Gildas Lormeau is distributed under BSD-3-Clause. Its license is included under `licenses/npm/@zip.js__zip.js/`. The bundled module source map includes the original module notices.

`@bufbuild/protobuf` 2.17.0 by Buf Technologies, Inc. is distributed under Apache-2.0 and BSD-3-Clause. The npm archive omits the standalone texts. The package includes the upstream Apache license and the Google BSD notice from the pinned varint module under `licenses/npm/@bufbuild__protobuf/`.
[Apache license](https://github.com/bufbuild/protobuf-es/blob/v2.17.0/LICENSE) · [Google BSD notice](https://github.com/bufbuild/protobuf-es/blob/v2.17.0/packages/protobuf/src/wire/varint.ts)

## Native helpers

The independent Windows native sources (`bridge.cpp`, `consent.cpp`) are included under
`sources/native/`.
The Camoufox launcher reports process-tree teardown after its Windows Job empties or
its Linux supervisor reaps the children.
Windows UserConsentVerifier is used through its documented desktop ABI;
no credential or biometric data is returned to this project.
Its separate no-prompt input-idle mode uses documented Win32 input, desktop,
window and token queries to return only aggregate known/idle booleans. It does
not install hooks, retain key identities or synthesize input.

The window placement mode uses Win32 SetWindowPos on a PID-checked hidden or minimized browser
window. It restores a minimized window with GetWindowPlacement and SetWindowPlacement
under a temporary empty GDI window region.

The shipped Windows helpers are built with MinGW-w64 GCC. Compiler provenance,
original GCC GPLv3/Runtime Library Exception 3.1, MinGW-w64 runtime notices and
winpthreads notices are included under `licenses/native/`. The GCC Runtime
Library Exception governs the eligible compilation of these independent modules;
the compiler itself is not shipped.
