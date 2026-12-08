# Camoufox / Mozilla Firefox Notice

This project drives Camoufox (patched Mozilla Firefox 158.0.1, build `beta.41`)
as its default browser engine via Firefox's Juggler pipe and local read-only
Firefox DevTools Remote Debugging Protocol (RDP).

- Project: Camoufox — https://github.com/daijro/camoufox
- Upstream browser: Mozilla Firefox 158.0.1 — https://www.mozilla.org/firefox/
- License: Mozilla Public License, Version 2.0 (MPL-2.0) — https://www.mozilla.org/en-US/MPL/2.0/
- Recorded runtime build: `158.0.1-beta.41` (Windows x64, `camoufox-158.0.1-beta.41-win.x86_64.zip`, 1,320,075,455 bytes, SHA-256 `2644bd14f1cc345c768f6a70b576bcc87eb3d0bf0df54856d6fe0bbc3027515f`)
- Linux x86_64 uses the same release and license; `platformAssets.linux-x64` in `provenance.json` pins its download, size and SHA-256.
- Windows download URL: https://github.com/daijro/camoufox/releases/download/v158.0.1-beta.41/camoufox-158.0.1-beta.41-win.x86_64.zip

Under the MPL-2.0, source code for Mozilla Firefox and Camoufox patches is
available from their respective upstream repositories above. This project does
not modify Firefox/Camoufox binaries or link against Firefox internal libraries;
it launches the unmodified `camoufox.exe` or `camoufox` process out-of-process over standard
pipes/loopback sockets.

In managed single-root installations, the Camoufox runtime directory is stored
once under `<home>/engines/camoufox/158.0.1-beta.41/` (or per-user under
`%LOCALAPPDATA%/independent-windows-browser/engines/camoufox/158.0.1-beta.41/`,
or `camoufox/` inside the package, or at `WB_CAMOUFOX_PATH`) and shared across
versioned installs. Run `bin\bridge.exe --setup-camoufox` to download, verify
against the pinned SHA-256, and install the runtime automatically.
