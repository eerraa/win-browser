# Contracts

Owns: the binding behavior rules: authority and isolation, observation and input,
DevTools reads, analysis and incident cases, script runner, human DevTools, handoff state
machine, native requests and permissions, result vocabulary. A change that
breaks a rule is a defect even when tests pass.
Not here: requirements C1–C13 and acceptance criteria (`requirements.md`), rationale
(`decisions.md`), code locations (`architecture.md`).
Update when: a rule, state, error code or result field changes, in the same change as
the code.

## Authority and isolation

- Plain MCP stdio connection authority is the sole caller-authority mode (D34). `WB_DATA_DIR` (absolute directory path) is required; `WB_AUTHORITY` is optional (unset/empty or `connection` accepted for compatibility with existing registrations). Setting `WB_AUTHORITY=hook` or any unknown value, or omitting/passing a relative `WB_DATA_DIR`, stops the server before it allocates a connection; there is no fallback to legacy `MIXDOG_PLUGIN_DATA`.
- Static tool schema and server instructions: arguments carry neither `_channel` nor `_lease`. The tool schema and the server instructions (`connectionInstructions(engine)`, at most 4096 characters) hold no value that differs between server processes of the same registration, so a host may keep them for a whole session across restarts (engine-specific routing wording is fixed per pinned registration). The gateway stamps its own channel and ignores a stale `_channel` argument (D26). A `_lease` argument is refused `not-executed` (`INVALID_ARGUMENT`) before any metadata shortcut (including `status` and `list_profiles`) or companion dispatch.
- One caller per connection: the MCP stdio connection is the sole caller (`CONNECTION_CALLER`), with one default profile and one connection-scoped caller lifetime ended only with the connection (stdin EOF, process exit, `revoke`). A restarted server is a new connection without tabs: earlier tab ids are refused `CLOSED_TAB`. Separate host sessions (and separate registrations such as `win-browser` vs `win-browser-hid`) are separate connections with separate companions, tab/session IDs, grants and teardown; never switch registrations to bypass Stop, denial, cancellation or uncertain input.
- Local companion IPC authentication: the gateway spawns its companion with a per-launch UUID channel (`WB_CHANNEL`) and 32-byte random base64url key (`WB_IPC_KEY`) in process memory only (never written to disk; no `endpoint.json`). Pipe `hello` must match the channel, constant-time 43-character key, and sole role `gateway`; one active gateway per companion (`Gateway already connected` on duplicate). Accepted gateway methods: `status`, `call`, `shutdown`. On each `call`, `server.mjs` strips `_channel`/`_lease` and constructs a fresh per-call caller `{sessionId: CONNECTION_CALLER, callId: randomUUID(), signal, assertLive}` backed by a connection-scoped `AbortController` aborted on `terminate()`.
- Lazy companion startup (both `camoufox` and `electron`): the companion process starts lazily on the first operational call (including `revoke`). Cold `status` (reporting the running package `version`) and cold `list_profiles` (returning Electron's constant `supported:false` result or Camoufox's strictly read-only `inspectProfiles` result without spawning a companion, acquiring locks, or creating a connection directory) answer from the gateway's frozen startup policy/preference snapshot with `companionState: "not-started"`; concurrent callers share one bounded startup without one caller's abort cancelling another's startup; cold `close()` starts nothing; startup failure, companion exit, or revocation latches `connection-ended` so a later call never silently respawns another companion.
- Tabs of another caller session fail with `FOREIGN_TAB`. Browser profiles are per connection and caller, with optional additional browser sessions below.
- Automation mode (`WB_AUTOMATION_MODE` env var → explicit valid `browser-policy.json` `"automationMode"` → valid `<dataRoot>/user-preferences.json` `"automationMode"` → default `standard`): strictly out-of-band host/policy/human configuration, never an MCP argument or `create_session` option. Any invalid `WB_AUTOMATION_MODE` value fails closed at startup; a malformed `browser-policy.json` or malformed/symlinked `user-preferences.json` fails closed to `standard` (never falling through to a saved `elevated` preference). An explicit env or policy setting pins the ceiling for that connection (so `WB_AUTOMATION_MODE=standard` overrides any saved `elevated` preference and disables elevation UI). On an unpinned connection (Camoufox `#nav-bar` or Electron toolbar), a trusted human click (`event.isTrusted === true`, plus a non-unknown `mozInputSource` on Firefox) on the authenticated Elevate control may atomically persist `{version:1, automationMode:"elevated"}` to `<dataRoot>/user-preferences.json` and elevate the connection only after the write commits and re-verifies no intervening Revert/Revoke. Emergency Revert (`revert-standard` toolbar button or native menu `Revert connection to standard mode`) synchronously lowers effective mode to `standard` across every tab, popup, queued operation, in-flight sensitive text send boundary and the next dispatch of any active `run`, latches the connection one-way against re-elevation until reconnect, and persists `standard` when unpinned, while preserving Stop and `native-handoff`. On both engines, a trusted human click on the toolbar **Disconnect / 연결 종료** button (or Electron native menu disconnect) shows a native confirmation dialog with Cancel as the safe default/Escape choice before invoking `revoke`, whereas programmatic MCP `revoke` stays immediate. `status().automationMode`, `status().capabilities.automation`, mode-aware `status().capabilities.mandatoryHuman`, and `list_tabs[].automationMode` report the live mode.
- Engine selection (`WB_ENGINE` env var or optional `browser-policy.json` `"engine"` field; env overrides policy; default `camoufox`): strictly out-of-band host/policy configuration, never an MCP argument or `create_session` option. Allowed values are `camoufox` (default, Camoufox 158 via pure-Node Juggler pipe + local read-only Firefox RDP + Win32 Control Bar) and `electron` (explicit Electron 44.9.1 fallback for WebHID/WebUSB). Any other value fails closed at startup before spawning or exposing the companion.

## Browser sessions

- Caller authority and browser storage are separate: public `sessionId` values (`ctx<n>`) select only profiles owned by the already authenticated caller. They never choose caller identity, tickets, permission authority or generation. Unknown/retired sessions fail `CLOSED_SESSION`; another caller's session fails `FOREIGN_SESSION`.
- `open {url}` keeps the caller's existing default on-disk profile (`WB_DATA_DIR/profiles/camoufox-default` on connection-authority Camoufox with an atomic PID `.lock` file and automatic per-connection `profiles/camoufox` fallback as `ephemeral-busy` when another live connection holds the lock, opt-out via `WB_PERSISTENT_PROFILE=0`; per-connection `profiles/camoufox` on hook-authority Camoufox unless `WB_PERSISTENT_PROFILE=1`, with distinct Firefox contexts for additional hook callers; `profiles/<session>` on Electron). `list_profiles` is strictly read-only (no lock, directory creation or browser launch) and lists pre-seeded defaults (`default`, `work`, `personal`) plus valid existing `camoufox-<slug>` directories with advisory state (`available`, `in-use-here`, `in-use-other`, `disabled`); Electron returns `{supported:false, profiles:[]}`. `create_session {name?}` creates an empty temporary profile on a fresh isolated context (`Browser.createBrowserContext` on Camoufox; in-memory Electron partition on Electron), with no cookie or account copy. `create_session {profile, name?}` (Camoufox when persistence is enabled; refused `UNSUPPORTED_ENGINE_FEATURE` on Electron and `PERSISTENT_PROFILES_DISABLED` when persistence is off) binds a validated slug (`^[a-z0-9][a-z0-9_-]{0,39}$`) to an exclusive, symlink-checked owned directory `profiles/camoufox-<slug>/` with its own Camoufox process and token-verified cross-process `.lock` (up to 8 active persistent profiles per connection, `PROFILE_LIMIT`; same-caller concurrent binds coalesce; conflicts fail `PROFILE_IN_USE` before opening any tab without falling back to ephemeral). `open {url, sessionId}` selects an owned browser session. Popups inherit their opener's exact profile.
- Different browser sessions isolate cookies, localStorage, IndexedDB, service workers, Cache Storage, HTTP cache and authentication caches. Tabs within one browser session share its storage and login. Page code, workers, DevTools records, refs and privacy checks retain their existing per-tab/per-profile scope.
- `list_sessions` returns the default and live/failed temporary or named persistent sessions (`sessionId`, `name`, `profile`, `persistent`, `persistence`, `runtimeState`, `temporary`, `isolated`, `isDefault`, `state`, `tabCount`). `list_tabs` and tab results carry `sessionId`/`sessionName` (and `profile`/`persistent` on `list_tabs`); text status lines append `session=ctx<n> name="…"`. Window titles and toolbar labels show the same id and name (plus the profile pill on Camoufox `#nav-bar`), including during handoff.
- Temporary and named persistent sessions survive closing their last tab, until `close_session {sessionId}` or connection end. The default cannot be closed by `close_session` (`DEFAULT_SESSION`) and stays active for the connection. Non-default named persistent profiles (`isDefault:false`) automatically reclaim their idle Camoufox process, RDP client and toolbar after `WB_PROFILE_IDLE_MS` (default 120 s) with zero open tabs, zero pending opens/attaches and zero progressing downloads (including private downloads), retaining their exclusive `.lock` and `sessionId` (`runtimeState:"dormant"`) so another connection cannot swap accounts beneath the open session; the next `open {sessionId}` or targeted permission grant wakes a fresh process under the held lock transparently, while `close_session` on a dormant profile releases the lock immediately without launching Firefox. Closing a temporary session clears its data/caches; closing a named persistent session (`isDefault:false`) closes its tabs, cancels its pending downloads, shuts down its dedicated Camoufox process, releases its lock only after affirmative process exit with exact token verification, and preserves all on-disk login storage (`storagePreserved:true`). Completed downloads remain local files; pending downloads of the closed session are cancelled. The existing default profile and other sessions are untouched. Uploading internal `user-preferences.json`, `endpoint.json`, or browser profile/Electron data files via `upload` or file-picker `respond` is refused (`INVALID_UPLOAD_FILE`).
- Close synchronously fences new/pending opens and popups, destroys that profile's page contents, then clears its Electron data, code/auth/DNS caches and connections. Each cleanup stage is bounded (5 s). `cleanupComplete:true` is returned only if all stages succeed; otherwise `SESSION_CLEANUP_FAILED` includes failed stages and the permanently retired session remains listed as `cleanup-failed`. Repeated close returns the original result without replaying cleanup. Browser session ids and partition tokens are never reused.
- Electron has no session destruction API. At most 16 temporary profiles may be allocated per caller over one connection's lifetime, closed profiles included (`SESSION_LIMIT`); the existing limit of 32 open tabs per caller applies across all its browser sessions.
- Creating a temporary session or opening a tab in one is refused while any caller-owned tab is paused or outside automation. Closing a temporary session containing such a tab is refused until the person resumes/returns it in that window. No session action resumes a page, removes a Stop, resets a denial or replays input. The connection-wide permission ledger, terminal denials/cancellations and `revoke` scope are unchanged.

