**English** | [한국어](usage.ko.md)

# Usage & Operational Reference

Reference for browser sessions, manual control, configuration, traffic inspection, incident analysis, and upgrades.

## Page views

`browse open` returns the on-screen text view with element refs and a summary of off-screen items. Use `snapshot:"full"` to include off-screen content within the snapshot budget, or `snapshot:"none"` to skip the view. On an open tab, use `observe` with `find` for specific elements or `mode:"full"` for the full text snapshot.

---

## Persistent Profiles & Isolated Sessions

`win-browser` never copies profiles or cookies from Chrome, Edge, or Firefox. All browser state lives under `WB_DATA_DIR`.

- **Named persistent profiles (Camoufox)**:
  - Pre-seeded slugs: `default`, `work`, `personal` (plus any custom lowercase slug you create).
  - Stored at `WB_DATA_DIR\profiles\camoufox-<slug>\` and protected by an atomic `.lock` file so two live connections never corrupt the same Firefox profile.
  - If a second connection starts without specifying a profile while `default` is locked, it automatically falls back to an isolated temporary profile (`ephemeral-busy`).
  - Idle zero-tab non-default persistent profiles automatically reclaim their Firefox process into `runtimeState: "dormant"` while retaining disk logins and the `.lock`, waking transparently on the next `open { sessionId }`.
  - `close_session` on a persistent profile detaches the session and releases the lock while keeping disk logins intact (`storagePreserved: true`).
- **Temporary isolated sessions (Camoufox & Electron)**:
  - `create_session { name? }` (omitting `profile`) creates an empty session (`ctx<n>`) with isolated cookies, `localStorage`, `IndexedDB`, Service Workers, Cache Storage, and HTTP cache.
  - `close_session` or connection teardown clears all temporary session storage and cancels pending downloads for that session.
  - Limits per connection: up to 16 temporary sessions (including closed ones) and up to 32 open tabs across all sessions.

```javascript
browse({ action: "list_profiles" });
browse({ action: "create_session", profile: "work", name: "Work Account" });
browse({ action: "create_session", name: "Clean Temp" });
browse({ action: "open", sessionId: "ctx2", url: "https://example.com/" });
browse({ action: "close_session", sessionId: "ctx2" });
```

---

## Human Handoff, Stop & Return Recovery

- **Background windows.** On Windows, Camoufox and Electron put new windows behind your work. Agent page actions preserve keyboard focus in the working app. The first open and `show` highlight the taskbar. Use the taskbar to raise a window. The `show` action restores a minimized window behind your work at its saved size and position. Only the person can resume paused automation.
- **Control capsule** (identical across Camoufox `#nav-bar` and Electron toolbar):
  - **Take control** (`직접 조작`) / **Return to agent** (`에이전트에게 돌려주기`) / **Return all** (`모두 반환`) / **Stop** (`중지`) / **Elevate · Revert** (`권한 상승 · 권한 해제`) / **Disconnect** (`연결 종료`, guarded by a native Cancel-default confirmation dialog).
  - Closing a browser window with `×` keeps the MCP connection alive. An unexpected Camoufox browser exit closes its tabs. The next `open` can restart that profile after safe cleanup. After a companion exit, `browse status` reports whether `recover {connectionId}` can prepare a fresh browser. **Disconnect**, `revoke` and loss of the MCP stdio connection are terminal.
- **Privacy boundary during handoff**: While the user has control of a tab, the agent cannot read, capture, or send input to that tab, and navigations, popups, dialogs, downloads, and DevTools records created during handoff are never exposed to the agent (even after return). Any field typed by the user during handoff remains marked sensitive after return.
- **Checking return.** After the person returns control, check the same tab in `list_tabs`. When it shows `mode:"automation"` and `paused:null`, call `observe` for fresh element refs.
- **Native requests.** Call `requests` for pending file pickers, dialogs or permission offers on a tab. Check `status.capabilities` for the types the current engine supports.
- **Picker safety**: Native date, color, `<select>`, and `<datalist>` choosers render outside the shield. If a user picks a value during automation, automation pauses safely (`unexpected-page-input`) until **Resume agent** is clicked.
- **Failed return recovery**: If returning control times out or detects held keys/buttons (`CONTROLS_HELD`), the toolbar shows **Return failed** and **Retry return** (`list_tabs` exposes `returnFailure.stage` / `code`). Release any held key or button and click **Retry return**. The agent can never reclaim control or auto-resume a Stop.
- **Human DevTools**: While you have control, you can open DevTools via the window menu (`Alt` → `Open DevTools (while you have control)`). It automatically closes when control returns to the agent.

---

## Sandboxed `run` Script Runner

`run` executes a short Playwright-like script (e.g. `page.getByRole('button', { name: 'Save' }).click()`) in an isolated, network-less hidden sandbox (dead proxy, WebRTC disabled, no Node.js access, nonce-checked bridge).

