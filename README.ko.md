[English](README.md) | **한국어**

# win-browser

**AI 에이전트를 위한 Windows x64 MCP 브라우저 서버 — 토큰을 아끼는 텍스트 diff 관측, 같은 창에서 바로 넘겨받는 사람 제어권 인계, WebHID/WebUSB 하드웨어 지원을 제공합니다.**

[![Latest Release](https://img.shields.io/github/v/release/eerraa/win-browser?label=release)](https://github.com/eerraa/win-browser/releases/latest)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-0078D4.svg)](#빠른-시작)

> 최신 Windows x64 배포판은 [**GitHub Releases**](https://github.com/eerraa/win-browser/releases/latest)에서 내려받을 수 있습니다. Node.js 설치, 수동 빌드, 호스트 앱 패치가 필요 없습니다.

---

## 왜 `win-browser`인가 (설계 철학)

기존 브라우저 MCP 서버는 매 단계마다 거대한 DOM/접근성 덤프나 스크린샷으로 토큰을 대량 소모하거나, 로그인 차단·고아 프로세스·사람 개입 불가 문제를 겪기 쉽습니다. `win-browser`는 다섯 가지 원칙을 중심으로 설계되었습니다.

- **픽셀 대신 간결한 텍스트 diff**: 화면을 영구 `e<n>` 참조가 붙은 짧은 텍스트 스냅샷으로 투영하고, 클릭·입력 뒤에는 바뀐 부분의 **diff**(`+` / `~` / `-`)만 돌려줍니다. 스크린샷은 `screenshot: true`로 요청할 때만 첨부됩니다.
- **같은 창에서 이뤄지는 사람-에이전트 제어권 인계**: 창은 OS 키보드 포커스를 뺏지 않는 백그라운드 일반 창으로 열리며 작업 표시줄 강조로 위치를 알립니다. 로그인·2FA·CAPTCHA가 필요하면 **직접 조작(Take control)** 을 누르거나 에이전트가 `handoff`를 호출해 **같은 실제 창**에서 바로 처리합니다. 에이전트는 제어권을 스스로 되찾거나 **중지(Stop)** 를 해제할 수 없습니다.
  - **Camoufox (기본)**에서는 제어 캡슐이 웹페이지 DOM을 건드리지 않고 Firefox 자체 주소창(`#nav-bar`)에 0 px 높이 변화로 내장되며, 예기치 않은 신뢰 입력이 들어오면 안전하게 일시정지합니다.
  - **Electron (`win-browser-hid`)**에서는 상단 제어 툴바와 투명 입력 보호막이 자동화 중 페이지를 감싸고, 직접 조작 시 즉시 해제됩니다.
- **작업에 맞는 이중 엔진 구성**:
  - **Camoufox (패치된 Firefox 158, 기본)**: 일반 웹 상호작용, 주요 서비스 로그인 호환성, 이름 있는 영구 프로필, 네이티브 `alert`/`confirm`/`prompt`, Juggler + 읽기 전용 Firefox RDP 개발자 도구.
  - **Electron 44.9.1 (내장, `WB_ENGINE=electron` 명시 선택)**: **WebHID / WebUSB** 물리 장치 작업(VIA/QMK 키보드 설정기, USB/HID 도구 등).
- **자체 프로필만 사용 — 개인 브라우저 미접근**: 모든 데이터는 지정한 `WB_DATA_DIR`에만 저장되며 Chrome·Edge·Firefox의 쿠키나 프로필을 절대 복사하지 않습니다. 영구 Camoufox 프로필(`default`, `work`, `personal` 및 커스텀 슬러그)은 원자적 PID 잠금으로 보호됩니다.
- **격리 및 fail-closed**: 네이티브 Windows 실행기(`bin\bridge.exe`)가 모든 자식 프로세스를 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object 안에서 띄워 MCP 호스트 종료 시 고아 프로세스가 남지 않습니다. 컴패니언은 첫 실제 동작 전까지 지연 시작되며, 프로세스 메모리 전용 32바이트 PSK로 인증된 네임드 파이프로 통신합니다.

---

## 아키텍처

```mermaid
flowchart LR
  Host["MCP 호스트<br/>(Claude Code, Codex, Pi, Antigravity 등)"] -->|stdio MCP| Bridge["bin/bridge.exe --mcp<br/>(Windows Job Object + MCP 게이트웨이)"]
  Bridge <-->|"네임드 파이프<br/>(메모리 전용 32바이트 PSK)"| Comp["지연 시작 브라우저 컴패니언<br/>(첫 동작 시 기동)"]
  Comp -->|"기본 (WB_ENGINE=camoufox)"| CFX["Camoufox / Firefox 158<br/>Juggler 파이프 + 로컬 RDP<br/>네이티브 #nav-bar 제어 툴바"]
  Comp -->|"명시 선택 (WB_ENGINE=electron)"| EL["Electron 44.9.1 / Chromium<br/>CDP + 투명 보호막<br/>WebHID / WebUSB 하드웨어"]
```

- **내장 Electron (`runtime\`)**은 MCP 게이트웨이·Camoufox 컴패니언·`--setup-camoufox`를 실행하는 내장 Node 런타임(`ELECTRON_RUN_AS_NODE=1`)이자 WebHID/WebUSB 폴백 엔진 역할을 겸합니다.
- **공유 Camoufox (`engines\camoufox\158.0.1-beta.41`)**는 버전 폴더 바깥에 1회 설치해 공유하므로, 업그레이드 때마다 ~1.32 GB를 다시 받지 않고 ~152 MB 패키지만 교체합니다.

---

## 빠른 시작

### 1. Windows x64 패키지 다운로드 및 해시 확인

[GitHub Releases](https://github.com/eerraa/win-browser/releases/latest)에서 `win-browser-v0.8.1-windows-x64.zip`과 `.sha256` 파일을 내려받아 검증한 뒤 원하는 경로(예: `C:\Tools\win-browser`)에 압축을 풉니다.

```powershell
(Get-FileHash .\win-browser-v0.8.1-windows-x64.zip -Algorithm SHA256).Hash.ToLower()
Get-Content .\win-browser-v0.8.1-windows-x64.zip.sha256
```

### 2. 고정 Camoufox 158 런타임 1회 설치

압축을 푼 `win-browser` 폴더에서 PowerShell을 열고 아래 명령을 실행합니다.

```powershell
& .\bin\bridge.exe --setup-camoufox
```

고정된 업스트림 빌드([`daijro/camoufox`](https://github.com/daijro/camoufox) `v158.0.1-beta.41`, 약 1.32 GB)를 내려받아 정확한 바이트 크기·SHA-256·ZIP 엔트리 보안 검사를 통과한 뒤 `%LOCALAPPDATA%\independent-windows-browser\engines\camoufox\158.0.1-beta.41`([단일 루트 관리형 설치](https://github.com/eerraa/win-browser/blob/main/docs/usage.ko.md#단일-루트-고정-경로와-업데이트)에서는 `<홈>\engines\camoufox\158.0.1-beta.41`)에 원자적으로 배치합니다.

> **오프라인 설치**: 공식 `camoufox-158.0.1-beta.41-win.x86_64.zip`을 미리 내려받은 경우:
> `& .\bin\bridge.exe --setup-camoufox --zip "C:\경로\camoufox-158.0.1-beta.41-win.x86_64.zip"`

### 3. MCP 호스트에 등록

호스트마다 별도의 절대 경로 `WB_DATA_DIR`을 지정합니다.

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
<summary><strong>Antigravity 및 일반 MCP 호스트 (JSON)</strong></summary>

**Antigravity**에서는 **MCP Servers → Manage MCP Servers → View raw config** (`~/.gemini/config/mcp_config.json`)에 아래 항목을 병합하세요(표준 stdio MCP 호스트도 동일한 `command` / `args` / `env`를 사용합니다):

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
<summary><strong>선택: WebHID / WebUSB 하드웨어 전용 등록 추가 (<code>win-browser-hid</code>)</strong></summary>

Firefox는 WebHID/WebUSB를 지원하지 않으므로, VIA/QMK 키보드 설정기 같은 물리 장치 작업이 필요하면 `WB_ENGINE=electron`과 별도 `WB_DATA_DIR`로 보조 서버를 함께 등록합니다.

```powershell
claude mcp add --scope user win-browser-hid `
  -e WB_ENGINE=electron `
  -e "WB_DATA_DIR=$env:LOCALAPPDATA\independent-windows-browser\claude-code-hid" `
  -- "C:\Tools\win-browser\bin\bridge.exe" --mcp
```

두 등록 모두 첫 실제 호출 전까지 브라우저 프로세스를 띄우지 않으므로(`companionState: "not-started"`), 유휴 메모리를 거의 쓰지 않습니다.

</details>

### 4. 동작 확인

호스트를 재연결하거나 새 세션을 연 뒤, 에이전트에게 `browse` 도구로 `status` 확인과 `https://example.com/` 열기를 요청해 보세요. 정상 동작 시 `engine: "camoufox"`와 함께 아래와 같은 간결한 텍스트 결과가 반환됩니다.

```text
executed open tab=t1 snap=s1 session=ctx1 name="Default"
url https://example.com/
title "Example Domain"
e1 heading "Example Domain"
e2 link "More information..."
```

*(Camoufox를 아직 설치하지 않았더라도 MCP 서버는 정상 연결되며, `status`가 정확한 `--setup-camoufox` 명령을 안내하고 `open` 호출 시 `CAMOUFOX_NOT_INSTALLED`를 반환합니다.)*

---

## 제공되는 `browse` 도구

MCP 도구 `browse`가 33개 action을 제공합니다.

| 범위 | action |
| --- | --- |
| 페이지·탭 | `open`, `navigate`, `list_tabs`, `close_tab` |
| 격리 세션·영구 프로필 | `list_profiles`, `create_session`, `list_sessions`, `close_session` |
| 관측·읽기 | `observe`, `read`, `evaluate` |
| 개발자 도구 (간결한 JSON) | `console`, `network`, `inspect`, `performance` |
| 입력·폼 | `click`, `fill`, `type`, `press`, `select`, `scroll` |
| 업로드·다운로드·대화상자 | `upload`, `downloads`, `handle_dialog` |
| 네이티브 요청·권한 | `requests`, `respond`, `permissions` |
| 표시·사람 인계·상태·회수 | `hide`, `show`, `handoff`, `status`, `revoke` |
| 격리 멀티스텝 스크립트 | `run` |


## Opt-in analysis exports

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

---

## 안전 모델 및 설정

- **기본 `standard` 모드**: 비밀번호·OTP·카드번호 등 민감한 입력 칸에 에이전트가 비어 있지 않은 값을 입력하려 하면 `SENSITIVE_INPUT_REFUSED`로 거부하고, 민감한 값이 화면에 있는 동안 `evaluate`/`console(expression)`도 `SENSITIVE_PRESENT`로 차단합니다. 로그인·CAPTCHA·2FA는 `handoff`로 사람이 직접 처리합니다.
- **명시적 `elevated` 옵트인**: 사용자가 직접 `WB_AUTOMATION_MODE=elevated`, `browser-policy.json`, 또는 브라우저 툴바의 1클릭 **권한 상승** 버튼으로만 켤 수 있습니다. 값 마스킹·`SENSITIVE_PRESENT`·수동 CAPTCHA 인계·1클릭 단방향 **권한 해제**는 그대로 유지됩니다.
- **환경 변수**:

| 변수 | 필수 | 값 / 기본값 | 설명 |
| --- | --- | --- | --- |
| `WB_DATA_DIR` | **필수** | 절대 경로 | 호스트별 프로필·다운로드·`user-preferences.json` 저장소 |
| `WB_ENGINE` | 선택 | `camoufox`(기본) \| `electron` | `browser-policy.json`의 기본 엔진 재정의 |
| `WB_ANALYSIS` | No | `0` (default) \| `1` | Enable the separate `analyze` tool for this registration |
| `WB_AUTOMATION_MODE` | 선택 | `standard`(기본) \| `elevated` | 자동화 모드 고정(정책·저장 설정보다 우선) |
| `WB_PERSISTENT_PROFILE` | 선택 | `1`(기본) \| `0` / `false` | 디스크 영구 Camoufox 프로필 사용 여부 |
| `WB_CAMOUFOX_PATH` | 선택 | `camoufox.exe` 또는 폴더 절대 경로 | 사용자 지정 Camoufox 바이너리 경로 |

- **정책 파일 (`browser-policy.json`)**: 연결 시작 시 패키지 폴더에서 1회 로드됩니다. 기본 배포본은 `hid`, `usb`, `notifications`, `geolocation`에 `"mode": "delegated"`를 사용하며, 필요 시 `"manual"` 또는 `"disabled"`로 변경할 수 있습니다.

영구 프로필·세션 격리, 사람 인계/반환 복구, 개발자 도구 민감정보 가림, 샌드박스 `run` 스크립트, 단일 루트 `current` 정션 업그레이드, `elevated` 세부 안전 장치는 [**상세 사용 및 운영 가이드 (`docs/usage.ko.md`)**](https://github.com/eerraa/win-browser/blob/main/docs/usage.ko.md)를 참고하세요.

---

## 제한 사항

- Windows x64 전용입니다.
- File System Access API(`showOpenFilePicker`, `showSaveFilePicker`, `showDirectoryPicker`)는 지원하지 않으며, 일반 DOM `<input type="file">` 업로드만 지원합니다(로컬 드라이브 경로만 허용, `\\서버\공유` UNC 경로 차단).
- `window.prompt()`는 Camoufox에서 네이티브로 지원하지만 Electron 44.9.1에서는 지원하지 않습니다(`alert`/`confirm`은 양쪽 모두 지원).
- 개발자 도구 도구는 페이지 일시정지를 유발하는 중단점·단계 실행, 요청 변조, 쿠키/저장소 추출 API를 의도적으로 제외합니다.

---

## 소스 빌드 및 기여

사전 요구 사항(Node.js ≥ 22.19, MinGW-w64 `g++`), 빌드·테스트 명령은 [**`CONTRIBUTING.md`**](https://github.com/eerraa/win-browser/blob/main/CONTRIBUTING.md)를, 전체 아키텍처와 설계 문서는 [**`AGENTS.md`**](https://github.com/eerraa/win-browser/blob/main/AGENTS.md) 및 `docs/agents/`를 참고하세요.

---

## 라이선스 및 제3자 고지

[**Apache License 2.0**](LICENSE) 하에 배포됩니다.

이 프로젝트는 Mixdog 1.3.4의 일부 브라우저 헬퍼를 독립 포크(Apache-2.0)하여 포함하며, Electron 44.9.1(MIT / Chromium 고지)을 내장 Node 런타임 및 WebHID/WebUSB 폴백으로 포함하고, 미수정 Camoufox 158(MPL-2.0)을 외부 프로세스로 실행합니다. 전체 출처와 재배포 고지는 [**`THIRD_PARTY_NOTICES.md`**](THIRD_PARTY_NOTICES.md)와 `licenses/`를 참고하세요.