## Observation and input

Perception: `src/browser/perception/` (walker, model, refs, render), `src/browser/settle.mjs`, `src/browser/signals.mjs`; rationale D13–D19.

- Capture: one synchronous walker snapshot per frame in that frame's isolated world, all frames in parallel; the snapshot carries its own checkpoint (document, viewport, scroll). No all-frame quiet or revision is required. A subframe that fails or is hidden degrades to a line in its iframe entry; only a missing root fails (`ROOT_UNAVAILABLE`).
- Frame setup (`FrameDriver#rebuild`): only the root is required. A child whose session, frame tree, isolated world or walker cannot be set up is an unavailable frame (`iframe … unavailable`) and is set up again on the next observation; an iframe whose target initialization failed stays paused and never blocks the page. A frame without its own world is never evaluated (`FRAME_UNAVAILABLE`), so nothing falls back to the page main world.
- Bounds: at most 50 frames (`FRAME_CAP`, root first, then tree order) get a world and the walker; the rest are `hidden frames`. A model holds at most 30 000 items (`partial page`). The walk is iterative (no stack limit on DOM depth) and scans at most 12 000 elements per frame. Budget cuts are linear (mark, then filter).
- Never observed: password and OTP values, CSS or script text, `display:none` or `visibility:hidden` content, screen-reader-only text, unslotted shadow content. Accessible names use rendered text only: the name helper's (`semantics.mjs` `accessibleName`) label, `aria-labelledby` and content reads go through `renderedText` (an unrendered element contributes nothing, except an `aria-labelledby` target, whose text nodes outside `script`, `style`, `template` and `noscript` count as ARIA requires). A control whose computed name is empty (an image-only link or button) is named by the text alternatives of its rendered embedded content in tree order (walker `embeddedName`): `aria-labelledby`, `aria-label`, an `img` `alt`, an `svg`'s own `title`, then `title`; nested controls, form fields, editable content and `aria-hidden`, `display:none`, `visibility:hidden` or `opacity:0` descendants never contribute. Sensitive fields print `sensitive` and never match `find`.
- Sensitive fields (walker `isSensitive`, sticky per document in a `WeakSet`, so a show-password toggle keeps it): `input`, `textarea`, `select` and contenteditable elements that are `type=password`; have `autocomplete` `one-time-code`, `cc-*`, `current-password` or `new-password`; match by name, id, `aria-label`, `placeholder` or label text a multilingual list (pass, pwd, secret, token, otp, one-time, cvv, cvc, csc, security code, card number, ssn, pin, auth number/code, sms code, verify code, `code`, 인증번호, 보안코드, 주민(등록)번호, 비밀번호, 암호, 승인번호); are `inputmode=numeric` with `maxlength` ≤ 8, or one-digit boxes in a group of four or more; or use `-webkit-text-security`. Fields the person typed into during a handoff become sensitive for the rest of that document (`privatize` at return, before the first agent observation). `read` asks the walker at read time, not the last model.
- Sensitive input admission (`standard` vs `elevated`): in `standard` mode (default), non-empty `fill` or `type` targeting a sensitive field (`isSensitive` at validation and again before text insertion) is refused `not-executed` `SENSITIVE_INPUT_REFUSED` (`requestedInputDispatched:false`) across direct calls and `run` script steps; empty `fill` (`text:""`) remains allowed to clear a sensitive field. In `elevated` mode (explicit host/policy opt-in), sensitive `fill`/`type` is admitted without auto-handoff; walker, `read`, `find`, DevTools and runner-report masking, `SENSITIVE_PRESENT` on `evaluate`/`console(expression)`, and the `unexpected-page-input` escape-path guard all remain enforced. Note: elevated mode does not provide end-to-end secrecy for strings supplied in MCP request arguments (`fill.text`, `run.script`) or rendered pixels in explicit `screenshot:true` captures.
- Page code beside secrets: `evaluate` (either world) and `console` with `expression` return `not-executed` `SENSITIVE_PRESENT` while any document page code can reach holds a non-empty sensitive or privately typed field: every frame of the page, and of the profile's other windows, with the target frame's origin (`contentDocument`, `opener`, `open('', name)`); a same-origin frame that cannot be checked (no walker world, beyond `FRAME_CAP`, or an unverified/disconnected sibling window's frame cache) counts as holding one. They are also refused while any window of the profile is not in `automation` (a named popup under the person's control). This holds for direct calls and for script steps, in both `standard` and `elevated` modes. The person finishes signing in (submits) before returning control; the agent may clear a field with `fill` and `text:""`.
- Text matching and reads never reveal a sensitive field's own text: `read` of a container and `observe` `wait.text`/`wait.gone` (`maskedText`) replace the text of every sensitive element in the subtree (a contenteditable secret is part of `innerText`), and a container read that held one also prints `sensitive (value withheld)`.
- Refs `e<n>`: unique per connection, never recycled, never fall back to another node. A ref stays valid while its node is connected in the same document with the same role, accessible name and presentation `generation`; unrelated updates, scrolling and state changes keep it. Removal (a reinserted element gets a new ref), rename, document replacement, or a new `generation` retires it (`STALE_REF`). `generation` increases on handoff and fail-closed drains, on return, and on hide; not on Stop or show. A ref of a closed tab is `STALE_REF`. Cap 50 000 entries, indexed per tab and frame; retired entries are evicted first, then only the inserting tab's own oldest refs.
- Tabs are `t<n>`; frames are named by their iframe ref (`frame`), never by CDP ids.
- Input pipeline (`#validate` → `#perform` → settle → `#present`):
  1. Paint holding first (`FrameDriver.inputReady`), so the checks below are the last reads before dispatch: before the first input to a document, wait until every local root on the target's frame chain (the root and each out-of-process frame) observes `first-contentful-paint` (via `PerformanceObserver` on `paint` entries, which page script cannot spoof), else at most 700 ms after `responseStart`. Chromium acknowledges, then drops, input during paint holding.
  2. Validate, read-only: owner, live ref, same document, role and name (`describe`), visibility, enabled, stable rect, hit test at the dispatch point, each ancestor frame owner holding still across two animation frames inside its parent document (`NOT_ACTIONABLE` "Target frame kept moving"), and hit tests of those owners (`FRAME_OCCLUDED`, `UNSUPPORTED_FRAME_GEOMETRY`). Whether the target is in view is checked live; an out-of-view target is scrolled into view (`preparation=scrolled`); nothing else mutates. A custom checkbox, radio or file input hidden behind its label (opacity 0, a tiny box, `display:none`) is emitted with its label's box, and pointer input aims at the label while avoiding nested interactive descendants (such as `<a href>` links inside consent checkbox labels). `scroll` accepts either an explicit element target (`ref`/`target`/`point`) or no target (scrolling the main document's `scrollingElement`) with `deltaX`, `deltaY`, or both (bounded ≤ 10 000, omitted axis defaults to 0).
  3. Dispatch once. Input admission (`#owned` with input): owner match, not paused, visible, connected, no dialog cleanup pending, `presentation.assertAutomation(generation)`. The admission check and `markSent` run inside the guarded command, right before it is sent, so a Stop in between leaves nothing sent and nothing to release. A one-shot capture guard in the target's walker world checks that the trusted `pointerdown` (keys: `keydown`, text: `beforeinput`) lands on the validated element: a press that lands elsewhere is released far outside the viewport so no click forms, and a key or text aimed elsewhere is cancelled in the same turn and nothing after it is sent; the result is `executed` with `code=TARGET_MISMATCH`. For keys and text every other frame of the page with a walker world is armed for the same dispatch, and a stray `keydown` or `beforeinput` there is cancelled the same way (focus can move between frames). Keys and text check before each step, never after the last, that the target is the live, enabled, focused element of its document and that its document has focus (`hasFocus()`; `activeElement` stays set in a frame that lost focus): Tab, Enter or Escape may move focus, navigate or close a widget, and that is their effect.
  4. Settle (bounded, never sends input): 150 ms navigation probe (20 ms for non-navigation form/scroll actions `scroll`, `fill`, `type`, `select`, `upload` on both engines, with late-navigation catch across the quiet window); a started navigation waits up to 3 s for DOMContentLoaded of the new document; then a 100 ms quiet window of structural mutations in the root and target frames, capped at 1 s (500 ms for `scroll` and `evaluate`) by a host timer, whatever the page does. Requests the action started are polled; a JS dialog or a popup ends settle at once; abort rejects. Text-only mutations do not delay settle.
  5. Observe; one read-only retake if the capture fails.
