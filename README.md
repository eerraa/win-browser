**English** | [한국어](README.ko.md)

# win-browser

A local browser that AI agents can operate through the Model Context Protocol (MCP). Give an agent a real browser window to navigate pages, fill forms, or investigate a web issue. Take over the same window when a step needs you.

[Download a release](https://github.com/eerraa/win-browser/releases/latest) · [Usage guide](https://github.com/eerraa/win-browser/blob/main/docs/usage.md) · [Contributing](https://github.com/eerraa/win-browser/blob/main/CONTRIBUTING.md)

## Why win-browser

- **Keep the person in control.** Take over a live page for sign-in, two-factor authentication, or CAPTCHA. The toolbar lets you stop automation and decide when to return control.
- **Give the agent a compact view of the page.** Text snapshots describe the page with stable element references. After an action, the agent sees changes within the view and elements that have newly entered it. Screenshots are available on request.
- **Keep browser state separate.** Each registration uses its own data directory. Camoufox supports named profiles that keep their logins and temporary sessions that clear their storage when closed.
- **Fit into standard MCP hosts.** The local launcher connects over MCP stdio and starts the browser when an action needs it.

Camoufox (Firefox) is the default engine for everyday sites. A separate registration can use the bundled Electron engine for WebHID or WebUSB devices such as a keyboard configurator.

## Install

Download the archive and matching `.sha256` file from [GitHub Releases](https://github.com/eerraa/win-browser/releases/latest). The package includes its runtime. On first setup, the launcher downloads and verifies the pinned Camoufox build.

### Windows x64

In PowerShell, run this from the download directory. It verifies the ZIP and installs under your user profile.

```powershell
$zip = 'win-browser-v0.13.0-windows-x64.zip'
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

Desktop tests ran on Ubuntu WSL2 with X11. Physical Linux desktop behavior remains unverified.

```sh
archive=win-browser-v0.13.0-linux-x64.tar.gz
sha256sum -c "$archive.sha256" &&
  mkdir -p "$HOME/.local/opt" &&
  tar -xzf "$archive" -C "$HOME/.local/opt" &&
  "$HOME/.local/opt/win-browser/bin/bridge" --setup-camoufox
```

## Connect to your agent

Add a local stdio server to your MCP host. Set the command to the full path of `bin\bridge.exe` on Windows or `bin/bridge` on Linux, pass `--mcp` as its argument, and set `WB_DATA_DIR` to an absolute path unique to that registration.

For example, on Windows using `$bridge` from the install step, run **one** of these commands for your host.

```powershell
codex mcp add win-browser --env "WB_DATA_DIR=$env:LOCALAPPDATA\win-browser-data\codex" -- $bridge --mcp

claude mcp add --scope user win-browser -e "WB_DATA_DIR=$env:LOCALAPPDATA\win-browser-data\claude" -- $bridge --mcp
```

See [host registration and upgrades](https://github.com/eerraa/win-browser/blob/main/docs/agents/build-release.md#host-registration) for additional hosts and a stable install path.

## First use

Reconnect your host or start a new session. Ask your agent to **“Open https://example.com/ and tell me the page heading.”** The agent uses `browse`, which returns a page title, a tab handle, and a compact text view of the visible part of the page. Use `snapshot:"full"` on `open` to include off-screen content.

On Windows, new browser windows open behind your work. Select the browser on the taskbar when you want to bring it forward.

For a sign-in, select **Take control** in the browser toolbar, complete the step, and select **Return to agent**. The agent can confirm the return with `list_tabs`. The toolbar stays available as you close and open browser windows. Select **Stop** to pause automation. Standard mode leaves sensitive fields such as passwords and one-time codes for you to enter.

### Optional tools

| Goal | Setup |
| --- | --- |
| Diagnose a web issue and publish a verifiable case report | Set `WB_ANALYSIS=1` to enable `analyze`. Use `analyze help` to see available actions. On Camoufox, capture a single request by its network ID or collect a full snapshot for an incident. |
| Filter, inspect, or compare masked HTTP and WebSocket traffic | Set `WB_INSPECTION=1` for network inspection with summary comparisons and on-demand detail. |
| Test a response from a registered loopback fixture | Set `WB_TRAFFIC_FIXTURE` on the Camoufox registration to enable `traffic`. |
| Work with a WebHID or WebUSB device | Add a separate `win-browser-hid` registration with `WB_ENGINE=electron` and its own `WB_DATA_DIR`. |

The [usage guide](https://github.com/eerraa/win-browser/blob/main/docs/usage.md) also covers persistent profiles, fixture breakpoints, external HTTP capture, encrypted archives, and report sharing.

## Platform and scope

- Windows x64 is the primary desktop target. On Linux, checks that require the Windows identity verification or physical input-idle helper can be refused or report an unknown result.
- The browser supports standard HTML file uploads. Native File System Access API pickers are outside the current scope.
- Traffic inspection uses bounded, masked browser evidence. External capture is scoped to an application configured by the operator.

## Contributing and license

See [CONTRIBUTING.md](https://github.com/eerraa/win-browser/blob/main/CONTRIBUTING.md) to build from source and run the tests. [AGENTS.md](https://github.com/eerraa/win-browser/blob/main/AGENTS.md) indexes the architecture and maintainer documentation.

win-browser is licensed under [Apache 2.0](LICENSE). Thanks to [Mixdog](https://github.com/tribgames/mixdog) by tribgames, whose browser helpers were the starting point for the perception and input code. See [Third-party notices](THIRD_PARTY_NOTICES.md) for Camoufox, Electron, Mixdog, and bundled dependencies.
