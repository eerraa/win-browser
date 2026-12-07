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
- **같은 창에서 이뤄지는 사람-에이전트 제어권 인계**: 새 브라우저 창은 현재 작업 창 뒤에 열리고 키보드 입력은 작업 창에 유지됩니다. 작업 표시줄에서 브라우저를 선택하면 앞으로 가져올 수 있습니다. 로그인·2FA·CAPTCHA가 필요하면 **직접 조작(Take control)** 을 누르거나 에이전트가 `handoff`를 호출해 **같은 실제 창**에서 바로 처리합니다. 에이전트는 제어권을 스스로 되찾거나 **중지(Stop)** 를 해제할 수 없습니다.
  - **Camoufox (기본)**에서는 제어 캡슐이 웹페이지 DOM을 건드리지 않고 Firefox 자체 주소창(`#nav-bar`)에 0 px 높이 변화로 내장되며, 예기치 않은 신뢰 입력이 들어오면 안전하게 일시정지합니다. Firefox에서 설치를 확인하지 못하면 win-browser가 자동으로 다시 시도합니다.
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

[GitHub Releases](https://github.com/eerraa/win-browser/releases/latest)에서 `win-browser-v0.11.0-windows-x64.zip`과 `.sha256` 파일을 내려받아 검증한 뒤 원하는 경로(예: `C:\Tools\win-browser`)에 압축을 풉니다.

```powershell
(Get-FileHash .\win-browser-v0.11.0-windows-x64.zip -Algorithm SHA256).Hash.ToLower()
Get-Content .\win-browser-v0.11.0-windows-x64.zip.sha256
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


## 로컬 테스트 응답 디버깅

서버가 응답한 뒤 페이지에서 읽기 전에 멈추려면 등록한 서버의 텍스트 또는 JSON 응답에 `X-WB-Fixture-Break: response` 헤더를 추가합니다. `traffic`에 `{"action":"arm","tabId":"t1","effect":"break","phase":"response"}`를 보냅니다. 중단 신호를 받으면 `browse network`에서 서버 상태 코드를 확인하고 `continue`로 원본을 전달합니다. Stop, 제어권 인계, 기한 만료 때도 서버에 다시 요청하지 않고 원본을 전달합니다.

응답 편집을 허용하려면 서버가 `X-WB-Fixture-Edit: data-v1`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`를 함께 보내야 합니다. 중단점에서 `{"action":"resolve","tabId":"t1","ruleId":"rule1","effect":"edit","status":503,"label":"maintenance","body":"잠시 후 다시 시도하세요"}`를 보내면 페이지가 변경된 상태, `X-WB-Fixture-Label` 헤더와 본문을 받습니다. 본문은 최대 8192바이트의 UTF-8 텍스트 또는 JSON입니다. 길이도 바꾸려면 원본을 압축하지 않은 청크 응답으로 보내세요. Content-Length가 있으면 바이트 길이가 같아야 합니다. 쿠키를 시험하려면 서버가 `Set-Cookie: wb_fixture_sample=baseline; Path=/sample; SameSite=Strict; HttpOnly`를 보내고 `/sample`에는 등록 경로를 씁니다. `sampleCookie`를 `alternate`로 지정하면 이 샘플 쿠키의 값이 바뀝니다. 스냅샷에는 서버의 원래 상태 코드와 `modifiedBy`의 편집 필드 목록이 남습니다.

Firefox에서 보류 요청의 취소를 확인하지 못하면 네트워크 기록에 `uncertain`이 표시됩니다. 도구 모음에서 Resume을 누르면 취소 여부를 다시 확인한 뒤 자동화로 돌아갑니다.

Camoufox 등록에 `WB_TRAFFIC_FIXTURE`를 지정합니다. 값은 `http://127.0.0.1:8080/sample`처럼 포트와 데이터 경로를 포함한 주소입니다. 임시 세션에서 같은 출처의 페이지를 열고 `traffic`에 `{"action":"arm","tabId":"t1","body":"점검 중"}`을 보내면 해당 탭의 다음 GET fetch 또는 XHR 한 건에 대체 응답을 전달합니다. `browse network`에서 `modifiedBy`를 확인할 수 있습니다. 규칙은 30초 뒤 또는 Stop·제어권 인계 시 해제됩니다. 지연은 `effect:"delay"`와 `delayMs`(1~3000), 연결 취소는 `effect:"close"`, 요청 중단점은 `effect:"break"`로 지정합니다. 중단점 신호가 오면 `action:"resolve"`에 탭 ID, 규칙 ID와 `effect:"continue"`, `"close"`, `"fulfill"` 중 하나를 보냅니다.

다운로드 한 건을 제한하려면 `effect:"throttle"`과 `bytesPerSecond`(16384~16777216)를 지정합니다. 같은 탭의 다른 요청은 원래 속도를 유지합니다.

공개 테스트 응답에 서버가 `X-WB-Fixture-Data: replayable`을 보낸 경우 `traffic`에 `{"action":"send","tabId":"t1","from":"n2","accept":"application/json"}`을 보내면 인증 정보 없이 GET 한 건을 전송합니다. `language`를 `en` 또는 `ko`로 지정하면 해당 값을 Accept-Language 헤더로 보냅니다. 응답 본문 없이 상태를 확인하려면 `"method":"HEAD"`를 추가합니다. 이때 원래 응답의 `Allow` 헤더에 `HEAD`가 있어야 합니다. GET과 HEAD 중 하나를 보내면 해당 기록의 사용 기회가 소진됩니다. 새 기록의 `replayOf`가 출처를 가리킵니다.

## DevTools 분석 켜기

MCP 등록 환경에 `WB_ANALYSIS=1`을 추가하고 새 연결을 시작합니다. 기본 등록에는
`browse`가 표시됩니다. 분석을 켜면 `analyze {action:"help"}`에서 작업 목록을,
`analyze {action:"status"}`에서 엔진별 지원 범위를 확인할 수 있습니다.
두 호출 모두 브라우저가 시작되기 전에 사용할 수 있습니다.

`browse`로 페이지를 연 뒤 실제 탭 ID로
`analyze {action:"report",op:"export",tabId:"t1"}`을 호출합니다. 반환된 경로는
`WB_DATA_DIR` 기준이며, 해당 폴더에는 HAR 1.2와 매니페스트가 들어 있습니다.
Camoufox는 WebSocket 프레임 메타데이터도 기록합니다. Electron의
`webSocketFrames` 값은 `unsupported`입니다.

기본 보고서에는 본문이 빠집니다. `bodies:true`를 지정하면 조건을 충족하는
완전한 JSON 본문을 각각 최대 16 KiB까지 마스킹해 포함합니다. 연결당 최대 20개,
번들당 최대 4 MiB입니다. 게시 중 Stop, 제어권 넘기기 또는 탭 닫기가 발생하면
작업이 취소됩니다. 명시적으로 만든 임시 세션은 디스크에 보고서를 게시할 수
없습니다. 게시가 끝난 번들은 연결 종료 후에도 디스크에 남으며, 브라우저
업로드에는 사용할 수 없습니다.

### Camoufox에서 관측 근거 조사하기

1. `browse`에서 동작을 수행하고 비교할 시점마다
   `analyze {action:"snapshot",tabId:"t1",bodies:true,sources:true}`를 호출합니다.
   두 옵션은 필요할 때만 지정합니다. 스냅샷에는 종료된 HTTP 요청과 콘솔 기록을
   각각 최대 200건 담습니다.
2. `list`에 `snapshotId`와 `kind:"network"`, `kind:"console"` 또는 `kind:"websocket"`을 넣어
   근거 ID를 찾습니다. `get`으로 기록을 다시 읽거나 마스킹된 JSON 본문과 구조를
   확인합니다. 같은 탭과 세션에서 가져온 `{snapshotId,id}` 두 개를 `compare`에
   전달하면 상태 코드, 리디렉션 경로, 측정값과 JSON 구조를 비교할 수 있습니다.
   WebSocket 상세에는 연결 시각과 프레임 수가 표시됩니다. 스냅샷에서 `bodies:true`를 지정하면 최근 프레임의 작은 JSON 본문도 마스킹해 보관합니다.
   `list`에 `filter:{"text":"example"}`을 추가하면 보관된 네트워크 필드와 마스킹된 JSON, 또는 콘솔 메시지와 스택 위치에서 문자열을 찾습니다.
   콘솔 상세에는 같은 프레임과 문서에서 예외보다 최대 2초 앞서 수신한 요청이
   후보로 표시됩니다. 후보는 연관성을 보여 주며 예외의 원인은 확인되지 않을 수
   있습니다. 리디렉션 뒤 최종 응답 본문을 비교하려면 마지막 응답의 근거 ID를
   사용합니다. 측정값이 없는 구간은 시간 비교에서 빠집니다.
3. 콘솔 상세의 `stackFrame`과 `snapshotId`로 `source`를 호출합니다. 캡처 전에
   비인덱스 Source Map v3 파일을 `WB_DATA_DIR/analysis-sources/<sha256>.map`에
   두어야 합니다. 파일명에는 전송 압축을 푼 생성 스크립트 바이트의 SHA-256을
   사용합니다. 스택은 페이지가 보고한 위치이며, HTTP 상관관계는 관측된 응답
   바이트를 가리킵니다. 매핑이 성공하면 원본 위치를 반환하고, `contextLines`를
   지정하면 맵에 내장된 원본의 해당 범위를 마스킹해 보여줍니다. 맵을 사용할
   수 없으면 그 한계와 함께 생성 스크립트의 위치를 인용합니다.
4. 인용한 기록을 게시하려면
   `analyze {action:"report",op:"export",snapshotId,evidenceIds}`를 호출합니다.
   보고서에는 HAR와 근거 색인이 들어갑니다. `bodies:true`를 지정하면 스냅샷에
   이미 담긴 적격 JSON 본문도 포함됩니다.

연결당 스냅샷은 최대 4개입니다. 같은 탭에서 페이지를 이동해도 유지됩니다.
Stop 또는 제어권 넘기기는 진행 중인 조사를 취소하며, 사용자가 제어권을 돌려주거나
재개하면 완료된 스냅샷을 다시 읽을 수 있습니다. 탭이나 연결을 닫으면 해당
스냅샷이 삭제됩니다. 명시적 임시 세션에서는 메모리 내 조사가 가능합니다.
Electron은 탭 기반 HTTP 보고서를 지원하며 조사 기능에는 `unsupported`를 반환합니다.

### 케이스로 장애 조사하기

1. `analyze {action:"case",op:"open",title:"…"}`가 `caseId`를 돌려줍니다. `snapshot`에
   `caseId`를 넣으면 케이스가 그 스냅샷을 네 개 한도와 무관하게, 탭을 닫은 뒤에도
   보존합니다(임시 세션은 제외).
2. 브라우저가 볼 수 없는 근거는 `attach`로 넣습니다. `report`는 사용자가 알려 준
   요청 ID·오류 코드·시각, `view`는 마지막으로 관찰한 화면 텍스트, `operatorLog`는
   `WB_DATA_DIR/analysis-inbox/<slug>.jsonl`(마스킹한 서버 로그, 한 줄에 JSON 하나:
   `time`, `requestId`, `method`, `path`, `status`, `errorCode` 등), `scenario`는
   `WB_DATA_DIR/analysis-scenarios/<slug>.json`입니다.
3. `correlate`는 층마다 확인한 것과 빠진 것을 알려 줍니다. 예를 들어 사람이 제어하던
   동안의 로그인 요청은 브라우저에 기록되지 않았다고 표시합니다. `caseId`를 넣은
   `compare`는 탭과 세션이 달라도 비교하고, `scope:"snapshots"`는 스냅샷 전체를
   비교합니다. `reproduce`는 `run`을 붙인 기준·오류·수정 시도를 시나리오로 판정합니다.
4. `report {op:"publish",caseId,findings}`가 봉인된 보고서를 씁니다. 결론은
   `observation`, `inference`(`confidence` 필요), `gap`이며 근거 ID를 인용합니다.
   서비스 전용 요청 ID로 증거를 연결하려면 `browser-policy.json`에 `"correlationHeaders":["X-Order-ID"]`처럼 헤더 이름을 추가합니다. 마스킹 규칙이 적용된 값은 식별자로 쓰지 않습니다.
   `case {op:"view",caseId,text:"ORDERS_SCOPE"}`로 스냅샷과 첨부한 로그 등 사례 전체에서 문자열을 찾으면 증거 ID 또는 로그 파일과 줄 번호가 나옵니다.
   Camoufox의 네트워크 증거에서 HttpOnly, SameSite 등 서버가 보낸 쿠키 속성을 확인할 수 있습니다. 쿠키 이름·값·경로는 가립니다.
   HAR 1.2 파일을 `analysis-inbox/<slug>.har`에 두고 `attach {caseId,har:"<slug>"}`를 호출하면 HTTP 메타데이터를 가져옵니다. 각 레코드에서 원본 파일 해시와 항목 번호를 확인할 수 있습니다.
   `case {op:"mark",caseId,id,text}`로 HTTP 레코드에 표시를 남기고 선택적으로 메모를 붙일 수 있습니다. `unmark`로 표시를 지웁니다. 보고서를 발행하면 표시한 레코드와 에이전트가 작성한 메모가 함께 들어갑니다.
   `report.md`의 요청 타임라인에서 스냅샷별로 인용된 요청의 상대 시작 시각과 소요 시간(ms)을 확인할 수 있습니다. 스냅샷마다 응답 상태 코드 계열별 건수와 소요 시간의 최솟값·평균·최댓값을 표시합니다. 시간이 누락된 요청은 따로 세고 타임라인에 물음표로 표시합니다.
   다른 연결에서 보려면 보고서 폴더를 `WB_DATA_DIR/analysis-library/`에 복사하세요.
   그러면 `report {op:"verify"}`가 두 엔진 모두에서 브라우저를 띄우지 않고 검증합니다.
   `SHA256SUMS`는 일반 도구로도 확인할 수 있습니다.

---

로컬 HTTP 서버로 들어오는 외부 클라이언트 요청을 보려면 터미널에서 `bin\bridge.exe --reverse-http 8765 8080`을 실행합니다. 서버는 8080번 포트에서 실행하고 클라이언트는 `http://127.0.0.1:8765`에 연결합니다. 프록시는 본문 바이트를 그대로 전달합니다. 터미널에서 명시적 HTTP 프록시로 사용하려면 `--local-http-proxy 8765 8080`으로 시작하고 `curl --noproxy "" --proxy http://127.0.0.1:8765 http://127.0.0.1:8080/sample`을 실행합니다. 터미널에는 메서드·서버 응답 상태·관측한 본문 바이트 수·경과 시간이 JSON 한 줄씩 출력됩니다. 사건 분석에 사용할 때는 실행 명령 끝에 `capture.har`처럼 새 파일명을 추가합니다. 표준 입력을 닫으면 HAR가 저장되고 수집이 끝납니다. 최대 100건의 결과를 보관하며 URL의 쿼리 문자열은 제거하고 한도를 넘은 건수는 별도로 표시합니다. Linux 실행 파일은 `bin/bridge`입니다.

로컬 HTTPS 앱에는 `bin\bridge.exe --reverse-https 8765 8443 <listener-cert.pem> <listener-key.pem> <upstream-ca.pem> [capture.har]`를 사용합니다. PEM 파일은 절대 경로로 지정합니다. 클라이언트가 리스너 인증서를 신뢰하도록 설정하고 `https://127.0.0.1:8765`에 연결합니다. `127.0.0.1:8443`의 앱은 해당 IP에 유효하고 지정한 CA가 신뢰하는 인증서를 제시해야 합니다. 결과 기록, HAR 저장, 표준 입력을 닫아 종료하는 방법은 같습니다.

다른 주소에 있는 운영자 관리 앱을 캡처하려면 `bin\bridge.exe --reverse-app <설정.json의-절대경로> [capture.har]`를 실행합니다. 설정 예시는 `{"version":1,"listener":{"address":"127.0.0.1","origin":"http://127.0.0.1:8765"},"upstream":{"address":"192.0.2.20","origin":"https://app.example.com"}}`입니다. 실제 앱의 IP와 서비스 주소로 바꿉니다. 프록시는 지정한 IP로 연결하고 HTTPS 인증서는 서비스 주소의 호스트 이름으로 검증합니다. 사설 CA에는 `upstream.ca`에 PEM 파일의 절대 경로를 지정합니다. 루프백 밖에서 클라이언트를 받으려면 `listener.address`에 사용할 인터페이스의 IP를 지정하고 HTTPS 주소와 `listener.cert`, `listener.key`의 절대 경로를 설정합니다. 앱이 브라우저 출처를 검사한다면 리스너 주소를 허용하도록 앱을 설정합니다.

새 `.zip` 파일을 출력으로 지정하면 종료할 때 수집한 메타데이터 HAR를 암호화합니다. 실행을 제어하는 프로세스가 파이프로 암호 한 줄을 보낸 뒤 클라이언트가 요청하는 동안 파이프를 열어 두고, 저장할 때 닫습니다. 다시 열려면 같은 암호를 `bin\bridge.exe --archive open capture.zip restored.har`의 표준 입력으로 보냅니다.

선택한 요청·응답의 본문을 보관하려면 버전 1 `--reverse-app` 설정에 `"archiveEntities":[{"method":"POST","path":"/trace"}]`를 추가하고 HTTPS 업스트림과 새 `.zip` 출력 파일을 지정합니다. 요청 메서드와 쿼리 앞까지의 경로가 설정과 정확히 일치해야 합니다. 앱은 보관을 허용하는 각 요청의 최종 응답에 `X-WB-Capture-Entities: v1` 헤더를 보냅니다. 전송이 완료된 본문을 방향별 64 KiB, 아카이브 전체 2 MiB까지 보관합니다. 복원한 HAR의 `_captureEntities`에는 압축 등 콘텐츠 인코딩을 유지한 본문 바이트가 base64로 들어 있습니다. 사건에 가져올 때는 HTTP 메타데이터를 읽습니다.

검증된 사건 보고서를 로컬에서 공유하려면 보고서 폴더를 `WB_DATA_DIR/analysis-library`에 복사하고 절대 경로 `WB_DATA_DIR`를 설정해 `bin\bridge.exe --serve-reports 8766`을 실행합니다. `analysis-library/access.json`의 형식은 `{"users":[{"name":"reviewer","tokenSha256":"<해시>","reports":{"<보고서 ID>":"evidence"}}]}`입니다. 무작위 32바이트를 소문자 16진수 64자로 인코딩하고, 이 문자열의 SHA-256을 파일에 적습니다. 클라이언트는 원래 문자열을 Bearer 토큰으로 보냅니다. `GET /reports`에서 권한을, `GET /reports/<id>`에서 조사 결과를 확인합니다. `evidence` 권한은 `GET /reports/<id>/evidence`로 증거를 열 수 있습니다. 조사 결과만 공유할 때는 `summary`를 지정합니다. 권한 파일의 변경은 다음 조회부터 반영됩니다.

운영자가 관리하는 서버에서 공유하려면 `bin/bridge --serve-reports-https <바인드-IP> https://reports.example.com:8766 <인증서.pem> <키.pem> --standalone`을 실행합니다. Windows 실행 파일은 `bin\bridge.exe`입니다. 호스트에 할당된 IP, 클라이언트가 연결할 HTTPS 주소, 인증서 체인과 키의 절대 경로를 지정합니다. 클라이언트는 설정한 호스트 이름에 대해 인증서를 검증하고 같은 Bearer 토큰을 사용합니다. 보고서 라이브러리와 PEM 파일을 읽을 수 있는 계정으로 실행합니다. 표준 입력을 닫는 서비스 관리자에서는 `--standalone`을 사용합니다.

기존 HAR 또는 SAZ 파일(최대 32 MiB)에 암호를 설정할 수 있습니다. PowerShell 7에서 `Read-Host -MaskInput | & .\bin\bridge.exe --archive seal trace.har trace.zip`을 실행하고 암호를 입력합니다. 같은 암호로 `Read-Host -MaskInput | & .\bin\bridge.exe --archive open trace.zip restored.har`를 실행하면 원래 바이트가 복원됩니다. 출력 파일은 새 이름이어야 하며 대상 파일 시스템이 하드 링크를 지원해야 합니다. Fiddler 파일은 `.saz` 확장자를 사용합니다.

`analyze` 보고서 내보내기에 `"format":"saz"`를 추가하면 `session.saz`가 생성됩니다. 이 파일의 HTTP/1.1 메시지는 표시용 HAR를 변환한 것입니다. 각 세션의 설명에 이 출처가 표시되며, `win-browser.json`에는 누락된 본문과 엔진이 보고한 프로토콜이 기록됩니다.

Fiddler 세션은 암호화되지 않은 SAZ를 `analysis-inbox/<slug>.saz`에 놓고 `analyze`에서 `{"action":"attach","caseId":"…","saz":"<slug>"}`로 가져옵니다. 반환된 ID로 메서드·대상 경로·응답 상태·원본 파일 해시·SAZ 세션 번호를 확인할 수 있습니다.

MCP 등록에 `WB_HANDOFF_HTTP=1`을 설정하면 사람이 제어하는 동안 탭별로 HTTP 결과를 최대 32건 기록합니다. 툴바에 기록 설정이 표시됩니다. 제어를 반환한 뒤 `browse`에서 `{"action":"network","tabId":"t1"}`을 호출하면 `handoffHttp`에서 관측된 메서드와 응답 상태 또는 실패 여부를 볼 수 있습니다. Stop을 누르면 수집이 중단됩니다. 이 구간의 URL·자격 정보·본문은 비공개입니다.

같은 인계 구간에서 엔진이 리디렉션을 연결하면 `handoffHttp.redirectChains`에 메서드와 상태를 기록한 행 번호가 0부터 시작하는 인덱스로 표시됩니다.

MCP 등록에 `WB_INSPECTION=1`을 설정하면 마스킹한 트래픽을 검사할 수 있습니다. `network` 목록에서 ID를 찾은 뒤 `{"action":"network","tabId":"t1","id":"n1","inspection":{"op":"read","view":"hex"}}`를 호출합니다. 요청 본문에는 `side:"request"`, 같은 탭의 두 레코드 비교에는 `op:"compare",otherId:"n2"`를 씁니다. 목록 검색은 바깥쪽 id를 생략하고 `{"op":"search","header":"content-type","body":"example"}`를 지정합니다. 다음 페이지에는 반환된 `nextBefore` 값을 `before`로 전달합니다. hex 결과는 엔진이 제공한 본문 바이트와 표시용 UTF-8을 구분합니다. 비교는 같은 탭에서 엔진이 제공한 원래 헤더 값과 본문을 대상으로 합니다. 토큰만 바뀌어도 `verdict:"different"`가 나오며, 화면에 표시한 값은 `visibleVerdict:"visible-equal"`일 수 있습니다. `source.headers.changedNames`는 값이 달라진 헤더를, `source.body`는 본문 판정과 근거를 알려 줍니다. `view:"source"`는 가공 없이 표시 가능한 원문을, `view:"source-hex"`는 엔진이 실제로 제공한 해당 바이트를 반환합니다. CDP가 문자열만 제공하면 원본 hex는 `bytes-unavailable`입니다. 보호 대상 값과 불투명 바이너리는 비공개 지문으로 대조할 수 있습니다.

Camoufox와 Electron의 WebSocket 행은 `side`에 따라 가장 최근에 보내거나 받은 데이터 메시지를 표시합니다. 두 소켓의 비교 판정은 선택한 메시지에 적용되며, 업그레이드 헤더의 비교 결과는 `source.headers`에 담깁니다. 최대 16 KiB의 바이너리 메시지는 비공개 지문으로 바이트를 대조합니다. 사용자 지정 마스크가 없는 등록에서는 `codec:"messagepack"` 또는 `codec:"protobuf"`로 제한된 메시지 구조를 볼 수 있습니다.

HTTP 검사 결과의 `headerCoverage`는 헤더 출처를 표시합니다. 검증된 HTTP/1 헤더 블록이나 Firefox의 원래 헤더 목록에서 중복 행을 볼 수 있습니다. 리디렉션 헤더는 해당 응답의 레코드 ID로 확인합니다. 캐시 재검증 시 `headers.status`에 304가 표시될 수 있으며, `bodyScope`는 캐시된 본문을 식별합니다.

Electron 검사 결과의 `bodyEvidence:"cdp-response-stream"`은 바이트 비교에 검증된 응답 스트림을 사용했음을 뜻합니다. 이 바이트는 압축 해제 후, 문자셋 변환 전의 본문입니다. 일반 본문 읽기는 엔진이 해석한 텍스트에 기존 마스크를 적용합니다.

HTTP Protobuf나 gRPC의 필드 이름과 값을 검사하려면 소유한 스키마를 `protoc --include_imports --descriptor_set_out=schema.binpb …`로 컴파일합니다. `<WB_DATA_DIR>/inspection-schemas`에 파일을 넣고 이름을 소문자 SHA-256 값 뒤에 `.binpb`를 붙인 형태로 바꿉니다. 같은 디렉터리에 `{"version":1,"routes":[{"origin":"https://api.example.com","pathname":"/example.Service/Read","method":"POST","side":"response","codec":"grpc","descriptor":"<sha256>","message":"example.ReadReply"}]}` 형식의 `manifest.json`을 둡니다. Protobuf HTTP 본문에는 `codec:"protobuf"`를 사용하며, 요청 타입도 지정하려면 `side:"request"` 매핑을 추가합니다. 브라우저가 관측한 미디어 유형이 일치해야 적용됩니다. 새 연결은 기록을 시작하기 전에 매핑을 읽습니다.

MCP 등록에 `WB_MASK_FIELDS=x-customer,account`를 지정하면 해당 HTTP 헤더, JSON 필드, 스키마 필드 이름과 별칭이 가려집니다. 필드 규칙을 설정하면 비구조화 본문도 숨깁니다.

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

Linux x86_64 후보의 데스크톱 검증 환경은 X11입니다. Linux용 Electron에서 OS 본인 확인이 필요한 권한은 거부됩니다. 물리 입력이 멈췄는지 확인할 수 없어 해당 확인이 필요한 제어권 반환은 보류됩니다.

## 제한 사항

- 현재는 Windows x64 전용입니다. macOS와 Linux는 계획되어 있으며 해당 환경에서 검증한 뒤 제공합니다.
- File System Access API(`showOpenFilePicker`, `showSaveFilePicker`, `showDirectoryPicker`)는 지원하지 않으며, 일반 DOM `<input type="file">` 업로드만 지원합니다(로컬 드라이브 경로만 허용, `\\서버\공유` UNC 경로 차단).
- `window.prompt()`는 Camoufox에서 네이티브로 지원하지만 Electron 44.9.1에서는 지원하지 않습니다(`alert`/`confirm`은 양쪽 모두 지원).
- 에이전트 개발자 도구는 트래픽을 수동으로 기록합니다. 선택 도구 `traffic`은 등록한 로컬 데이터 fixture의 요청과 응답에 중단점을 설정합니다. 자바스크립트 단계 실행과 쿠키·저장소 원본 값 검사는 후속 계획에 있습니다.

---

## 소스 빌드 및 기여

사전 요구 사항(Node.js ≥ 22.19, MinGW-w64 `g++`), 빌드·테스트 명령은 [**`CONTRIBUTING.md`**](https://github.com/eerraa/win-browser/blob/main/CONTRIBUTING.md)를, 전체 아키텍처와 설계 문서는 [**`AGENTS.md`**](https://github.com/eerraa/win-browser/blob/main/AGENTS.md) 및 `docs/agents/`를 참고하세요.

---

## 감사의 말

tribgames의 [Mixdog](https://github.com/tribgames/mixdog)에 감사드립니다. 액셔너빌리티 판정, CDP 실행 펜스, 의미 기반 매칭, 스냅샷 스크립트, 안정 요소 사각형을 다루는 Mixdog의 브라우저 헬퍼가 이 프로젝트 인식·입력 코드의 출발점이 되었습니다.

## 라이선스 및 제3자 고지

[**Apache License 2.0**](LICENSE) 하에 배포됩니다.

이 프로젝트는 Mixdog 1.3.4의 일부 브라우저 헬퍼를 독립 포크(Apache-2.0)하여 포함하며, Electron 44.9.1(MIT / Chromium 고지)을 내장 Node 런타임 및 WebHID/WebUSB 폴백으로 포함하고, 미수정 Camoufox 158(MPL-2.0)을 외부 프로세스로 실행합니다. 전체 출처와 재배포 고지는 [**`THIRD_PARTY_NOTICES.md`**](THIRD_PARTY_NOTICES.md)와 `licenses/`를 참고하세요.