- Disposition: failure before dispatch → `not-executed` with `requestedInputDispatched:false` and `preparation`. Failure during dispatch (`markSent` reached, no acknowledgement) → `uncertain`, `replaySafe:false`; a JS dialog that opens before acknowledgement is `uncertain` with `operationPending` (it blocks the renderer, so the acknowledgement cannot arrive); any other native request (file chooser, permission) gives the input 300 ms (`NATIVE_REQUEST_ACK_GRACE_MS`) to be acknowledged or finish before the same decision. Acknowledged dispatch whose observation fails twice → `executed` with `observed:false`, `cause` and `replaySafe:false`, never `uncertain`. An acknowledged page-script error is `executed` with a `code`. A cancelled action reports why: `AUTOMATION_PAUSED` (with the pause reason), `CLOSED_TAB`, `RENDERER_GONE`, `CONNECTION_CLOSED`, `TIMEOUT` or `ABORTED`. Nothing retries or resends input.
- Delivery: once the caller has a result (a parked dialog, a timeout), the lane may still finish, but it never moves the agent's diff base or drains signals. `#present` does everything that can fail first, then commits the view and drains.
- Results after an action (`snapshot`, default `diff`): changes since the agent's last view of the tab. Additions are everything a default view prints now that the agent was not shown: new content, content that scrolled in, was uncovered or was cut by a budget before, live regions (`alert`, `status`, `log`, `marquee`, `aria-live`), short fixed-position toast text and plain text, offscreen live content included. A diff larger than 60% of the view is replaced by a full default snapshot. A scroll since the last view prints the `view` line.
- Screenshots only on request (`screenshot:true`), at CSS scale (image pixels = CSS pixels). A point acts only against the tab's latest screenshot-bearing snapshot, the same `generation`, document, viewport and scroll, and an unchanged 24×24 CSS-pixel tile around the point (`STALE_COORDINATES`, `POINTS_UNAVAILABLE`). The point is then hit-tested from the root through every frame: a hit chain with effective opacity below 0.1 or an element failing `checkVisibility({opacityProperty:true})` is refused `POINT_HIDDEN_TARGET`, naming the hit element, a hit iframe's host and the frame it is in; a chain that cannot be followed is `POINT_UNVERIFIED`.
- Focus: windows on both Camoufox and Electron open visibly in the background (not always-on-top; `showInactive()` on Electron, non-focus background prefs on Camoufox) and never take OS keyboard focus on agent-initiated opens, actions or `handoff`. On both engines, the first explicitly opened top-level window (never site-created popups) and explicit `show` calls trigger a bounded taskbar highlight (`flashFrame(true)` on Electron, `win.getAttention()` on Camoufox, cleared on focus or timeout) without activating or raising over foreground apps. `Emulation.setFocusEmulationEnabled` is on in `automation` and off in `native-handoff`, on the page and on every out-of-process iframe session, so the page behaves as focused without OS focus. This is separate from the DevTools rule that recording never emulates.
- Escape paths around the shield (native pickers, dropdown windows): the walker world listens for trusted `pointerdown` and `keydown`, and for trusted `input` and `change` on controls whose choice is made in a separate browser picker or dropdown window and reaches the page with neither (a single-row `select`; a `date`, `datetime-local`, `month`, `week`, `time` or `color` input; an input with a `datalist`), and reports them through a binding that exists only in that world (`Runtime.addBinding` with `executionContextName`). Each dispatched press (`mousePressed`) or key (`rawKeyDown`, or `keyDown` for a key with a character) takes one credit that exactly one trusted event of its kind may claim, until 500 ms after its command returned (`INPUT_CREDIT_MS`); every dispatched command also takes a value credit that covers all the value changes it causes over the same span. Any other trusted `pointerdown`, `keydown` or picker value change, including one between fast scripted inputs, fails closed with `unexpected-page-input`; a picker value has already changed when it does. The `select` action's events are untrusted and never count. Controls inside closed shadow roots are not covered.
- Signals (`SignalQueue`, per caller session): only `state` and `closed` signals leave a tab that is not in `automation`. A download started outside `automation` is private for its whole life: never listed in `downloads`, never signalled, including when it ends. A tab's queued page-content signals are purged when a handoff or fail-closed drain begins. Script steps drain nothing; the run's final views do. A session's queue is dropped when the caller session ends.
- URLs in the header, `navigated`, `popup` and `loading` signals and link hrefs go through `redactURL` (user info, sensitive query and fragment parameters such as `code`, `state`, tokens).

Text grammar (`render.mjs`; status line and MCP envelope in `src/mcp/tool.mjs` `statusLine`, `toolResult`):

| Line | Form |
| --- | --- |
| Status (first) | `<disposition> <action>[ <ref>] tab=<t>[ snap=<s>][ code=<C>][ observed=false cause=<C>][ dispatched=false][ preparation=<p>][ replaySafe=false]` |
| Signal | `signal[ <t>] <event>` (navigated, popup, download, dialog, state, loading, pending requests, console/network counts since the last result), drained once per session, current tab first; `signal tab <t> closed` |
| Header | `page "<title>" <url>` then `view <w>x<h> scroll <y>/<height>[ points]`, on first view, URL change or screenshot; the `view` line alone after a scroll |
| Element | `[indent][e<n> ]<role>[ "<name>"][ <states>][ ="<value>"][ <href>]`; `text "…"`, `h<n> "…"`, `iframe <host>[ unavailable][ covered]` |
| Summary | `+N offscreen (A above, B below): …`, `+N covered`, `outline: …`, `+N deeper (raise depth or scope)`, `hidden frames N: <hosts>`, `partial page: element scan capped`, `+N more lines (over budget; use find or scope)` |
| Diff | `diff <from>→<to> +A ~C -R`, then `~ <line>`, `+ <line>[ in e<n>]`, `- e<n> …`, `- e<n> … (hidden)`, `+N new offscreen`, `+N more changes (observe for the full view)`; or `no change since <s>` |
| Find | `find "<q>": N match(es)` then lines with `in e<n> <role> "<name>"` ancestry; when some elements match every term, only those are listed. Words only: a `/…/` query and a whitespace-only query are refused (`INVALID_ARGUMENT`), so no agent pattern is compiled in the host process |
| Text (`mode:text`, `read` without a ref) | one item per line, every page string a quoted literal after a fixed marker (`text "…"`, `h<n> "…"`, `<role> "<name>"`, `<role> ="<value>"`, `iframe "<host>"`), so page text cannot forge a status, signal or ref line |

`quote` escapes JSON specials plus U+2028, U+2029, U+0085 and bidi controls (U+202A–202E, U+2066–2069). Roles and states outside the walker vocabulary print as `generic`.

Budgets are estimated tokens everywhere (ASCII/3.7 + 1.1 per non-ASCII character): default 6000, full 30 000, scope 12 000, text 12 000. Whole lines are dropped, never part of one; in snapshots the lowest priority goes first (subframe text, root text, subframe elements, root elements), in `mode:text` the tail goes.
- `evaluate` is a mutation. Default `world:'isolated'`: its own isolated world, DOM only, no page globals. `world:'page'` is an explicit opt-in to the frame's page main world: page scripts can observe, spoof or tamper with the evaluation and its result (D11). Neither world has Node or host bindings.
- `read` returns rendered text (`innerText`), never `textContent`, and never a sensitive value (`sensitive (value withheld)`), as the walker judges it at read time.
- Agent URLs: credential-free http(s) only (`pageURL`). Address bar: `addressURL` (bare host → https, loopback → http).
- `FenceQueue`: cancellation settles the caller at once; the lane stays fenced until the actual operation settles.

## DevTools reads

Actions `console`, `network`, `inspect`, `performance` (`src/browser/devtools.mjs`; rationale D11).

- Gates: tab ownership and `presentation.assertObservable()`, the same as `observe` and `read`; otherwise `FOREIGN_TAB` or `PRIVATE_HANDOFF`. Reads that waited on the browser re-check ownership, observability and `generation` before answering.
- Never an observation or PNG, never a new `snapshotId`, never a ref change, never `uncertain`. Results are compact JSON rows.
- Dialog first: while a page JS dialog is pending, `console` with `expression`, response bodies (`network` with `body:true`) and `performance` return `not-executed` with `DIALOG_OPEN` and the pending requests instead of stalling behind the modal.
- `console` with `expression` that exceeds its 2 s timeout is terminated by V8 and fails `SCRIPT_TIMEOUT`; the page stays usable. Each read and `inspect` call uses its own object group, released when it ends.
- Signals: action and observe results carry `signal console N errors` and `signal network N failed` counts since the tab's last result (`DevToolsRecorder.since(cursor)`); the rows stay behind `console` and `network`.
- `in` (iframe or worker) marks rows from out-of-process sessions and, for same-process iframes, rows whose execution context or `frameId` belongs to a child frame.
- Lane: `console` and `network` (list, detail, body) and `performance` run beside the per-tab action lane and answer while an action is in flight. `inspect` runs in the lane like `read`.
- `console` with `expression` also runs beside the lane. It runs page code, so it is refused with `AUTOMATION_PAUSED` while the tab is paused for any reason (explicit Stop included), and returns `not-executed` while a page dialog is pending.
- Privacy, per page: only `presentation.mode === 'automation'` records, so what a person types, loads and signs in to while controlling the window stays private to them. Recording during human control is a separate mode: enabling it changes this rule, AC8 and the toolbar indication together. Entries produced in `draining`, `native-handoff` or `returning` are dropped at arrival and by timestamp (`PrivacyWindows`), counted only as `withheld`. Requests in flight when recording stops end as `incomplete`. A chain frozen as `incomplete` or withheld keeps every later event and redirect hop private.
- Privacy, per profile: service and shared worker sessions serve every page of the owner's profile. Their events are dropped, and their in-flight requests freeze, while any page of the profile is not in `automation` (profile-level `PrivacyWindows`). Page, iframe and dedicated worker sessions follow their own page only.
- MCP console/network lists with a positive `withheld` count include `withheldReason`: the count is cumulative human-control privacy exclusions, including shared-worker and late-event/redirect boundaries. Returning control never restores the excluded records. This is distinct from buffer eviction (`dropped`) and result truncation (`omitted`).
- Window bounds: a window's end is never before its start, and a clock step while private widens it. Over 32 windows, the oldest two merge, which can only drop more.
- Replays: `Runtime.enable` and `Log.enable` replay stored entries on a session whose target ran before the attach, or on a re-attached main session. Per session, the cutoff is set before those enables, so replayed entries are dropped.
- Return flush: before `finishReturn`, `#resume` makes one CDP round trip (`devtoolsFlush`) on every recording session of every page in the profile. Events queued during the handoff therefore arrive while recording is still off.
- Worlds: console calls and exceptions are recorded only from page main worlds (default execution contexts) and workers. Output of the agent's isolated worlds (`evaluate`, observation) is not recorded.
- Redaction (best effort, by name and shape):
  - Header values are replaced when the header name is `Cookie`, `Set-Cookie`, `Authorization`, `Proxy-Authorization` or `DPoP`, or contains token/secret/api-key/session/auth/csrf/password/credential/signature/ticket/jwt/assertion/saml, or ends in `key`.
  - `Location`, `Content-Location` and `Referer` (also relative values), `Link` and `Refresh` URLs go through URL redaction. Other header values go through the text rules.
  - URLs (rows, details, stack locations, URLs inside text): user info, then query and fragment parameters by sensitive name. Names include pass/pwd/secret/token/auth/session/otp/cvv/card number/credential/api-key/access-key/private-key/signature/ssn/jwt/assertion/saml/ticket and the exact or separated names `code`, `state`, `sig`, `key`, `nonce`. Values shaped like a JWT or a `Bearer`/`Basic` credential are also redacted.
  - Text (console messages, exceptions, log entries, header values, unparsed bodies): URLs inside the text, `Bearer`/`Basic`/`Digest`/`Negotiate` credentials, JWT-shaped values and `name: value` / `name=value` pairs with a sensitive name.
  - Request and response bodies: JSON keys (parsed up to 1 MiB, with text rules on string values), form fields, multipart parts, then the text rules on the rest.
  - Not redacted: secrets under unrecognized names or without a recognizable shape, HTML and other markup content, binary bodies (size and type only), `inspect` output, and results of `console` with `expression` and `evaluate`.
  - The recorder calls no cookie or storage CDP API: their values are account secrets, and every default output above is masked. Reading them is a separate feature with its own opt-in and masking rules.
