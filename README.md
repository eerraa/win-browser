**English** | [한국어](README.ko.md)

# win-browser

**A Windows x64 MCP browser for AI agents, with compact text diffs, explicit human handoff, and WebHID/WebUSB hardware support.**

[![Latest Release](https://img.shields.io/github/v/release/eerraa/win-browser?label=release)](https://github.com/eerraa/win-browser/releases/latest)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-0078D4.svg)](#quick-start)

> Download the latest Windows x64 package from [**GitHub Releases**](https://github.com/eerraa/win-browser/releases/latest). No Node.js install, no build toolchain, and no host-app patching required.

---

## Why `win-browser`

Most browser MCP servers either burn thousands of tokens per step on full DOM/accessibility dumps and screenshots, or run headless sessions that break real sign-ins and leave no safe way for a human to step in. `win-browser` is built around five principles:

- **Compact text diffs, not pixels**: Every page view is rendered as a bounded text snapshot with persistent `e<n>` element references. Clicks and form inputs return only the **diff** (`+` / `~` / `-`), keeping multi-step workflows cheap; screenshots are strictly opt-in (`screenshot: true`).
- **Explicit human-in-the-loop in the same window**: New browser windows open behind your working window and leave keyboard input there. Select the browser on the taskbar to bring it forward. When a login, 2FA, or CAPTCHA appears, click **Take control** (or let the agent call `handoff`) and interact directly in the exact same live page. An agent can never take control back or auto-resume a **Stop**.
  - On **Camoufox (default)**, the Agent Control capsule mounts directly into Firefox's native `#nav-bar` (0 px height change, zero webpage DOM injection) and pauses on unexpected trusted page input. If Firefox hasn't confirmed the mount, win-browser retries automatically.
  - On **Electron (`win-browser-hid`)**, a native top toolbar and a transparent input shield cover the page during automation and lift cleanly on handoff.
- **Right engine per job**:
  - **Camoufox (patched Firefox 158, default)** for ordinary interactive websites, sign-in compatibility, named persistent profiles, native `alert`/`confirm`/`prompt`, and Juggler + read-only Firefox RDP DevTools.
  - **Electron 44.9.1 (bundled, explicit opt-in via `WB_ENGINE=electron`)** for physical hardware workflows over **WebHID / WebUSB** (such as VIA/QMK keyboard configurators and USB/HID tools).
- **Own profiles only — never touches your personal browser**: Profiles live strictly under your configured `WB_DATA_DIR`. `win-browser` never copies cookies, accounts, or profiles from Chrome, Edge, or Firefox, and protects named persistent Camoufox profiles (`default`, `work`, `personal`, or custom slugs) with atomic PID locks.
- **Contained & fail-closed**: A native Windows launcher (`bin\bridge.exe`) runs every child inside a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object so no orphan browser processes survive when the MCP host exits. Companions start lazily on the first operational call and communicate over a per-connection named pipe authenticated with an in-memory 32-byte PSK.

---

## Architecture

```mermaid
flowchart LR
  Host["MCP Host<br/>(Claude Code, Codex, Pi, Antigravity, ...)"] -->|stdio MCP| Bridge["bin/bridge.exe --mcp<br/>(Windows Job Object + MCP Gateway)"]
  Bridge <-->|"Named Pipe<br/>(32-byte in-memory PSK)"| Comp["Lazy Browser Companion<br/>(spawned on first action)"]
  Comp -->|"default (WB_ENGINE=camoufox)"| CFX["Camoufox / Firefox 158<br/>Juggler Pipe + local RDP<br/>Native #nav-bar Control Bar"]
  Comp -->|"explicit (WB_ENGINE=electron)"| EL["Electron 44.9.1 / Chromium<br/>CDP + Input Shield<br/>WebHID / WebUSB Hardware"]
```

- **Bundled Electron (`runtime\`)** doubles as the zero-prerequisite Node runtime (`ELECTRON_RUN_AS_NODE=1`) for the MCP gateway, the Camoufox companion, and `--setup-camoufox`, as well as the explicit WebHID/WebUSB browser engine.
- **Shared Camoufox (`engines\camoufox\158.0.1-beta.41`)** is provisioned once outside the versioned package so updates stay ~152 MB instead of re-downloading ~1.32 GB on every release.

---

## Quick Start

### 1. Download & verify the Windows x64 package

Download `win-browser-v0.11.0-windows-x64.zip` and `win-browser-v0.11.0-windows-x64.zip.sha256` from [GitHub Releases](https://github.com/eerraa/win-browser/releases/latest), verify the digest, and extract to e.g. `C:\Tools\win-browser`:

```powershell
(Get-FileHash .\win-browser-v0.11.0-windows-x64.zip -Algorithm SHA256).Hash.ToLower()
Get-Content .\win-browser-v0.11.0-windows-x64.zip.sha256
```

### 2. Provision the pinned Camoufox 158 runtime (one-time)

Open PowerShell inside the extracted `win-browser` folder and run:

```powershell
& .\bin\bridge.exe --setup-camoufox
```

This downloads the pinned upstream Windows x64 Camoufox build (`v158.0.1-beta.41`, ~1.32 GB) from [`daijro/camoufox`](https://github.com/daijro/camoufox), verifies its exact byte size, SHA-256, and archive entries before extraction, and installs it under `%LOCALAPPDATA%\independent-windows-browser\engines\camoufox\158.0.1-beta.41` (or `<home>\engines\camoufox\158.0.1-beta.41` in a [managed single-root install](https://github.com/eerraa/win-browser/blob/main/docs/usage.md#upgrading-with-the-managed-single-root-layout)).

> **Offline install**: Download `camoufox-158.0.1-beta.41-win.x86_64.zip` separately and run:
> `& .\bin\bridge.exe --setup-camoufox --zip "C:\path\to\camoufox-158.0.1-beta.41-win.x86_64.zip"`

### 3. Register in your MCP host

Give each host its own absolute `WB_DATA_DIR`.

<details open>
<summary><strong>Claude Code / Codex / Pi (CLI)</strong></summary>

```powershell
$bridge = 'C:\Tools\win-browser\bin\bridge.exe'
$data   = "$env:LOCALAPPDATA\independent-windows-browser"

# Claude Code
claude mcp add --scope user win-browser -e "WB_DATA_DIR=$data\claude-code" -- $bridge --mcp

# Codex
codex mcp add win-browser --env "WB_DATA_DIR=$data\codex" -- $bridge --mcp

# Pi
pi mcp add win-browser --env "WB_DATA_DIR=$data\pi" -- $bridge --mcp
```

</details>

<details>
<summary><strong>Antigravity & Generic MCP Hosts (JSON)</strong></summary>

In **Antigravity**, open **MCP Servers → Manage MCP Servers → View raw config** (`~/.gemini/config/mcp_config.json`) and merge this entry (or use the same `command` / `args` / `env` in any stdio MCP host):

```json
{
  "mcpServers": {
    "win-browser": {
      "command": "C:\\Tools\\win-browser\\bin\\bridge.exe",
      "args": ["--mcp"],
      "env": {
        "WB_DATA_DIR": "C:\\Tools\\win-browser-data\\antigravity"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Optional: Add WebHID / WebUSB hardware registration (<code>win-browser-hid</code>)</strong></summary>

Because Firefox does not implement WebHID/WebUSB, register a second pinned server with `WB_ENGINE=electron` and a separate `WB_DATA_DIR` when you need physical device workflows (such as VIA/QMK keyboard configurators):

```powershell
claude mcp add --scope user win-browser-hid `
  -e WB_ENGINE=electron `
  -e "WB_DATA_DIR=$env:LOCALAPPDATA\independent-windows-browser\claude-code-hid" `
  -- "C:\Tools\win-browser\bin\bridge.exe" --mcp
```

Both registrations use lazy companion startup (`companionState: "not-started"`), so idle registrations consume zero browser processes.

</details>

### 4. Verify

Reconnect or start a new session in your host, then ask your agent to call `browse` with `status` and open `https://example.com/`. A working setup returns `state: "connected"` with `engine: "camoufox"` and opens the page with a compact text result like:

```text
executed open tab=t1 snap=s1 session=ctx1 name="Default"
url https://example.com/
title "Example Domain"
e1 heading "Example Domain"
e2 link "More information..."
```

*(If Camoufox has not been provisioned yet, the MCP server still connects cleanly: `status` reports the exact `--setup-camoufox` command, and `open` fails with `CAMOUFOX_NOT_INSTALLED`.)*

---

## The `browse` Tool

The `browse` MCP tool has 33 actions.

| Category | Actions |
| --- | --- |
| Pages & tabs | `open`, `navigate`, `list_tabs`, `close_tab` |
| Isolated sessions & persistent profiles | `list_profiles`, `create_session`, `list_sessions`, `close_session` |
| Observation & reading | `observe`, `read`, `evaluate` |
| Agent DevTools (compact JSON) | `console`, `network`, `inspect`, `performance` |
| Input & forms | `click`, `fill`, `type`, `press`, `select`, `scroll` |
| Uploads, downloads & dialogs | `upload`, `downloads`, `handle_dialog` |
| Native requests & permissions | `requests`, `respond`, `permissions` |
| Visibility, handoff & teardown | `hide`, `show`, `handoff`, `status`, `revoke` |
| Sandboxed multi-step script | `run` |


## Local fixture responses

To pause after the server responds, have the registered fixture send `X-WB-Fixture-Break: response` on a plain text or JSON response. Arm `traffic` with `{"action":"arm","tabId":"t1","effect":"break","phase":"response"}`. On the breakpoint signal, `browse network` shows the server status. Resolve with `continue` to deliver the original response. Stop, handoff and expiry also release it without another request.

To edit a held response, the fixture also sends `X-WB-Fixture-Edit: data-v1`, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. For example, resolve with `{"action":"resolve","tabId":"t1","ruleId":"rule1","effect":"edit","status":503,"label":"maintenance","body":"try later"}`. The page receives the new status, `X-WB-Fixture-Label` and body. For variable-length edits, serve the original as an uncompressed chunked response. A declared Content-Length requires a replacement of the same byte length. Bodies are UTF-8 text or JSON, up to 8192 bytes. To test cookie handling, the fixture can issue `Set-Cookie: wb_fixture_sample=baseline; Path=/sample; SameSite=Strict; HttpOnly` with its registered path in place of `/sample`. Set `sampleCookie` to `alternate` to change that sample cookie. A snapshot retains the server status and lists the edited fields under `modifiedBy`.

If Firefox cannot confirm cancellation of a held fixture request, the network record shows an uncertain outcome. Resume checks the cancellation again before returning control to automation.

Set `WB_TRAFFIC_FIXTURE` on a Camoufox registration to a data URL such as `http://127.0.0.1:8080/sample`. Open the fixture origin in a temporary session. Call `traffic` with `{"action":"arm","tabId":"t1","body":"under maintenance"}` to supply the next matching GET fetch or XHR in that tab. `browse network` shows the rule in `modifiedBy`. The rule expires after 30 seconds, on Stop or on handoff. Choose `effect:"delay"` with `delayMs` (1–3000), `effect:"close"` or `effect:"break"` to exercise those paths. After a breakpoint signal, call `traffic` with `action:"resolve"`, the tab and rule IDs, and `effect:"continue"`, `"close"` or `"fulfill"`.

Use `effect:"throttle"` and `bytesPerSecond` (16384–16777216) to limit one matching download. Other requests in the tab keep their original rate.

For a public test response whose server sends `X-WB-Fixture-Data: replayable`, `traffic` accepts `{"action":"send","tabId":"t1","from":"n2","accept":"application/json"}`. It issues one credential-free GET. Set `language` to `en` or `ko` to select the Accept-Language header. To read just the response metadata, add `"method":"HEAD"`. The original response must also list `HEAD` in its `Allow` header. Either choice spends that network record once. `replayOf` identifies its source.

## Opt-in DevTools analysis

Add `WB_ANALYSIS=1` to the MCP registration's environment and start a new
connection. The default registration exposes `browse`. With analysis enabled,
use `analyze {action:"help"}` for the action catalog and `analyze {action:"status"}`
for engine capabilities. Both work before a browser starts.

Open a page with `browse`, then call
`analyze {action:"report",op:"export",tabId:"t1"}` with its actual tab ID. The
tool returns a directory relative to `WB_DATA_DIR`. It contains HAR 1.2 and a
manifest. Camoufox also writes WebSocket frame metadata. Electron reports
`webSocketFrames:"unsupported"`.

The default export omits bodies. `bodies:true` includes eligible complete JSON
up to 16 KiB per body, with best-effort masking. A connection can publish up to
20 bundles of 4 MiB each. Stop, handoff or a tab closing during export cancels
publication. Explicitly temporary sessions are ineligible. Completed bundles
stay on disk after disconnect, and browser uploads refuse them.

### Investigate recorded behavior on Camoufox

1. Perform the workflow through `browse` and call
   `analyze {action:"snapshot",tabId:"t1",bodies:true,sources:true}` at each point
   you want to compare. Both switches are optional. A snapshot holds up to 200
   terminal HTTP records and 200 console records from the tab.
2. Use `list` with `snapshotId` and `kind:"network"` or `kind:"console"`, or select `kind:"websocket"` for connection times, frame counts and recent frame metadata. Capture with `bodies:true` to include small masked JSON frames.
   Add `filter:{"text":"example"}` to find a literal in captured fields and masked JSON, or in console messages and frame locations.
   Take an evidence ID from the result. Use `get` to read the record again
   or request its masked JSON body or shape. Use `compare` with two
   `{snapshotId,id}` selectors from the same tab and session. Console detail
   shows request candidates by frame, document and companion receipt time.
   The candidate links support correlation. The cause of an exception may
   remain unknown. To compare final response bodies after a redirect, use the
   evidence ID of the last hop. Comparisons omit unmeasured timing phases.
3. Call `source` with `snapshotId` and a `stackFrame` from console detail.
   Before capture, place the matching non-indexed Source Map v3 in
   `WB_DATA_DIR/analysis-sources/<sha256>.map`. Use the SHA-256 of the generated
   script's content-decoded bytes. Analysis reads this local asset and reports
   the generated position, map status and original position when available.
   If the map is unavailable, cite the generated position with that limitation.
   HTTP correlation identifies observed response bytes. The stack location
   is reported by the page. Request `contextLines` for masked embedded source.
4. To publish the cited records, call
   `analyze {action:"report",op:"export",snapshotId,evidenceIds}`. The report
   includes HAR and an evidence index. Set `bodies:true` to include eligible
   JSON already saved in the snapshot.

The connection holds up to four snapshots. They survive navigation in the same
tab and become readable again after a person resumes or returns control. Stop
and handoff interrupt work in progress. Closing the tab or connection discards
its snapshots. Explicitly temporary sessions allow in-memory investigation.
Electron supports the tab-based HTTP report and reports investigation as
`unsupported`.

### Investigate an incident in a case

1. `analyze {action:"case",op:"open",title:"…"}` returns a `caseId`. Add `caseId` to
   `snapshot` calls; the case keeps those snapshots past the four-snapshot limit and
   after their tab closes (temporary sessions excepted).
2. Add what the browser cannot see with `attach`: `report` for what the user said
   (request ID, error code, time), `view` for the text of the page you last observed,
   `operatorLog` for `WB_DATA_DIR/analysis-inbox/<slug>.jsonl` (masked server log, one
   JSON object per line with `time`, `requestId`, `method`, `path`, `status`,
   `errorCode`, …) and `scenario` for `WB_DATA_DIR/analysis-scenarios/<slug>.json`.
3. `correlate` states per layer what was found and what is missing, for example a
   sign-in request the browser did not record because a person was in control.
   `compare` with `caseId` works across tabs and sessions; `scope:"snapshots"`
   compares two whole snapshots. `reproduce` judges baseline, fault and fixed attempts
   (`snapshot` with `run`) against the scenario.
4. `report {op:"publish",caseId,findings}` writes a sealed report. Findings are
   `observation`, `inference` (with `confidence`) or `gap` and cite evidence IDs.
   To correlate application-specific request IDs, add e.g. `"correlationHeaders":["X-Order-ID"]` to `browser-policy.json`. Matching uses recorded identifier values and respects field masks.
   Use `case {op:"view",caseId,text:"ORDERS_SCOPE"}` to locate a term across attached snapshots, operator logs and other case records. The result includes evidence IDs or log file and line references.
   Camoufox network evidence includes observed Set-Cookie attributes such as HttpOnly and SameSite. Cookie names, values and paths stay private.
   Place a HAR 1.2 file in `analysis-inbox/<slug>.har` and call `attach {caseId,har:"<slug>"}` to import HTTP metadata. Each returned record points to its source file digest and entry index.
   Use `case {op:"mark",caseId,id,text}` to mark an HTTP record and add an optional comment. `unmark` removes the mark. Publishing includes the marked record and labels the note as agent-authored.
   In `report.md`, the request waterfall groups cited requests by snapshot and shows start offsets and durations in milliseconds. Each group counts response status classes and gives the minimum, average and maximum measured duration. Missing measurements are counted separately and shown as a question mark in the timeline.
   To share a report with later connections, copy its folder to
   `WB_DATA_DIR/analysis-library/`; `report {op:"verify"}` then checks it on either
   engine without starting a browser. `SHA256SUMS` also verifies with standard tools.

---

To inspect an external client's requests to a local HTTP server, run `bin\bridge.exe --reverse-http 8765 8080` in a terminal. Point the client at `http://127.0.0.1:8765` while the server listens on port 8080. The terminal prints JSON lines with method, upstream status, observed entity byte counts and elapsed milliseconds. The proxy streams the original bodies. For a terminal client using explicit HTTP proxy addressing, start the same listener with `--local-http-proxy 8765 8080` and run `curl --noproxy "" --proxy http://127.0.0.1:8765 http://127.0.0.1:8080/sample`. To save the observed outcomes for a case, append a new filename such as `capture.har` to the launcher command. End standard input to publish the HAR and close the listener. Capture retains up to 100 outcomes, with URLs stripped of query strings and counts for omitted rows. On Linux use `bin/bridge`.

For a local HTTPS app, use `bin\bridge.exe --reverse-https 8765 8443 <listener-cert.pem> <listener-key.pem> <upstream-ca.pem> [capture.har]` with absolute PEM paths. Point the client at `https://127.0.0.1:8765` and configure it to trust the listener certificate. The app at `127.0.0.1:8443` must present a certificate valid for that IP and trusted by the supplied CA. The same outcome logging, HAR and stdin shutdown behavior applies.

For an operator-managed application at another address, use `bin\bridge.exe --reverse-app <absolute-config.json> [capture.har]`. A minimal config is `{"version":1,"listener":{"address":"127.0.0.1","origin":"http://127.0.0.1:8765"},"upstream":{"address":"192.0.2.20","origin":"https://app.example.com"}}`. Replace the upstream values with the application's reachable IP and service origin. The proxy connects to that IP and verifies HTTPS for the origin's hostname. Add an absolute `upstream.ca` PEM path for a private CA. For a non-loopback client listener, set `listener.address` to the intended interface and use its HTTPS origin with absolute `listener.cert` and `listener.key` PEM paths. Configure the application to accept the listener's browser origin if it performs its own origin checks.

Use a new `.zip` destination to encrypt the projected live HAR at shutdown. A controlling process should write one password line to the launcher’s piped stdin, keep the pipe open while clients send requests, and close it to publish. To reopen the archive, pipe the same password to `bin\bridge.exe --archive open capture.zip restored.har`.

To preserve entity bytes for selected exchanges, add `"archiveEntities":[{"method":"POST","path":"/trace"}]` to the version 1 `--reverse-app` config and use an HTTPS upstream and a new `.zip` destination. Routes match the method and the literal path before the query. Have the app send `X-WB-Capture-Entities: v1` in its final response for each exchange it approves. The archive keeps complete entities up to 64 KiB per direction and 2 MiB total. After opening the archive, the restored HAR contains the original body bytes as base64 under `_captureEntities`, including any content encoding. Case import reads the HTTP metadata.

To share a verified case report locally, copy its folder into `WB_DATA_DIR/analysis-library` and run `bin\bridge.exe --serve-reports 8766` with an absolute `WB_DATA_DIR`. In `analysis-library/access.json`, use `{"users":[{"name":"reviewer","tokenSha256":"<digest>","reports":{"<reportId>":"evidence"}}]}`. Generate a random 32-byte token, encode it as 64 lowercase hex characters and store the SHA-256 of that string in the file. The client sends that string as a Bearer token. `GET /reports` lists its grants, `GET /reports/<id>` returns findings, and `GET /reports/<id>/evidence` returns the verified report. Grant `summary` for findings alone. Editing the file revokes access on the next read.

On an operator-managed host, run `bin/bridge --serve-reports-https <bind-ip> https://reports.example.com:8766 <cert.pem> <key.pem> --standalone`. On Windows the executable is `bin\bridge.exe`. Use an IP assigned to the host, an HTTPS origin that clients can resolve and reach, and absolute PEM paths for the certificate chain and key. Clients verify the certificate for the configured hostname and send the same Bearer tokens. Run the command under a process supervisor with access to the library and PEM files. Use `--standalone` when the supervisor provides closed stdin.

To password-protect an existing HAR or SAZ (up to 32 MiB), use a terminal with a password prompt. In PowerShell 7 run `Read-Host -MaskInput | & .\bin\bridge.exe --archive seal trace.har trace.zip`. To restore the original bytes run `Read-Host -MaskInput | & .\bin\bridge.exe --archive open trace.zip restored.har` with the same password. The destination must be new and its filesystem must support hard links. Substitute `.saz` for a Fiddler archive.

Add `"format":"saz"` to an `analyze` report export to include `session.saz`. Fiddler reads these HTTP/1.1 representations of the projected HAR. Session comments identify the rendering, and `win-browser.json` records omissions and the engine-reported protocol.

For Fiddler sessions, place an unencrypted SAZ in `analysis-inbox/<slug>.saz` and call `analyze` with `{"action":"attach","caseId":"…","saz":"<slug>"}`. Use the returned IDs to read the session method, projected target, status, original archive digest and numeric session ID.

Set `WB_HANDOFF_HTTP=1` on a registration to record up to 32 HTTP outcomes per tab while the person has control. The toolbar shows the setting. After returning control, call `browse` with `{"action":"network","tabId":"t1"}` to see the original observed method and status (or failure) in `handoffHttp`. Stop suspends this collection. URLs, credentials and bodies from handoff stay private.

When the engine links redirects during one handoff, `handoffHttp.redirectChains` gives the zero-based indices of their observed method and status rows.

Set `WB_INSPECTION=1` on a registration to inspect masked traffic. List `browse` network rows, then pass `{"action":"network","tabId":"t1","id":"n1","inspection":{"op":"read","view":"hex"}}`. Use `side:"request"` for submitted data, `op:"compare",otherId:"n2"` for two rows, or omit the outer id and use `{"op":"search","header":"content-type","body":"example"}` for literal matches. Pass the returned `nextBefore` as `before` for older rows. Hex labels identify entity bytes or projected UTF-8. Binary codecs expose structure. Comparison checks the original header values and body from two records in this tab. A token rotation can give `verdict:"different"` even when `visibleVerdict:"visible-equal"`. Inspect `source.headers.changedNames` and `source.body` for the evidence. Use `view:"source"` for unchanged original text or `view:"source-hex"` for its verified bytes. A decoded CDP string has no original hex. Protected values and opaque binaries can be compared by their private fingerprints.

For WebSocket rows on Camoufox or Electron, inspection reads the latest outgoing or incoming data message according to `side`. The comparison verdict between two sockets covers those messages, with upgrade headers reported separately. Binary messages up to 16 KiB support private byte comparison. Explicit `codec:"messagepack"` and `codec:"protobuf"` views show bounded structure when the registration has no custom field masks.

HTTP inspection reports the header source in `headerCoverage`. A verified HTTP/1 header block or Firefox's original field list can preserve duplicate rows. Redirect headers can be inspected by their own record ID. During cache revalidation, `headers.status` may report 304 and `bodyScope` identifies the cached entity.

On Electron, `bodyEvidence:"cdp-response-stream"` identifies a verified response stream used for byte comparison. It covers the entity after decompression and before character decoding. Ordinary body reads use the engine's text view with the existing masks.

To inspect named HTTP Protobuf or gRPC fields, compile an owned schema with `protoc --include_imports --descriptor_set_out=schema.binpb …`. Put the file in `<WB_DATA_DIR>/inspection-schemas` and rename it to its lowercase SHA-256 followed by `.binpb`. In that directory, add `manifest.json` with `{"version":1,"routes":[{"origin":"https://api.example.com","pathname":"/example.Service/Read","method":"POST","side":"response","codec":"grpc","descriptor":"<sha256>","message":"example.ReadReply"}]}`. Use `codec:"protobuf"` for a Protobuf HTTP entity or add a separate `side:"request"` route for its input type. The browser's observed MIME must match. A new connection loads the manifest before recording.

Use `WB_MASK_FIELDS=x-customer,account` on the MCP registration to mask additional HTTP headers, JSON fields and schema field names or aliases. Unstructured bodies are withheld when field rules are set.

## Safety Model & Configuration

- **Default `standard` mode**: Password, OTP, card, and other sensitive inputs refuse non-empty agent `fill`/`type` (`SENSITIVE_INPUT_REFUSED`), and `evaluate`/`console(expression)` are blocked whenever secrets are present (`SENSITIVE_PRESENT`). Use `handoff` for sensitive sign-ins, CAPTCHA, and 2FA.
- **Explicit `elevated` opt-in**: Only a human can opt in (via `WB_AUTOMATION_MODE=elevated`, `browser-policy.json`, or the 1-click **Elevate** button on the browser toolbar). Masking, `SENSITIVE_PRESENT`, manual CAPTCHA handoff, and 1-click one-way **Revert** stay enforced.
- **Environment variables**:

| Variable | Required | Values / Default | Purpose |
| --- | --- | --- | --- |
| `WB_DATA_DIR` | **Yes** | Absolute directory path | Per-host profiles, downloads, and `user-preferences.json` |
| `WB_ENGINE` | No | `camoufox` (default) \| `electron` | Override engine configured in `browser-policy.json` |
| `WB_ANALYSIS` | No | `0` (default) \| `1` | Enable the separate `analyze` tool for this registration |
| `WB_AUTOMATION_MODE` | No | `standard` (default) \| `elevated` | Pin automation mode (overrides policy and saved toolbar preference) |
| `WB_PERSISTENT_PROFILE` | No | `1` (default) \| `0` / `false` | Enable or disable persistent Camoufox profiles on disk |
| `WB_CAMOUFOX_PATH` | No | Absolute path to `camoufox.exe` or dir | Explicit override for a custom Camoufox binary |

- **Policy file (`browser-policy.json`)**: Loaded once at connection start from the package folder. Ships with `"mode": "delegated"` for `hid`, `usb`, `notifications`, and `geolocation`; change to `"manual"` or `"disabled"` before starting the server if desired.

For full details on persistent profiles, human handoff & return recovery, DevTools redaction, the sandboxed `run` runner, managed single-root `current` junction upgrades, and `elevated` guardrails, see [**Usage & Operational Reference (`docs/usage.md`)**](https://github.com/eerraa/win-browser/blob/main/docs/usage.md).

---

Linux x86_64 candidates use X11 for desktop checks. Electron has no native identity verification or physical input-idle helper on Linux. Requests requiring verification are denied, and return checks that need physical idle evidence report it as unknown.

## Limitations

- Windows x64 only for now. macOS and Linux are planned and ship once they are verified on those systems.
- File System Access API pickers (`showOpenFilePicker`, `showSaveFilePicker`, `showDirectoryPicker`) are not supported; standard DOM `<input type="file">` uploads are supported (local drive paths only — UNC `\\server\share` paths are rejected).
- `window.prompt()` works natively in Camoufox, but is unsupported in Electron 44.9.1 (`alert` and `confirm` work in both).
- Agent DevTools records passively. The opt-in `traffic` tool handles request and response breakpoints for a registered local data fixture. JavaScript debugger stepping and raw cookie or storage inspection are planned.

---

## Building from Source & Contributing

See [**`CONTRIBUTING.md`**](https://github.com/eerraa/win-browser/blob/main/CONTRIBUTING.md) for prerequisites (Node.js ≥ 22.19, MinGW-w64 `g++`), build/test commands, and [**`AGENTS.md`**](https://github.com/eerraa/win-browser/blob/main/AGENTS.md) for the full architecture and engineering documentation under `docs/agents/`.

---

## Acknowledgments

Thanks to [Mixdog](https://github.com/tribgames/mixdog) by tribgames. Its browser helpers for actionability, the CDP execution fence, semantic matching, snapshot scripts and stable element rectangles were the starting point of this project's perception and input code.

## License & Third-Party Notices

Licensed under the [**Apache License 2.0**](LICENSE).

This project includes an independent fork of select browser helpers from Mixdog 1.3.4 (Apache-2.0), bundles Electron 44.9.1 (MIT / Chromium notices) as its Node runtime and WebHID/WebUSB fallback, and drives unmodified Camoufox 158 (MPL-2.0) out-of-process. See [**`THIRD_PARTY_NOTICES.md`**](THIRD_PARTY_NOTICES.md) and `licenses/` for full provenance and redistribution notices.