- Every bridge operation runs through the exact same validation, single-dispatch fence, and disposition checks as an individual `browse` call.
- A `not-executed` step throws a catchable error; an `uncertain` step, human `Stop`/handoff, or deadline (default 60 s, max 100 s) immediately seals and terminates the run without replaying uncertain input.
- Native dialogs or file chooser requests opened by a step remain pending after `run` finishes so the agent can answer them via `handle_dialog` / `respond`.

---

## Agent DevTools (`console`, `network`, `inspect`, `performance`)

DevTools reads return compact JSON without screenshots or DOM snapshots, and work alongside the main action lane:

- **Camoufox**: Combines Juggler pipe events with a narrow local read-only Firefox DevTools RDP loopback connection.
- **Electron**: Uses the page's own CDP session.
- **Redaction & privacy**: Best-effort redaction replaces recognized cookies, auth headers, `Bearer` values, tokens, and password fields with `[redacted]`. Entries generated while any window of the same session is in human handoff are withheld (tracked by cumulative `withheld` count and `withheldReason`, distinct from buffer `dropped` and per-response `omitted`).
- **Buffers**: Up to 500 console entries and 1,000 network entries per page.
- **`console(expression)` vs `evaluate(world:"page")`**: `console` expression reads run best-effort side-effect-free (2 s timeout); `evaluate` with `world: "page"` explicitly runs in the page's JavaScript environment. Both are refused whenever sensitive inputs are present (`SENSITIVE_PRESENT`) or a dialog is open.

---

## Explicit `elevated` Automation Mode

Default mode is `standard`. You may explicitly opt into `elevated` mode when you want an agent to automate test/service sign-ins (passwords, OTP):

1. **Environment variable (highest precedence)**: `WB_AUTOMATION_MODE=elevated` (setting `standard` pins standard mode and blocks toolbar elevation).
2. **Policy file**: Add `"automationMode": "elevated"` to `browser-policy.json` before starting the server.
3. **1-click persistent toolbar button (recommended)**: When not pinned by env or policy, click **Elevate** in the browser toolbar. The choice is saved atomically to `WB_DATA_DIR\user-preferences.json` and survives restarts/upgrades. Clicking **Revert** immediately downgrades the entire connection one-way to `standard` and resets the saved preference.

What stays enforced in `elevated` mode:
- Clear visual indicators (`[Elevated]` in window title, amber toolbar chip and shield border, `automationMode: "elevated"` in `status`).
- Sensitive values remain masked in snapshots, diffs, `read`, `find`, DevTools, and `run` reports; `SENSITIVE_PRESENT` still blocks `evaluate` and `console(expression)` beside secrets.
- `unexpected-page-input` and manual CAPTCHA handoff remain active; MCP arguments can never escalate privileges; internal `user-preferences.json` and profile files are blocked from web uploads.

---

## Upgrading with the Managed Single-Root Layout

For zero-downtime upgrades across multiple MCP hosts without editing host configs on every release, use the single-root layout:

```text
C:\Apps\win-browser\
  current\                           ← NTFS junction → versions\v<ver>\win-browser (register current\bin\bridge.exe)
  versions\v<ver>\win-browser\       ← SHA-256 verified immutable installs (includes Electron runtime\)
  engines\camoufox\158.0.1-beta.41\  ← shared versioned Camoufox runtime (provisioned once)
```