- Bounded text work: every pattern runs on page text cut to at most twice its output cap and is linear (no nested quantifiers, scans start at token boundaries). A 64 KiB adversarial input redacts in milliseconds.
- Recording is passive, so recorded evidence shows what the page does without the agent present. The recorder enables `Network` (buffers below), `Log`, `Performance`, `Runtime` on workers and `CSS` lazily on first `inspect`, and does not disable caches, intercept, pause, emulate or enable `Debugger`. Features that do (traffic rules, breakpoints, throttling) are separate actions: they mark the evidence they change and keep observation, Stop and handoff working on a paused page. `Runtime.discardConsoleEntries` runs every 200 console events per session.
- Recording start:
  - Page and iframe sessions start recording before the target runs (load-time entries).
  - Worker, service worker and shared worker sessions start after their startup release; `Runtime.enable` replays their earlier console output, while their earliest requests may be missed.
  - Recording is best effort: commands are bounded, and recording never fails, fences or delays target setup.
- `console` with `expression`: in Electron, `Runtime.evaluate` in the page main world with `throwOnSideEffect:true` and a 2 s `timeout`; on Camoufox, Firefox RDP `evaluateJSAsync` with `eager:true` and a 2 s timeout. A detected side effect fails `SIDE_EFFECT`. Neither side-effect guard is a security boundary: page-defined functions, overridden built-ins and getters accepted by the engine still run, so the result is reported by the page and may be faked.
- Camoufox hybrid Juggler + Firefox RDP recording: HTTP/HTTPS requests, 302 redirect chains (`redirectFrom`/`redirectTo`), redacted headers & POST bodies, response bodies, timing breakdown (`dnsMs`/`tcpMs`/`tlsMs`/`ttfbMs`), TLS details, cache/Service Worker flags & bodies, and WebSockets (HTTP 101 upgrade handshake headers/timing/TLS merged onto the `websocket` entry plus bounded redacted sent/received frame transcript via `body:true`, while the upgrade HTTP entry is tagged `ws-handshake`) are recorded over Juggler and lazily enriched over a narrow local read-only Firefox RDP loopback server (`--start-debugger-server`). Firefox keepalive/analytics beacons that already received a 2xx–3xx HTTP status (e.g. `204`) before Juggler emits `Network.requestFailed` (`NS_ERROR_DOM_NETWORK_ERR`) are recorded as `done` rather than false-positive `is:failed`. Firefox RDP watches only `targetType: 'frame'` (never `worker`, so dedicated workers never pause at startup) and `network-event`/`console-message`/`stylesheet` resources, recording Dedicated Worker and Service Worker `network-event` rows (`innerWindowId === null`) without duplicating main/iframe Juggler rows. `inspect` resolves elements via Firefox RDP `walker.querySelector` (and Shadow DOM `walker.children`) for matched CSS rules (`pageStyle.getApplied` + `stylesheet` resource map) and native DOM event listeners (`getEventListenerInfo`); `evaluate` `world:'page'` routes through Firefox RDP `pageEvaluate` (true page main world, sync + Promise + `longString`) without weakening Juggler's anti-detection isolation. All Juggler and RDP records follow the same `PrivacyWindows`, redaction rules and passive-recording rule (no cookie or storage reads, no `Debugger` pause) as above.
- `inspect` takes a live ref (validated like `read`) or `target.selector` (+`target.frame`, an iframe ref) resolved in the frame's isolated world; it never observes.
- Bounds (`DEVTOOLS_LIMITS`):
  - Rings: console 500, network 1000.
  - Rows: default 30, max 100. Characters: default 8192, max 65536.
  - Field caps: message 300, row URL 200 (stored 2000), header value 256 and 2048 per side, stored request body 2048.
  - `Network.enable` per page: main session 6 MiB, each other session 1 MiB, page total 10 MiB, then 0. Per resource 1 MiB, post data 64 KiB.
  - Privacy: 32 private windows (merged), 5000 frozen request keys.
  - Inspect: 2000 stylesheet headers, 8 rules of 200 characters, 20 listener types.

## Analysis exports

R23 and D36–D38 define the opt-in MCP tool `analyze`. Its sole browser data source
is the selected tab's existing `DevToolsRecorder`. Export reads that recorder
and may retrieve a recorded response body through the existing bounded DevTools
body path. It does not start a capture, send or repeat a page request, run page
code, or enable another protocol domain, because each would add traffic or
behavior that the bundle would then report as observed. Cookie and storage extraction, source
inventory, instrumentation, debugger control and browser identification belong
to separate features with their own contracts.

- Registration: only the host-supplied `WB_ANALYSIS=1` enables `analyze`. Unset,
  empty, and `0` leave it disabled. Other values fail startup. The setting is fixed
  for the registration and applied on connection startup. MCP arguments, browser
  policy, user preferences and automation mode cannot enable it. The default
  registration lists only `browse`; an enabled registration lists `browse` and
  `analyze` with static schemas. A direct call to an unlisted tool is refused
  as an unknown tool. Both tools follow Authority and isolation, including
  the early `_lease` refusal and gateway ownership of the channel.
- Discovery: the `analyze` description is under 600 characters and points to
  `help`. Server instructions remain at most 4096 characters for both engines
  with analysis enabled or disabled. The two `browse` descriptors match their
  pre-R23 versions byte for byte. Existing actions keep their contracts. The
  analysis directory joins the reserved internal paths for upload protection.

| Call | Result |
| --- | --- |
| `{action:"help"}` | Complete action catalog, one line of semantics each |
| `{action:"status"}` | JSON containing `engine`, `companionState` and `capabilities` for `http`, `jsonBodies` and `webSocketFrames` |
| `{action:"report",op:"export",tabId,bodies?:boolean}` | JSON with `disposition:"executed"`, `exportId`, `directory` relative to `WB_DATA_DIR` and aggregate `counts`. `bodies` defaults to false |

`help` and `status` have no tab selector and never start a companion or create
an artifact. An export before companion startup fails `CLOSED_TAB` without
launching the companion. After revocation or connection loss, the existing
connection termination contract applies. Action-inapplicable fields and
caller-supplied destination paths fail `INVALID_ARGUMENT`.

| Capability | Camoufox | Electron |
| --- | --- | --- |
| `http` | `supported` | `supported` |
| `jsonBodies` | `best-effort` | `best-effort` |
| `webSocketFrames` | `supported` | `unsupported` |

`status` and the manifest use these values. Electron exports still contain HAR;
the manifest omits `ws.ndjson` from `files` and reports
`webSocketFrames:"unsupported"`. A supported empty WebSocket export produces an
empty file. Frame payloads are outside v1 on both engines.

- Admission and cancellation: require an owned, open tab in `automation` that
  passes `assertObservable` and has no pause. The default session and named
  persistent profiles are eligible. Explicit temporary sessions fail
  `ANALYSIS_TEMPORARY_SESSION`. Popups use their browser session's eligibility.
  A pending dialog rejects a request with `bodies:true` as `DIALOG_OPEN`.
  Use the tab's presentation generation and its Stop/cancellation state, plus
  the caller and request signals, to fence the export. Recheck them after
  engine awaits and at publication. Abort an outstanding body read if a dialog
  makes the target unsafe to read. Stop or handoff that occurs mid-export
  invalidates it even if the page returns before the call settles. Tab or
  session close, generation change, revoke and cancellation also invalidate
  it. A new export is required after the boundary. Stop keeps the existing
  in-memory recorder behavior. Once resumed, a new call can export entries
  that the recorder admitted under its normal privacy rules.
