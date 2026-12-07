# Contributing to `win-browser`

Thank you for your interest in contributing!

## Prerequisites

- **OS**: Windows x64 (Windows 10 / 11) or Linux x86_64 (tested under Ubuntu WSL2)
- **Node.js**: ≥ 22.19.0
- **Native compiler** (for native builds and packaging): MinGW-w64 `g++` on Windows, with its `licenses/` directory, or a system C compiler and libc on Linux

## Development setup

```powershell
npm ci
node node_modules/electron/install.js   # if install scripts were skipped
npm run setup:camoufox                  # one-time ~1.32 GB verified Camoufox 158 runtime
```

## Running tests

```powershell
npm test                  # Core unit tests (shared, companion, install/setup scripts)
npm run test:browser      # Mocked Electron & Camoufox engine unit tests
npm run test:native       # Native Windows consent/idle helper tests
npm run test:live         # Real Electron & Camoufox window harnesses (leave desktop idle)
```

To build and verify a clean standalone package:

```powershell
$mingwLicenses = "$(Split-Path (Split-Path (Get-Command g++).Source))\licenses"
npm run package:clean -- "$mingwLicenses"
$env:WB_PACKAGE_DIR = "<printed dist\win-browser-XXXXXX\win-browser>"
npm run test:package
```

On Linux, run `npm run package:clean` without a compiler licenses argument. The [Linux test setup](docs/agents/testing.md#suites) covers the native suite and X11 requirements.

## Architecture & Maintainer Documentation

Start at [`AGENTS.md`](AGENTS.md) — it indexes the modular engineering docs under `docs/agents/`:

- [`docs/agents/architecture.md`](docs/agents/architecture.md) — process topology, module map, IPC and package layout
- [`docs/agents/contracts.md`](docs/agents/contracts.md) — binding safety, observation, DevTools, runner, and handoff contracts
- [`docs/agents/decisions.md`](docs/agents/decisions.md) — architectural decision records (D1–D35)
- [`docs/agents/testing.md`](docs/agents/testing.md) — test suites, harnesses, and verification rules
- [`docs/agents/build-release.md`](docs/agents/build-release.md) — pinned runtimes, packaging, and local install layout

## Ground rules

- Preserve the fail-closed safety boundaries in `docs/agents/contracts.md` (never weaken handoff, Stop, denial, or uncertain-input semantics).
- Keep `third_party/mixdog/LICENSE` and `third_party/mixdog/NOTICE.md` byte-identical (`.gitattributes` protects them from line-ending conversion).
- Report verification per layer (unit, live, packaged) in pull requests.
