**English** | [한국어](README.ko.md)

# win-browser

A local browser for AI agents that keeps token use low. Through the Model Context Protocol (MCP), `browse` opens a real page and returns the visible content as text with stable element references. After an action, it reports changes by default. For web investigations, `analyze` provides summaries and lets the agent retrieve the evidence it needs.

Camoufox (Firefox) is the default for browsing and investigations. The bundled Electron engine is available through a separate registration for WebHID and WebUSB devices.

[Usage guide](https://github.com/eerraa/win-browser/blob/main/docs/usage.md)

## Install

Download the archive for your platform and its matching `.sha256` file. The setup command downloads and verifies the pinned Camoufox build. [GitHub Releases](https://github.com/eerraa/win-browser/releases/latest)

### Windows x64

Run these PowerShell commands from the download directory.

```powershell
$zip = 'win-browser-v0.14.2-windows-x64.zip'
$expected = ((Get-Content -Raw -LiteralPath "$zip.sha256").Trim() -split '\s+')[0]
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) {
    throw 'SHA-256 mismatch'
}

$installRoot = Join-Path $env:LOCALAPPDATA 'Programs'
Expand-Archive -LiteralPath $zip -DestinationPath $installRoot
$bridge = Join-Path $installRoot 'win-browser\bin\bridge.exe'
& $bridge --setup-camoufox
```

### Linux x86_64

Linux desktop testing covers Ubuntu WSL2 with X11.

```sh
archive=win-browser-v0.14.2-linux-x64.tar.gz
sha256sum -c "$archive.sha256" &&
  mkdir -p "$HOME/.local/opt" &&
  tar -xzf "$archive" -C "$HOME/.local/opt" &&
  "$HOME/.local/opt/win-browser/bin/bridge" --setup-camoufox
```

## Connect to your agent

Register the installed launcher as a stdio server in your MCP host. Use the absolute path to `bin\bridge.exe` on Windows or `bin/bridge` on Linux, pass `--mcp`, and give each registration its own absolute `WB_DATA_DIR` for browser state.

For example, on Windows using `$bridge` from the install step, run **one** of these commands for your host.

```powershell
codex mcp add win-browser --env "WB_DATA_DIR=$env:LOCALAPPDATA\win-browser-data\codex" -- $bridge --mcp

claude mcp add --scope user win-browser -e "WB_DATA_DIR=$env:LOCALAPPDATA\win-browser-data\claude" -- $bridge --mcp
```

For other hosts or a stable path across upgrades, see the registration guide. [Host registration](https://github.com/eerraa/win-browser/blob/main/docs/agents/build-release.md#host-registration)

## First use

Reconnect your MCP host or start a new session. Ask your agent to **“Open https://example.com/ and tell me the page heading.”**

On Windows, new browser windows open behind the app you are using and page actions keep focus in that app. The `show` action restores a minimized window in the background and preserves any pause. Select the browser on the taskbar to bring it forward. On Linux, Electron waits for the window manager to confirm restoration of a minimized window.

For repeated actions in `run`, use `await page.waitForText("Saved")` for a delayed confirmation or `await page.locator("#status").innerText()` for a visible status control. Camoufox checks navigation and structural changes together. An explicit wait covers changes that start later.

When a page asks for a password, one-time code, or CAPTCHA, use **Take control** to complete it in the same window, then select **Return to agent**. Select **Stop** to pause automation.

After an unexpected Camoufox companion exit, check `browse status`. If `recovery.available` is true, `browse recover` with that `connectionId` prepares a fresh browser in the same MCP session. Open fresh tabs and keep the disk profiles. Calls that were running at the time may already have executed. When recovery is unavailable, the host controls reconnection.

## Investigate a web issue

Set `WB_ANALYSIS=1` on your Camoufox registration and reconnect. After reproducing the problem, ask your agent to find the failing request and produce a report someone else can verify. [DevTools analysis guide](https://github.com/eerraa/win-browser/blob/main/docs/usage.md#opt-in-devtools-analysis)

Camoufox console reads include JavaScript values such as `undefined` and `null`.

## Contributing and license

The contribution guide covers building from source and running tests. [Contributing](https://github.com/eerraa/win-browser/blob/main/CONTRIBUTING.md)

win-browser uses the Apache 2.0 license. Its perception and input code builds on Mixdog by tribgames. [License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