- Snapshot: take a stable view of the recorder at admission, the newest 100
  terminal HTTP entries from that tab and the newest 10 eligible WebSocket
  rows with up to 10 of the newest frames per socket. Write HTTP rows and
  sockets in recorder insertion order and frames in order within each socket.
  Completed, failed and redirected HTTP entries are eligible. Private and
  handoff-frozen entries, including their late events and redirect hops, are
  excluded. The frame subset can include open sockets that still pass the
  recorder's privacy checks. Retain the recorder's profile-wide rule for
  shared and service workers. Related entries use IDs local to the export.
  A body read after admission must still match its snapshotted, eligible
  request; an evicted, incomplete or reused engine request ID cannot supply
  a body. No request or event admitted after the snapshot is exported.
- Field selection: write the bounded HTTP method, redacted URL with userinfo,
  query and fragment removed, status, protocol, normalized MIME type, sizes,
  redirect links between included entries, and measured timings when present.
  Standard HAR `headers`, `cookies` and `queryString` arrays are empty. Free-form
  status text, initiator stacks, certificate details and console output are
  outside the export. Unknown sizes and timing components use HAR's `-1` value.
  Unknown required HAR timing phases (`send`, `wait`, `receive`) use zero and
  contribute to `missingTimings`. The HAR `time` sums measured phases without
  counting TLS twice. `_elapsed` carries a recorder total when available.
  Extensions use the HAR `_` prefix.
- Optional bodies: include only complete request and response JSON
  (`application/json` or `application/*+json`), at most 16 KiB of UTF-8 each
  before and after redaction and within the recorder's own ceilings.
  Require evidence of completeness where the engine or recorder may truncate.
  Recorded request data must match its content length or all recorded Chromium
  upload elements with their bytes present. Response data must come from the
  matching completed engine request without truncation or eviction.
  Apply the existing URL, sensitive-name and credential-shape masking and
  omit any body that cannot be parsed and redacted as a complete JSON value.
  Unknown names and opaque values can evade pattern masking, so the manifest
  labels redaction `best-effort`. Serialization, staging, logs, diagnostics
  and MCP output use only the export projection, never the raw body or
  headers. `_bodyOmitted` on the HAR request or response, where applicable,
  uses `disabled`, `unsupported-type`, `too-large`, `unavailable` or
  `invalid-json`. A missing body stays missing: fetching the URL again would
  record a different response from the one the page received.

| File | Contents |
| --- | --- |
| `manifest.json` | `formatVersion:1`, `exportId`, `engine`, `tabId`, `sessionId`, `capturedAt` (UTC snapshot time), `files` (relative file names other than the manifest), `capabilities`, `redaction:"best-effort"`, `counts` and `limits` |
| `har.json` | HAR 1.2 archive. Per-entry `_id` and optional `_redirectFrom`/`_redirectTo` refer only to exported rows |
| `ws.ndjson` | One object per frame with bundle-local `socketId`, redacted `url`, `direction` (`in`/`out`), `bytes`, and numeric `opcode` when recorded |