### Upgrading from a GitHub Release ZIP (manual)
1. Extract the new release ZIP into `C:\Apps\win-browser\versions\v<ver>\`.
2. Switch the `current` junction (removes only the link, never the target folder):
   ```cmd
   rmdir "C:\Apps\win-browser\current"
   mklink /J "C:\Apps\win-browser\current" "C:\Apps\win-browser\versions\v<ver>\win-browser"
   ```
3. On first install only, run `"C:\Apps\win-browser\current\bin\bridge.exe" --setup-camoufox`.
4. Running MCP sessions finish cleanly on their started version; the next connection or `/mcp` reconnect automatically launches the new version (`status.version`).

### Upgrading from source (`npm run install:local`)
```powershell
npm run install:local -- "C:\Apps"
```
This verifies every file against `win-browser-v<ver>-files.sha256`, deduplicates identical Electron `runtime\` files across versions via NTFS hard links, atomically swaps `current`, and prunes idle old versions.

---

## Camoufox Resolution Order

1. `WB_CAMOUFOX_PATH` (explicit absolute path override; accepts any version and reports `pinMatch`)
2. `<home>\engines\camoufox\158.0.1-beta.41` (managed single-root install — strict `version.json` version + SHA-256 check)
3. `<packageRoot>\camoufox` or `<packageRoot>\runtime\camoufox` (bundled inside package)
4. `%LOCALAPPDATA%\independent-windows-browser\engines\camoufox\158.0.1-beta.41` (per-user standalone store — strict version + SHA-256 check)
5. Legacy `<installRoot>\win-browser-runtime\camoufox` (one-release migration fallback; pin-matched only)
6. Local upstream cache `%LOCALAPPDATA%\camoufox\camoufox\Cache\browsers\official\*` (pin-matched only)

---

## Registration and permissions

Set these variables in the MCP host's server registration and open a new connection to apply them.

| Variable | Setting |
| --- | --- |
| `WB_DATA_DIR` | Required absolute directory for this registration's profiles, downloads, and preferences. |
| `WB_ENGINE` | `camoufox` by default. Use `electron` for WebHID or WebUSB. |
| `WB_WINDOW_MODE` | `background`, the default. Overrides the saved window mode for this registration. |
| `WB_PERSISTENT_PROFILE` | `1` by default. Use `0` to disable persistent Camoufox profiles. |
| `WB_CAMOUFOX_PATH` | Optional absolute binary or directory override. |
| `WB_AUTOMATION_MODE` | Set `standard` or `elevated` to pin the automation mode. |
| `WB_ANALYSIS` | Set `1` to enable the `analyze` tool. |
| `WB_INSPECTION` | Set `1` to enable masked inspection, search, and comparison. |
| `WB_TRAFFIC_FIXTURE` | Register an eligible loopback fixture URL to enable the `traffic` tool. |

To save the window mode for a data directory, add `"windowMode": "background"` to its `user-preferences.json` with `"version": 1`. Reconnect to apply it. Read the active mode and its source in `browse status`.

The server reads `browser-policy.json` from the package folder when the connection starts. The shipped policy delegates HID, USB, notifications, and geolocation. Set a permission to `manual` for a person to decide or `disabled` to deny it.

For uploads, use standard HTML file inputs. File System Access API pickers require a separate integration. Windows provides the native helpers for OS consent and physical input-idle checks. On Linux, requests that need Windows consent are refused and physical input-idle checks return an unknown result.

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
for engine capabilities. Both work before a browser starts. An `INVALID_ARGUMENT`
response names missing fields when the supplied arguments identify the operation.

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

For one known request, pass its live `browse network` row ID as
`analyze {action:"snapshot",tabId:"t1",networkId:"n17",bodies:true}`. Use its
`snapshotId` and pass the returned `evidenceId` as `id` to `get` or in a record comparison selector. For
several requests on the same tab, pass up to eight `networkIds` and use the
returned `evidenceIds` in that order. You can also pass `caseId` when capturing.
The response marks temporary-session evidence
as `publishable:false`. Use a full snapshot for source maps, whole-snapshot
comparisons and reproduction attempts.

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
   Snapshot comparison and correlation return previews. Call `get` with the
   derived record ID to find sections. To read only the relevant rows, pass the
   section name, for example `section:"requests.onlyAfter"`. Case views and report
   opens also accept a section. Use the returned `next` as `cursor` for the next page.
   If a group gives an `idsSection`, read that section to page its evidence IDs.
4. `report {op:"publish",caseId,findings}` writes a sealed report. Findings are
   `observation`, `inference` (with `confidence`) or `gap` and cite evidence IDs.
   To correlate application-specific request IDs, add e.g. `"correlationHeaders":["X-Order-ID"]` to `browser-policy.json`. Matching uses recorded identifier values and respects field masks.
   Use `case {op:"view",caseId,text:"ORDERS_SCOPE"}` to locate a term across attached snapshots, operator logs and other case records. The result includes evidence IDs or log file and line references. Continue with the same text and the returned cursor.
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

Comparison returns verdicts and metadata by default. Set `view:"raw"`, `"hex"` or `"decoded"` to include both detailed projections. Search can use the outer `filter`, for example `"/orders method:POST status:5xx"`, to narrow candidates before inspecting headers or bodies. A search with only that filter returns matching IDs.

HTTP inspection reports the header source in `headerCoverage`. A verified HTTP/1 header block or Firefox's original field list can preserve duplicate rows. Redirect headers can be inspected by their own record ID. During cache revalidation, `headers.status` may report 304 and `bodyScope` identifies the cached entity.

On Electron, `bodyEvidence:"cdp-response-stream"` identifies a verified response stream used for byte comparison. It covers the entity after decompression and before character decoding. Ordinary body reads use the engine's text view with the existing masks.

To inspect named HTTP Protobuf or gRPC fields, compile an owned schema with `protoc --include_imports --descriptor_set_out=schema.binpb …`. Put the file in `<WB_DATA_DIR>/inspection-schemas` and rename it to its lowercase SHA-256 followed by `.binpb`. In that directory, add `manifest.json` with `{"version":1,"routes":[{"origin":"https://api.example.com","pathname":"/example.Service/Read","method":"POST","side":"response","codec":"grpc","descriptor":"<sha256>","message":"example.ReadReply"}]}`. Use `codec:"protobuf"` for a Protobuf HTTP entity or add a separate `side:"request"` route for its input type. The browser's observed MIME must match. A new connection loads the manifest before recording.

Use `WB_MASK_FIELDS=x-customer,account` on the MCP registration to mask additional HTTP headers, JSON fields and schema field names or aliases. Unstructured bodies are withheld when field rules are set.