`counts` contains `httpEntries`, `webSocketFrames`, `dropped` (recorder
row and frame eviction), `withheld` (the recorder's cumulative privacy exclusions),
`incomplete`, `omitted` (HTTP rows, sockets and frames of included sockets
discarded by export caps), `bodyOmissions` by code, and
`missingTimings`. Include `withheldReason:"human-control"` when `withheld`
is positive. Use `null` for unknown counters. `limits` contains `httpEntries`,
`webSocketConnections`, `framesPerConnection`, `bodyBytes`, `bundleBytes`,
`recorderUrlChars`, `recorderRequestBodyChars` and `earlyWorkerTrafficMayBeMissing`.

- Storage: stage in `<WB_DATA_DIR>/connections/<channel>/analysis/.partial-<id>/`
  and publish the completed directory as `analysis/<id>/` by a same-directory
  atomic rename. Only the authenticated connection supplies `<channel>`.
  The server generates an `exp_<uuid>` ID and opens new output files
  exclusively. Verify path containment and reject links, junctions and
  existing destination directories. Use only final directories as completed
  exports. Abort before publication on a failed write, invalidated authority
  or exhausted budget, removing staging on normal failures and cancellation.
  A process crash can leave a partial directory for local removal.
- Budget and lifetime: one export in progress per connection, at most
  30 seconds per export, 4 MiB across the serialized files and 20 completed
  exports over the connection's lifetime. A concurrent call fails
  `ANALYSIS_BUSY`; another export past a count or size limit fails
  `ANALYSIS_LIMIT`. Removing completed files does not restore the count.
  A completed directory remains a local file artifact after the tab, browser
  session or connection closes. Its owner can read or remove it on disk. The tool has no
  cross-connection archive, path input, reread, retention sweep or purge.
  Internal bundles and staging directories are protected from both browser
  upload paths. A lost acknowledgement for a completed publication does not
  authorize a retry.

## Camoufox investigations

R24 extends the opt-in `analyze` tool with read-only investigation of recorded
application behavior. It uses the existing authenticated companion, tab owner
and `DevToolsRecorder`. The recorder remains the sole source of browser
evidence. Analysis performs no page evaluation, new navigation, network request
or protocol collection, so every snapshot record is something the page itself
did. The existing R23 live-tab export keeps its own contract.

- Discovery: `status.capabilities.investigation` is `supported` on Camoufox and
  `unsupported` on Electron. `help` lists applicable operations for the
  registration. An investigation call on Electron fails `UNSUPPORTED_ON_ENGINE`
  with its active engine and `suggestedEngine:"camoufox"` before companion
  startup. Camoufox operations that require a tab or snapshot refuse a cold
  connection without launching it (`CLOSED_TAB` or `SNAPSHOT_UNAVAILABLE`,
  according to selector). The existing analysis opt-in and early
  authority checks apply. Server instructions stay within the R23 budget.

| Call | Result |
| --- | --- |
| `{action:"snapshot",tabId,bodies?:boolean,sources?:boolean}` | `snapshotId`, UTC capture time, counts, coverage and any `evicted` snapshot IDs for one owned tab. Both optional switches default to false |
| `{action:"list",snapshotId,kind,filter?,cursor?,limit?}` | Page of `network` or `console` records with local evidence IDs and a next cursor. Network filters cover literal path text, HTTP method, status code or class, and resource type. Console filters cover literal message text and level |
| `{action:"get",snapshotId,id,view?}` | `detail` by default, or `requestShape`, `responseShape`, `requestBody` or `responseBody` for a network record. Network detail includes measured timings, redirect IDs and an allowlisted header projection. Console detail includes structured frames when observed and related request candidates |
| `{action:"compare",before:{snapshotId,id},after:{snapshotId,id}}` | A directional comparison of two HTTP records from the same tab and browser session, including status, redirect paths, changes to measured timings and JSON key/type structure where both sides are present |
| `{action:"source",snapshotId,stackFrame,contextLines?}` | Generated position, source mapping status and, when resolved, original position and map provenance. `stackFrame` comes from console detail. An explicitly requested range of up to five lines on either side returns bounded masked text if the map contains it |
| `{action:"report",op:"export",snapshotId,evidenceIds,bodies?:boolean}` | Publish selected snapshot evidence through the existing atomic exporter. `evidenceIds` is required and non-empty. This form and the R23 `tabId` form are mutually exclusive |

### Evidence and comparison

- A snapshot fixes the admission cutoff, copies eligible terminal requests and
  admitted console records, and binds every row to the exact revision and its
  recording scope. It keeps up to the 200 newest eligible HTTP rows and 200
  console rows, ordered oldest first in each view. It carries separate counts
  for observed incomplete requests, privacy withholding, recorder eviction
  and snapshot limits. Unknown counts or fields stay unknown. A body is copied
  only if admitted, complete, masked and within the R23 per-body cap. Browser
  awaits recheck request identity and presentation. Missing records or bodies
  never trigger a fetch or retry, for the reason given in Analysis exports.
  A completed snapshot is independent of later
  recorder eviction and mutation.
- Record a frame identity and an internal document generation per committed
  frame, separate from the walker's document ID. Bind a request's known
  document at admission. Keep that generation when its response arrives
  after a navigation. A pre-commit navigation request is a pending document
  request until the engine links it to a commit; without that link its
  document is unknown. Console rows use their recorded frame/context identity.
  Keep page, subframe and worker scopes distinct. Use snapshot-local evidence
  and stack frame IDs in output.
  Juggler links document requests and commits with `navigationId`. A
  subresource arriving during that transition without a link stays unknown.
  A frame that has reported a worker does not identify the emitter of a
  frame-only exception or of a request without explicit worker or navigation
  provenance.
- Before clipping the existing console output, project structured exception
  frames from the recognized Firefox stack format. Bound parsing to eight
  frames per record and keep the timestamp clock basis. Call-site-only
  console messages expose their location and report an unavailable stack.
  Preserve the visible `browse` record shape. Camoufox request detail
  reports the initiator as `engine-unavailable` when its recorder only has
  a resource cause.
- The recorder's redirect links are observed. Console-to-request relationships
  are candidates unless the engine supplies an explicit common identity. A
  candidate requires a known common document and frame and a completed request
  within two seconds before the console event on the companion's monotonic
  receipt clock. The receipt order does not establish browser execution
  order. A resource cause is insufficient to establish an initiator.
  Return `observed` or `candidate` with the linked ID and basis of the
  relationship. Leave ambiguity visible and do not assign a cause. Shared
  worker evidence may be shown under its profile privacy rules with its own
  provenance; attribution to a document requires an observed identity.
- Use the R23 URL projection in investigation output. Allowlisted headers are
  `content-type`, `content-encoding` and `cache-control`, redacted and bounded.
  The caller may retrieve already masked JSON on request. Shape views use
  masked key paths, types and array lengths. Comparisons report structural
  changes without leaf values, plus measurements that exist on both sides.
  Missing data is distinct from equality or a measured zero. Page strings,
  logs and map text are untrusted data.
- Use the full remaining output budget for diagnostic evidence when requested.
  `list` cursors are bound to the immutable snapshot, kind and normalized
  filter. They expire with the snapshot. A mismatched cursor fails
  `INVALID_ARGUMENT`.
  Use the recorder's 100-row maximum per page and report when more rows remain.
  Keep detailed data behind its evidence ID.
  Network filters use `{path?,method?,status?,type?}` and console filters use
  `{text?,level?}`. Text matching is literal and case-insensitive. Status
  accepts an HTTP code or a class such as `"4xx"`. Shapes use JSON Pointer
  paths, including the empty root path. Mark truncated shape and redirect
  comparisons as partial. Omit timing deltas where either measurement is missing.
  Juggler timing phases require two valid absolute microsecond endpoints. A
  zero endpoint indicates missing data. Equal valid endpoints measure zero
  duration. The same phase measurements feed DevTools reads and HTTP exports.

### Source mapping

- `sources:true` requests source resolution at snapshot creation. The
  stack's document and frame must match the
  recorded load. The generated URL must identify a unique eligible, completed
  JavaScript response with full bytes still available. Compare an internal
  keyed digest of the URL before redaction, without retaining the original URL
  for this feature. An ambiguous load, redirected or incomplete body,
  unknown document or inconsistent MIME type leaves the position unmapped.
  Report `page-reported` stack evidence and `http-correlated` source
  provenance. This establishes a match to observed response bytes only.
- Derive the map filename from the SHA-256 of the complete observed script
  response. Use only the operator-provided regular file
  `<WB_DATA_DIR>/analysis-sources/<sha256>.map`. Verify containment, refuse
  links and junctions, and give the caller no input for a local path or map
  URL. The digest identifies the generated bytes; the operator supplies the
  association with the map. Hash the response bytes after content-encoding
  decoding and before charset decoding. Protect the asset directory from
  browser uploads. Verify the opened regular file identity and refuse links,
  junctions and multiply linked files. Treat paths in the map as display
  strings. The operator file is the only accepted map source.
- Start with non-indexed Source Map v3. Decode positions using the standard
  generated line and UTF-16 column rules, check bounds, and report one-based
  lines and columns. Firefox SavedFrame stack lines are one-based. The
  Juggler exception and console call-site locations use zero-based coordinates
  for the normal runtime events. The live fixture uses a non-BMP character
  before the throw and a gzip response to verify column conversion and the
  decoded-byte digest. Limit eligible decoded script responses to 4 MiB and
  map files to 8 MiB, at most eight distinct pairs per snapshot, and check the
  capture deadline during parsing. Store only the relevant mapped
  positions, a digest reference and masked local context. An excerpt comes
  only from the operator map's embedded source content and is capped at 2 KiB
  UTF-8 per frame. Discard raw generated bytes and map input after processing.
  `source` reads the frozen result; later file changes cannot alter it.
- Mapping statuses are `resolved`, `not-requested`, `source-unavailable`,
  `ambiguous-source`, `non-network-script`, `worker-unsupported`,
  `map-unavailable`, `invalid-map` and `over-limit`.
  A missing original position preserves the generated position when known.
  A resolved position may have no excerpt.

### Lifetime and publication

- Keep snapshots in the owning connection's memory. A completed snapshot is
  readable only while its tab and session still belong to the caller. Completed
  snapshots survive ordinary navigation in the same tab for before/after
  comparisons. Navigation or a presentation generation change invalidates
  in-progress capture and reads. Stop and handoff cancel in-progress calls.
  Completed snapshots remain inaccessible while a tab is paused or private.
  A completed snapshot with shared-worker evidence is also inaccessible
  while the profile's shared-worker privacy gate is closed. A change to
  that gate cancels in-progress work on the corresponding evidence.
  After an explicit return or Resume, a fresh call may read an already
  completed snapshot. It contains only the evidence fixed before that
  boundary. Tab/session close, renderer loss and connection end dispose
  affected snapshots unless a case holds them (Incident cases). Recheck snapshot membership, tab ownership and the
  current call's presentation generation after awaits and before publication.
- Admit a snapshot in automation mode with an observable owned tab and no pause.
  Use the dialog guard for JSON and generated-script body reads.
  Bound a snapshot build to 30 seconds. Permit one snapshot build in flight
  per connection. Keep up to four snapshots and 8 MiB per connection, at most
  4 MiB per snapshot. Refuse an over-budget build with `ANALYSIS_LIMIT`.
  Evict the oldest completed snapshots only when required
  to admit a successful new one. Report those IDs in `evicted` and retain at
  most 32 recent eviction IDs for `SNAPSHOT_EVICTED`. A failed or cancelled
  build leaves earlier snapshots usable. Unknown, expired and foreign IDs
  otherwise fail `SNAPSHOT_UNAVAILABLE`.
  Unknown evidence under an accessible snapshot fails `UNKNOWN_ENTRY`.
- Allow in-memory investigation in an owned temporary session; R23's temporary
  session refusal applies to disk publication. The snapshot export writes only
  selected evidence through R23 budgets, upload protection and publication
  guards. The snapshot form adds `evidence.json` with a format version,
  snapshot-local evidence IDs, coverage and structured positions. HAR
  contains the selected HTTP rows using the R23 field policy, and the evidence
  index relates its row IDs back to the snapshot. JSON body text goes to disk
  only when the call explicitly requests it and it already exists in the
  snapshot. The report includes membership and positions for selected console
  records but omits source excerpts. Its related request IDs and HAR redirect
  links refer only to selected HTTP rows. Selection reports omit WebSocket frames.

## Incident cases

R25 adds cases to the opt-in `analyze` tool on Camoufox. A case groups snapshots of
several tabs and sessions with evidence the browser cannot observe, keeps derived
results recomputable and publishes a sealed report. Analysis still sends no page
request and evaluates no page code, so every record is something the page did or
something a person supplied.

| Call | Result |
| --- | --- |
| `case {op:"open", title}`, `{op:"view", caseId}`, `{op:"close", caseId}` | `caseId`; snapshot states (`live`, `detached`, `disposed`), records and summaries; release |
| `snapshot {…, caseId, label?, run?}` | An R24 snapshot held by the case. `run {variant, attempt, procedure?, summary?}` records a reproduction attempt; the procedure is kept only as SHA-256 |
| `attach {caseId, …}` with one of `snapshotId`, `view`, `report`, `operatorLog`, `scenario` | One record: an existing snapshot, the last observed page text, the user's report, operator log lines or a scenario |
| `correlate {caseId, anchor?, clockSkewMs?}` | Per-layer ledger for the anchor (default: the latest user report) |
| `compare {caseId, before, after}`, `{caseId, scope:"snapshots", before, after}` | Record or whole-snapshot comparison across tabs and sessions of the case |
| `reproduce {caseId}` | Attempt outcomes and variant verdicts against the scenario |
| `report {op:"publish", caseId, findings, bodies?}` | Sealed report in `connections/<channel>/analysis/rpt_<uuid>/` |
| `report {op:"verify"}`, `{op:"open"}`, `get {reportId, id}` | Read a report of this connection or of `analysis-library`, on either engine, without starting a browser |

- Retention: a case holds its snapshots outside the four-snapshot LRU (12 per case,
  24 and 32 MiB per connection) so multi-run investigations keep their evidence.
  Closing a tab detaches a held snapshot of the default or a named persistent session
  instead of disposing it; closing a temporary session still disposes its evidence,
  because a temporary session promises no trace. Detached snapshots answer without
  page gates; snapshots of an open tab keep the R24 gates.
- Sources: every record has `source` (`browser-recorded`, `browser-observed`,
  `user-reported`, `operator-supplied`, `tool-derived`, `agent-authored`) and
  `layer` (`browser`, `server`, `user`, `tool`), so a report never presents a
  statement or a server log as something the browser saw.
- Recording: the recorder keeps allowlisted correlation headers (request IDs, trace
  context, `date`, cache status, `server-timing`, parsed `WWW-Authenticate`) at
  record time in their own 512-byte budget, so a long header list cannot push out the
  request ID. Snapshots report human-control windows (start floored and end ceiled to
  the second, approximate withheld counts), `recordedSince` and `evictedUntil`, so an
  investigation can state when the browser was not recording. With `bodies:true`,
  responses with status ≥ 400 add `errorSignals`: allowlisted error-code paths
  (integers up to 99999 or short tokens that start with a letter, so OTP-shaped values
  stay masked), OAuth `error` parameters and a 1 KiB masked excerpt of non-JSON error
  pages. `browse` rows are unchanged.
- Operator files: logs (`analysis-inbox/<slug>.jsonl`, 4 MiB, 20 000 lines) and
  scenarios (`analysis-scenarios/<slug>.json`, 64 KiB) are regular files chosen by
  slug and read with the source-map file guards. Log lines keep allowlisted fields
  (time with offset, IDs, method, path without query, status, error code and class,
  message, service, build, scenario, rule, trigger, duration, level); identity fields
  are refused and counted, and emails and IPv4 addresses in text are masked. Only lines
  a correlation or reproduction cites become evidence (200 per case).
- Page view: `attach view` copies the agent's last observed text of the tab (`snap`
  must be the tab's latest snapshot ID) without evaluating the page; sensitive fields
  stay withheld as in observation.
- Correlation: equal identifiers give `matched`; method, path and time within the skew
  give `candidate` or `ambiguous` and never become matches. The anchor time is placed
  against human-control windows (`inside-window`, `outside-window`, `ambiguous`). Each
  ledger layer is `found`, `matched`, `candidate`, `ambiguous`, `missing` with a code,
  `not-supplied` or `not-observable-by-browser`. The server-internal cause is always
  `not-observable-by-browser`, citing the server log when one matched.
- Reproduction: the scenario states the trigger and the expected outcomes; the owned
  application returns the fault itself. An attempt's request is the matching request
  recorded after the previous case snapshot of the same tab (recorder sequence). A
  trigger is `confirmed` only by the masked request JSON or by a server log line with
  `trigger:true`; unconfirmed attempts never count. A fault is `reproduced` when every
  confirmed attempt matches and the required count is reached; a fix is `recovered`
  when confirmed attempts match the fixed expectation and none matches the fault.
- Findings: `observation` cites browser, operator or derived evidence; `inference`
  needs `confidence`; `gap` lists `missing` codes or cites a correlation or a
  human-control window. Publication refuses invalid findings (`FINDING_INVALID`) and
  evidence of temporary sessions (`ANALYSIS_TEMPORARY_SESSION`).
- Reports: `manifest.json`, `report.json`, `har.json` (R23 field policy), `report.md`
  and `SHA256SUMS`. Records carry the SHA-256 of their canonical JSON; derived records
  carry their algorithm and inputs. `verify` checks files, record digests, citations
  and labels and recomputes every derived result. It proves integrity, not authorship
  (`authenticity:"not-signed"`). Reports share the R23 budgets and atomic publication.
  Connection reports stay private to their connection; a person copies a report to
  `analysis-library/<reportId>/` to let later connections read it. Report and operator
  folders are refused by both upload paths.
- Engines: case actions are Camoufox-only and refused on Electron before startup
  (`UNSUPPORTED_ON_ENGINE`); report reads work on both engines and cold. `case open`
  starts the companion; other case calls on a cold connection fail `CASE_UNAVAILABLE`.

## Script runner

Action `run` (`src/browser/runner/`; rationale D20): `{script, tabId?, timeoutMs?}` runs a short Playwright-like script in one call.

- Sandbox (`sandbox.mjs` on Electron; `camoufox/runner-sandbox.mjs` on Camoufox): one hidden isolated sandbox per run (`BrowserWindow` with `sandbox` + `contextIsolation` + shared in-memory `wb-runner` partition on Electron; dedicated single-use hardened headless Camoufox process/context on Camoufox, optionally pre-warmed as at most one unused blank spare with idle TTL and never reused across runs), no Node in any frame or worker, strict CSP (`default-src 'none'`), every request cancelled/aborted except its exact `data:` bootstrap URL, and navigation, popups, permissions, downloads, dialogs, webviews and DevTools denied. Connections outside request interception go nowhere: a dead fixed proxy (`http://127.0.0.1:9`, loopback not bypassed) for preconnects, WebRTC disabled/proxied-only with its constructors deleted before the script runs, and DNS prefetch off. Its only exit is the per-run 32-byte nonce-checked bridge (`window.__wbBridge.call(op, args)` from `app/runner-preload.cjs` on Electron; nonce-checked Juggler binding fenced to the exact bootstrap document and main context on Camoufox). `routeOp` accepts only that run's own sandbox main frame, on its bootstrap URL, with the nonce (constant-time compare). The sandbox process tree is hard-terminated when the run ends, which also ends a CPU-bound script; startup honors the run deadline and caller cancellation. Node `vm`, the page world and `utilityProcess` are not used to run scripts.
- Compile check (`syntaxError`, main, nothing runs): the script must parse as one async function body on its own (the dynamic-function parser, so a script that closes the wrapper and continues outside it fails) and the whole program must compile (`vm.Script`); otherwise the run ends `syntax` (`SCRIPT_SYNTAX`) before any sandbox exists.
- Bridge (`bridge.mjs`): an op allowlist (`open`, `navigate`, `click`, `fill`, `type`, `press`, `select`, `upload`, `scroll`, `evaluate`, `dialog`, `read`, `find`, `snapshot`, `wait`, `tabs`, `close`) with strict argument shapes; no `run`, `handoff`, `respond`, `revoke`, points or page-world evaluate. `validateOp` then runs the host's own `validateArgs` on the arguments it built, so whatever the host would refuse is refused before anything runs (`INVALID_RUNNER_OP`, catchable, never sealing); `BrowserHost.execute` tags its own argument refusals `requestedInputDispatched:false`. Each op is one `BrowserHost.execute` call under the run's caller (same session, through every gate and the pipeline above); input ops render no snapshot. The run caller's `assertLive` runs before every op and right before every dispatch: it refuses once the run has ended, and when any tab of the run is stopped, paused or under the person's control (a synchronous host check), and the run then ends at once (`RunnerBridge.end` aborts it, so ops in flight are refused before they dispatch).
- Native requests a step opens (JS dialogs, file choosers, permission prompts) belong to the run's own caller, not to the step: they outlive the run, and the agent answers them with `handle_dialog` or `respond` after the run's result.
- Floods: at most 2000 ops per run, refused ones included (then the run ends `limit`, `RUN_LIMIT`), and 4 in flight at once (`RUN_BUSY`, catchable). `open` is refused at 32 open tabs per session (`TAB_LIMIT`, direct calls too). A tab joins the run (final view, interruption check) only once the host accepted it as the caller's own.
- Outcomes: `not-executed` throws a catchable `RunnerError` (nothing was sent, so continuing can never resend input). `executed` with a code throws a catchable error and counts as executed, also when its observation could not follow (`observed:false`, `operationPending`). An accepted `close` or `dialog` answer counts as executed. `uncertain` seals the bridge: every later op is refused, even when the script catches, and the run ends. Stop, handoff and other pauses (the host's pause reason), caller end, cancellation and the deadline end the run. Auto-wait retries only `TARGET_NOT_FOUND` and `NOT_ACTIONABLE`, within the op timeout (default 5 s, max 10 s, the host's `wait` bound) and the deadline; nothing else retries.
- Deadline: default 60 s, 1–100 s, inside the 120 s gateway call limit; an op still in flight after the end gets 3 s to settle and is then `unknown` (uncertain) if it was input.
- Report (text): status line (`executed`/`uncertain`/`not-executed`/`observed` `run`), then `run <status> N steps T ms[: message]`, one line per step for the first 60 (`<n> <outcome> <op> <target> [code=…] <ms>ms`, then `+N more steps`; typed text and files shown only as counts), `return <json>` up to 4000 characters (`…(+N)` says how much was cut), `console:` lines (300 characters each, 2000 together), and `-- <tab>` with each touched tab's final diff against the agent's last view (steps never move it). Final views: at most 4 tabs, 6000 characters each and 12 000 together, cut at line boundaries, all within one budget of `min(10 s, 115 s − elapsed)`; tabs over a cap or the budget print `-- <tab> not shown: observe <tab>`, and a tab parked behind a dialog prints the dialog. The whole report is cut at 24 000 characters. `replaySafe:false` when anything executed or is uncertain.
- Everything from the script's world is data: the wrapper captures the builtins it needs before the script runs, and main believes only a plain `{status, …}` object of strings, then clips and escapes every field (line breaks, C0/C1 controls, U+2028/2029 and bidi controls) like the console lines. A malformed answer is `error` with the steps and `replaySafe` kept.
- The lease digest covers the script like every argument (`src/shared/authority.mjs`), so a ticket never authorizes a different script.

## Human DevTools

- Native menu `Open DevTools (while you have control)` is enabled only in `native-handoff`; the host refuses it in every other mode. It opens the page view's DevTools in detached mode, never the toolbar's or shield's.
- DevTools close whenever the mode leaves `native-handoff`, including a fail-closed exit to `draining`, and when the page closes. A front end still loading (`devtoolsOpening`) is awaited, within a bound, before it closes.
- `#resume` closes DevTools after `beginReturn` and before the trusted return observation, then returns window focus to plugin chrome. That return is person-initiated, so it may focus; agent-initiated opens and actions never do.
- DevTools that open after a slow front-end load are closed by the `devtools-opened` handler whenever the mode is not `native-handoff`, however long the load took; the bounded wait in `#closeDevTools` never leaves them open.
- DevTools appearing in `automation` is closed and fails closed (`devtools-outside-handoff`). Appearing in `draining` or `returning`, it is only closed.
- The agent's own CDP session stays attached while DevTools opens and closes (Chromium multi-client).

## Handoff state machine

Two gates per page: `p.paused` (null or a reason) blocks input; `presentation.mode`
blocks observation with `PRIVATE_HANDOFF` unless it is `automation` (or `returning`
for the trusted return check). Every transition increments `generation`.

| From | Event | To |
| --- | --- | --- |
| automation | person clicks or types on the shield; toolbar Take control; menu Human handoff; `handoff` action | draining, paused = reason |
| any | fail-closed trigger | draining, paused = trigger |
| draining | lane idle, held keys and buttons released, CDP native mode on | native-handoff: shield hidden; page focused when the person started it, window only flashes (`flashFrame`) for an agent `handoff` |
| native-handoff, draining, or paused automation | toolbar Return or Resume; menu Resume automation | returning |
| returning | fresh trusted observation passes | automation, paused = null |
| returning | observation fails | draining, paused = `return-failed` |
| native-handoff | return refused because keys/buttons are still held | native-handoff, same generation; private return-failure notice |

- Resume comes only from that window's toolbar document or native menu; no tool action resumes. Resume is refused while a page dialog is pending.
- A return attempt has a 25 s bound, including its queue wait. Timeout aborts the attempt, never the actual-operation fence. A late step checks cancellation before any next phase or commit; a newer Stop/interruption stays paused. An explicit retry queues behind any actual command still settling, without replaying page input.
- Failed returns show **Return failed / 반환 실패** and a human-only **Retry return / 반환 재시도** action, rather than a permanent switching indicator. The failed tab stays shielded/private; `CONTROLS_HELD` before covering instead leaves the native release path reachable without advancing generation. Actual release edges on the page, shield or trusted toolbar update held-control tracking; focus changes never clear it and releases never resume automation.
- Dead or failed child OOPIF sessions never trap handoff or return in `draining`: `FrameDriver` skips failed iframe targets in `setNativeMode`, probes orphaned descendants after a parent target detaches, and retires a child session only on Chromium's own definitive session-gone proof (`Session with given id not found` / `No target with given id` / `Target closed`), preserving live child startup fences. On human **Retry return** after an `automation-mode` failure, `#resume` forces a clean CDP reconnect behind the actual-operation fence before reapplying automation mode; on explicit human **Take control** when main CDP is wedged, `#handoff` may detach CDP so the person is never locked out, and any handoff that was detached at any point conservatively privatizes all non-empty editable fields on return. `waitForRelease` honors drain abort signals so `Stop` unblocks the tab lane immediately.
- A trusted return with tracked native controls may query the existing native helper once (1.5 s bound) to reconcile lost releases. It returns only aggregate `{mode:'input-idle', known, idle}`: no key names, characters, history, hooks, input injection or consent prompt. `known && idle` clears only stale native key/button tracking, and only with the same input revision, mode, generation and live return signal. Shield initiating controls and wheel gestures retain their existing release rules; Stop is never cleared by this query.
- Physical idle uses the `GetAsyncKeyState` high bit for all keyboard and physical mouse buttons. Before and after sampling, the helper must verify the exact foreground owner HWND/PID, the calling thread's active input desktop (`UOI_IO`), desktop hook-control access, sufficient token integrity and equal UIAccess; the last-input timestamp must be unchanged. Unknown/inaccessible/background input is never treated as released. This is a guarded point-in-time poll, not an atomic all-key snapshot; host input events invalidate an in-flight result.
- `list_tabs.returnFailure` is null after a successful return, otherwise `{attempt, stage, code, retry:'human-only', interruptedBy?}` for the latest failure. Only fixed stage/code metadata is exposed: no raw browser error, URL, title, secret or held-key name. A private tab's null URL/title still mean withheld metadata, not an empty page. No automatic retry is performed.

| Return stage | Check |
| --- | --- |
| `withdraw-requests`, `queue`, `initialization`, `cleanup` | withdraw old choices; await the tab lane, startup and actual browser cleanup |
| `controls` | observe releases or reconcile stale native tracking with trusted Windows idle proof, then begin the covered return |
| `devtools`, `reconnect`, `automation-mode` | close human DevTools; reconnect a detached debugger before configuration; restore automation mode |
| `presentation`, `privacy`, `observation` | prove a frame; privatize human fields; read the root document |
| `devtools-flush`, `commit` | flush this profile's recordings while private; finish only the current live return |

- Stop (`explicit-stop`) blocks input without changing mode, survives hide, show and handoff, and clears only on Resume.
- In `elevated` mode, while a tab is in `automation`, not paused, and covered by a healthy visible shield (`shielded()`), direct pointer and keyboard input on the shield is ignored (`event.preventDefault()`, `#nativeRelease()`, without setting held-shield controls or `unknownGesture`) instead of triggering `shell-pointer-intervention` or `shell-keyboard-intervention`. Explicit toolbar **Take control** / **Stop agent** / **Elevated · Revert**, native menu actions, `handoff` (e.g. CAPTCHA), `unexpected-page-input` escape-path triggers, and all fail-closed triggers remain active. Clicking **Elevated · Revert** (toolbar `revert-standard`) or menu `Revert connection to standard mode` downgrades the entire connection synchronously to `standard` (one-way) while preserving any existing Stop or `native-handoff` state.
- The gesture that starts a handoff is never delivered. A wheel cannot confirm a handoff; an explicit control is required.
- Fail-closed triggers: `unexpected-page-input`, `page-not-shielded`, `presentation-hidden`, `presentation-minimized` (automation only), `presentation-navigation-blocked`, `presentation-renderer-lost`, `presentation-lost`, `devtools-outside-handoff`.
- Other pause reasons: `human-handoff`, `shell-pointer-intervention`, `shell-keyboard-intervention`, `inherited-native-handoff`, `return-failed`, `permission-revocation`.
- Toolbar messages count only from the window's own toolbar frame and URL (Electron) or the companion's own 32-byte token-authenticated loopback endpoint paired with Camoufox's trusted parent-chrome `#nav-bar` toolbar (`ChromeToolbarClient` in `src/browser/camoufox/presentation.mjs`, Camoufox — zero web-content DOM injected and 0px `outerHeight - innerHeight` delta, paired with the isolated-world `__wbTrustedInput` guard); the companion process enforces every mode rule.
- Chrome documents never navigate, open windows or attach webviews; an attempt fails closed.
- Pages keep painting while occluded (`CalculateNativeWinOcclusion` disabled before app ready). `FrameDriver.presented()` is bounded (3 s) and fails as `CAPTURE_FAILED`, never a hang.

## Native requests and permissions

- One interface: `requests` lists; `respond` takes `requestRef` and exactly one of `optionRef`, `files` or `cancel:true` (`text` only for a prompt option). Refs are handles, not approvals.
- Kinds: `javascript-dialog` (alert, confirm; plus prompt on Camoufox), `file-picker` (HTML file input), `hid`, `usb`, `notifications`, `geolocation`.
- Requests are withdrawn, not denied, on Stop, handoff, return start, hide, disconnect, navigation, caller end, document change and expiry (120 s). A script step's requests belong to the run's own caller, so the end of the run does not withdraw them.
- `upload` files and `respond` files: local drive-letter paths only, resolved to their real path (`fs.realpath`), which must be a regular file and is what the page receives; a network or device path (`\\host\share`, `\\?\…`, `//host`) is refused before any filesystem call, which could otherwise send the user's NTLM credentials to that host.
- A human deny or cancel is terminal for that scope within the connection.
- Policy `browser-policy.json`, loaded once per connection, never from MCP arguments:
  - `disabled`, or missing or malformed: no new grants.
  - `manual`: OS consent through `native-consent.exe`.
  - `delegated`: `permissions` ⊆ {hid, usb, notifications, geolocation}, `origins: owned-pages`, `selection: offered-option`, `lifetime: caller-generation`, `newGrants: true`. The live authenticated owner picks an offered option through `respond`.
  - Optional `"automationMode": "standard" | "elevated"` and `"engine": "camoufox" | "electron"` are accepted on `disabled`, `manual`, and `delegated` shapes (omitted → `standard` / `camoufox`; unknown values fail validation like any malformed policy). `WB_AUTOMATION_MODE` and `WB_ENGINE` override the policy values when set.
  - Shipped default: `delegated` with all four kinds, standard automation mode, and Camoufox engine (no `automationMode` or `engine` key).
- `revoke` closes every window of the connection by terminating the companion; only the gateway confirms the exit.
- Unsupported, refused with a reason: Bluetooth, serial, display capture, File System Access pickers; `window.prompt` on Electron 44.9.1 (supported on Camoufox); WebHID/WebUSB on Camoufox (use `WB_ENGINE=electron` or `"engine": "electron"`).

## Result vocabulary

- `disposition`: `observed`, `executed`, `uncertain` (with `replaySafe:false`), `not-executed`, `connection-terminated`.
- Text actions (all except `JSON_ACTIONS` in `src/mcp/tool.mjs`): status line plus body text, and an image block only with `screenshot:true`. JSON actions: `status`, `list_tabs`, `create_session`, `list_sessions`, `close_session`, `requests`, `respond`, `permissions`, `downloads`, `revoke`, `console`, `network`, `inspect`, `performance`.
- `isError`: true for `not-executed`, `uncertain`, `failed` and `failed-or-unknown`, and for a text result carrying a `code` (page-script error, failed navigation, `WAIT_TIMEOUT`). `executed` with `observed:false` is not an error.
- Errors: `BrowserHostError(code)` from `contract.fail()`. Text actions answer `failed <action> … code=<C>` (or `not-executed … dispatched=false`) plus `reason …` and candidates. JSON actions answer `{disposition, code, reason, replaySafe:false}` with disposition `failed-or-unknown` or `not-executed`. Code inventory: `grep "fail('" src` (not mirrored here).
- Runtime capability report: `BrowserHost.status().capabilities`.
- Analysis: the `analyze` export refusal codes `ANALYSIS_TEMPORARY_SESSION`,
  `ANALYSIS_BUSY`, `ANALYSIS_LIMIT` and `ANALYSIS_WRITE_FAILED` denote an
  ineligible session, concurrent export, exceeded budget, and refused/failed
  destination write respectively. Pre-publication refusals return
  `not-executed`. Reuse `AUTOMATION_PAUSED`, `PRIVATE_HANDOFF`,
  `PRESENTATION_CHANGED`, `CLOSED_TAB`, `FOREIGN_TAB`, `DIALOG_OPEN`,
  `CONNECTION_CLOSED`, `ABORTED` and `TIMEOUT` at the corresponding gates.
  Transport failure with unknown publication outcome is `failed-or-unknown`
  with `replaySafe:false`. Analysis capabilities and per-body omission
  codes are defined in Analysis exports.
- Investigations: `UNSUPPORTED_ON_ENGINE` signals that the active engine
  lacks the operation. `SNAPSHOT_UNAVAILABLE` covers unselectable snapshots.
  `SNAPSHOT_EVICTED` identifies a recent eviction by the caller's own budget.
  Reuse `UNKNOWN_ENTRY` for an unknown evidence or frame ID in a selectable
  snapshot, and the analysis publication and lifecycle refusal codes at
  the corresponding gates. A generated position with an unresolved source
  map is an observed result with its mapping status.
- Incident cases: `CASE_UNAVAILABLE`, `CASE_LIMIT`, `STALE_VIEW`, `OPERATOR_FILE_UNAVAILABLE`,
  `OPERATOR_FILE_INVALID`, `SCENARIO_UNAVAILABLE`, `FINDING_INVALID` and `REPORT_UNAVAILABLE`
  name an unknown case, a case budget, an outdated page view, a missing or invalid operator
  file, a missing scenario, invalid findings and an unreadable report.
- `STALE_REF`/`STALE_FRAME` errors include recovery guidance (a `note` in text, `recovery` in JSON): observe the same tab again for current element and iframe refs after handoff/return. This never authorizes replaying an executed or uncertain input.
