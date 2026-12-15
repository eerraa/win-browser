[English](usage.md) | **한국어**

# 상세 사용 및 운영 가이드

영구 프로필·세션 격리, 사람 제어권 인계와 반환 복구, 개발자 도구 민감정보 가림, 샌드박스 `run` 스크립트, 명시적 `elevated` 모드, 단일 루트 고정 경로 업그레이드에 대한 상세 안내입니다.

## 페이지 보기

`browse open`은 현재 화면의 텍스트와 요소 참조, 화면 밖 요소의 요약을 반환합니다. 스냅샷 한도 내에서 화면 밖 내용까지 보려면 `snapshot:"full"`을, 보기를 생략하려면 `snapshot:"none"`을 지정하세요. 이미 열린 탭에서는 `observe`의 `find`로 특정 요소를 찾거나 `mode:"full"`로 전체 스냅샷을 볼 수 있습니다.

---

## 영구 프로필과 격리 세션

`win-browser`는 Chrome·Edge·Firefox 등 다른 브라우저의 쿠키나 프로필을 절대 복사하지 않으며, 모든 상태를 `WB_DATA_DIR` 아래에 독립 보관합니다.

- **이름 있는 영구 프로필 (Camoufox)**:
  - 기본 제공 슬러그: `default`, `work`, `personal` (원하는 소문자 커스텀 슬러그 추가 생성 가능).
  - `WB_DATA_DIR\profiles\camoufox-<슬러그>\`에 저장되며 원자적 `.lock` 파일로 보호되어 두 연결이 같은 Firefox 프로필을 동시에 손상시키지 않습니다.
  - `default` 잠금이 사용 중일 때 프로필을 지정하지 않은 새 연결이 들어오면 자동으로 격리된 임시 프로필(`ephemeral-busy`)로 전환됩니다.
  - 탭이 0개인 비기본 영구 프로필이 유휴 상태가 되면 디스크 로그인과 `.lock`은 유지한 채 Firefox 프로세스만 자동 회수(`runtimeState: "dormant"`)하며, 다음 `open { sessionId }` 시 투명하게 다시 기동합니다.
  - 영구 프로필 세션에서 `close_session`을 호출하면 프로세스 종료·잠금 해제만 수행하고 디스크 로그인은 보존합니다(`storagePreserved: true`).
- **임시 격리 세션 (Camoufox · Electron)**:
  - `profile`을 생략한 `create_session { name? }`은 쿠키·`localStorage`·`IndexedDB`·서비스 워커·Cache Storage·HTTP 캐시가 완전히 비어 있고 분리된 임시 세션(`ctx<n>`)을 만듭니다.
  - `close_session`이나 연결 종료 시 임시 세션 저장소를 정리하고 진행 중인 다운로드를 취소합니다.
  - 연결당 제한: 임시 세션 최대 16개(종료 포함), 전체 열린 탭 최대 32개.

```javascript
browse({ action: "list_profiles" });
browse({ action: "create_session", profile: "work", name: "업무 계정" });
browse({ action: "create_session", name: "임시 세션" });
browse({ action: "open", sessionId: "ctx2", url: "https://example.com/" });
browse({ action: "close_session", sessionId: "ctx2" });
```

---

## 사람 인계(`handoff`), 중지(`Stop`) 및 반환 복구

- **백그라운드 창.** Windows에서는 Camoufox와 Electron의 새 창이 작업 창 뒤에서 열립니다. 에이전트가 페이지를 조작할 때도 키보드 포커스는 작업 창에 남습니다. 첫 창을 열거나 `show`를 호출하면 작업 표시줄을 강조합니다. 창을 앞으로 가져오려면 작업 표시줄에서 선택하세요. `show`는 최소화된 창을 이전 위치와 크기로 작업 창 뒤에 복원합니다. 일시정지된 자동화는 사용자만 재개할 수 있습니다.
- **통일된 제어 캡슐** (Camoufox `#nav-bar` 및 Electron 툴바 공통):
  - **직접 조작** / **에이전트에게 돌려주기** / **모두 반환** / **중지** / **권한 상승 · 권한 해제** / **연결 종료**(실수 방지용 취소 기본 선택 네이티브 확인 대화상자).
  - **×** 버튼으로 브라우저 창을 닫아도 MCP 연결은 유지됩니다. Camoufox 브라우저가 예기치 않게 종료되면 해당 탭은 닫히고, 안전하게 정리된 프로필은 다음 `open`에서 다시 시작할 수 있습니다. 관리 프로세스가 종료되면 `browse status`에서 `recover {connectionId}`를 쓸 수 있는지 확인합니다. **연결 종료**, `revoke`, MCP 표준 입출력 단절은 연결을 영구 종료합니다.
- **직접 조작 중 개인정보 보호 경계**: 사람이 조작하는 동안 에이전트의 읽기·캡처·입력은 차단되며, 그 사이에 발생한 페이지 이동·대화상자·팝업·다운로드·개발자 도구 기록은 제어권을 돌려준 뒤에도 에이전트에게 노출되지 않습니다. 직접 입력한 칸은 반환 뒤에도 민감한 칸으로 취급됩니다.
- **반환 확인.** 사람이 제어권을 돌려주면 `list_tabs`에서 같은 탭을 확인합니다. `mode:"automation"`이고 `paused:null`이면 `observe`로 새 요소 참조를 받습니다.
- **네이티브 요청.** 탭에서 대기 중인 파일 선택, 대화상자, 권한 요청은 `requests`로 조회합니다. 현재 엔진이 지원하는 종류는 `status.capabilities`에서 확인합니다.
- **네이티브 선택창 안전 정지**: 날짜·색상·`<select>`·`<datalist>` 팝업 선택창에서 자동화 도중 사람이 값을 고르면 안전을 위해 일시정지(`unexpected-page-input`)되며 **에이전트 재개**를 눌러야 재개됩니다.
- **반환 실패 복구**: 반환 대기(최대 25초) 중 실패하거나 누르고 있는 키·버튼이 감지되면(`CONTROLS_HELD`) 툴바에 **반환 실패**와 **반환 재시도**가 표시됩니다(`list_tabs`의 `returnFailure.stage`/`code`). 누른 키·버튼을 놓은 뒤 **반환 재시도**를 누르세요. 에이전트가 스스로 제어권을 되찾거나 중지를 해제할 수는 없습니다.
- **사람용 개발자 도구**: 직접 조작 중 창 메뉴(`Alt` → `Open DevTools (while you have control)`)로 열 수 있으며, 제어권 반환 시 자동으로 닫힙니다.

---

## 샌드박스 `run` 스크립트 실행기

`run`은 폼 입력·선택·제출처럼 정해진 여러 단계를 Playwright와 비슷한 짧은 스크립트(`page.getByRole(...).click()`)로 한 번에 실행합니다.

- 스크립트는 네트워크·Node.js·페이지에 직접 닿지 못하는 격리된 숨은 샌드박스(차단 프록시, WebRTC 차단, nonce 검증 브리지)에서 실행됩니다.
- 모든 단계는 개별 `browse` 호출과 동일한 검증·단일 디스패치 경계를 거칩니다.
- `not-executed` 단계는 예외를 잡아 처리할 수 있지만, `uncertain` 결과·사람 중지/인계·제한 시간(기본 60초, 최대 100초) 초과 시 즉시 봉인 종료되어 불확실한 입력을 재실행하지 않습니다.
- 실행 중 열린 대화상자나 파일 선택 요청은 실행 종료 뒤에도 남아 에이전트가 `handle_dialog`/`respond`로 이어서 답할 수 있습니다.

---

## 에이전트 개발자 도구 (`console`, `network`, `inspect`, `performance`)

브라우저 DevTools UI를 조작하지 않고 콘솔·네트워크(HTTP/리다이렉트/헤더/본문/타이밍/TLS/서비스 워커/WebSocket 프레임)·계산 스타일/CSS 규칙/이벤트 리스너·성능 지표를 짧은 JSON으로 돌려줍니다.

- **Camoufox**: Juggler 파이프와 로컬 읽기 전용 Firefox DevTools RDP를 결합해 동작합니다.
- **Electron**: 페이지의 CDP 세션을 사용합니다.
- **민감정보 가림과 프라이버시**: 쿠키·인증 헤더·`Bearer` 토큰·비밀번호 필드는 최선 노력 방식으로 `[redacted]` 처리합니다. 같은 세션의 창 하나라도 직접 조작 중일 때 발생한 기록은 제외되며 누적 `withheld` 및 `withheldReason`으로 보고됩니다(`dropped`, `omitted`와 구분).
- **버퍼 한도**: 페이지당 콘솔 500개, 네트워크 1,000개.
- **`console(expression)` / `evaluate(world:"page")`**: `console` 표현식은 부작용 방지 읽기(2초 제한), `evaluate(world:"page")`는 페이지 전역 실행입니다. 민감한 칸에 값이 있거나(`SENSITIVE_PRESENT`) 대화상자가 열려 있으면 거부됩니다.

---

## 권한 상승 전체 자동화 모드 (`elevated`, 명시적 옵트인)

기본 모드는 `standard`입니다. 테스트·서비스 로그인(비밀번호·OTP)까지 자동화하려는 경우에만 사람이 직접 옵트인할 수 있습니다.

1. **환경 변수(최우선)**: `WB_AUTOMATION_MODE=elevated` (`standard`로 고정하면 툴바 상승 불가)
2. **정책 파일**: 시작 전 `browser-policy.json`에 `"automationMode": "elevated"` 추가
3. **툴바 1클릭 영구 저장(권장)**: 환경 변수나 정책으로 고정되지 않은 경우 브라우저 툴바의 **권한 상승**을 클릭하면 `WB_DATA_DIR\user-preferences.json`에 저장되어 재시작·업그레이드 뒤에도 유지됩니다. **권한 해제**를 누르면 해당 연결 전체가 즉시 단방향으로 `standard`로 내려가고 저장 설정도 초기화됩니다.

`elevated` 모드에서도 유지되는 보호 장치:
- 창 제목 `[권한 상승]`, 주황색 툴바 버튼·보호막 테두리, `status.automationMode: "elevated"` 표시.
- 스냅샷·diff·`read`·`find`·DevTools·`run` 보고서의 민감값 마스킹 및 `SENSITIVE_PRESENT` 차단은 그대로 유지.
- `unexpected-page-input` 안전 정지, 수동 CAPTCHA 인계, MCP 인수를 통한 권한 상승 불가, 내부 `user-preferences.json`·프로필 파일 웹 업로드 차단 유지.

---

## 단일 루트 고정 경로와 업데이트

여러 MCP 호스트에서 버전 업그레이드마다 설정을 고치지 않으려면 단일 루트 고정 경로 구조를 사용하세요.

```text
C:\Apps\win-browser\
  current\                           ← NTFS 정션 → versions\v<버전>\win-browser (호스트에 current\bin\bridge.exe 등록)
  versions\v<버전>\win-browser\       ← 파일별 SHA-256 검증 불변 설치 (내장 Electron runtime\ 포함)
  engines\camoufox\158.0.1-beta.41\  ← 버전별 공유 Camoufox 런타임 (1회 배치)
```

### GitHub Releases ZIP 수동 업그레이드
1. 새 릴리즈 ZIP을 `C:\Apps\win-browser\versions\v<버전>\`에 압축 해제합니다.
2. `current` 정션만 새 버전으로 교체합니다(`rmdir`은 정션 링크만 지우고 대상 폴더는 지우지 않습니다):
   ```cmd
   rmdir "C:\Apps\win-browser\current"
   mklink /J "C:\Apps\win-browser\current" "C:\Apps\win-browser\versions\v<버전>\win-browser"
   ```
3. 최초 설치 시 1회 `"C:\Apps\win-browser\current\bin\bridge.exe" --setup-camoufox`를 실행합니다.
4. 이미 실행 중인 연결은 시작 시점의 버전을 유지하고, 다음 연결 또는 `/mcp` 재연결부터 새 버전을 사용합니다(`status.version`).

### 소스 저장소에서 로컬 설치 (`npm run install:local`)
```powershell
npm run install:local -- "C:\Apps"
```
릴리즈 폴더의 모든 파일을 SHA-256으로 검증하고, 버전 간 동일한 Electron `runtime\` 파일은 NTFS 하드링크로 중복 제거한 뒤 `current` 정션을 원자적으로 교체하고 유휴 구버전을 자동 정리합니다.

---

## Camoufox 탐색 우선순위

1. `WB_CAMOUFOX_PATH` (명시적 절대 경로 재정의; 모든 버전 허용 및 `pinMatch` 보고)
2. `<홈>\engines\camoufox\158.0.1-beta.41` (단일 루트 관리형 설치 — `version.json` 버전 + SHA-256 엄격 검증)
3. `<패키지루트>\camoufox` 또는 `<패키지루트>\runtime\camoufox` (패키지 내부 배치)
4. `%LOCALAPPDATA%\independent-windows-browser\engines\camoufox\158.0.1-beta.41` (단독 ZIP 사용자 공유 저장소 — 버전 + SHA-256 엄격 검증)
5. 레거시 `<설치루트>\win-browser-runtime\camoufox` (1개 릴리즈 마이그레이션 호환 폴백; 핀 일치 시만 사용)
6. 로컬 업스트림 캐시 `%LOCALAPPDATA%\camoufox\camoufox\Cache\browsers\official\*` (핀 일치 시만 사용)

---

## 등록 설정 및 권한

MCP 호스트의 서버 등록에 다음 환경 변수를 설정하고 새 연결을 시작하면 적용됩니다.

| 변수 | 설정 |
| --- | --- |
| `WB_DATA_DIR` | 필수. 이 등록의 프로필, 다운로드, 사용자 설정을 보관하는 절대 경로입니다. |
| `WB_ENGINE` | 기본값은 `camoufox`입니다. WebHID나 WebUSB를 쓰려면 `electron`으로 설정합니다. |
| `WB_WINDOW_MODE` | 기본값은 `background`입니다. 등록에 설정하면 저장된 창 모드보다 우선합니다. |
| `WB_PERSISTENT_PROFILE` | 기본값은 `1`입니다. `0`으로 설정하면 Camoufox 영구 프로필을 끕니다. |
| `WB_CAMOUFOX_PATH` | 선택 사항. 별도로 설치한 바이너리 또는 폴더의 절대 경로입니다. |
| `WB_AUTOMATION_MODE` | `standard` 또는 `elevated`로 자동화 모드를 고정합니다. |
| `WB_ANALYSIS` | `1`로 설정하면 `analyze` 도구를 켭니다. |
| `WB_INSPECTION` | `1`로 설정하면 마스킹된 트래픽 검사, 검색, 비교를 켭니다. |
| `WB_TRAFFIC_FIXTURE` | 조건에 맞는 루프백 테스트 URL을 등록하면 `traffic` 도구를 켭니다. |

데이터 폴더에 창 모드를 저장하려면 `user-preferences.json`에 `"version": 1`과 `"windowMode": "background"`를 설정하고 새로 연결합니다. 적용된 값과 출처는 `browse status`에서 확인할 수 있습니다.

서버는 연결을 시작할 때 패키지 폴더에서 `browser-policy.json`을 읽습니다. 기본 정책은 HID, USB, 알림, 위치 권한을 위임합니다. 사용자가 권한을 직접 결정하려면 해당 항목을 `manual`로, 권한을 거부하려면 `disabled`로 지정합니다.

파일 업로드에는 표준 HTML 파일 입력을 사용하세요. File System Access API의 파일 선택기는 별도 연동이 필요합니다. OS 동의와 물리 입력 상태 확인에 쓰는 네이티브 도구는 Windows에서 제공됩니다. Linux에서는 Windows 동의가 필요한 요청을 거부하고 물리 입력 상태 확인 결과는 미확인으로 표시합니다.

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
두 호출 모두 브라우저가 시작되기 전에 사용할 수 있습니다. 전달된 인자로 작업을
판별할 수 있으면 `INVALID_ARGUMENT` 응답에 빠진 필드를 표시합니다.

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

특정 요청을 이미 찾았다면 같은 탭의 `browse network` 행 ID로
`analyze {action:"snapshot",tabId:"t1",networkId:"n17",bodies:true}`를 호출합니다.
상세를 읽거나 레코드를 비교할 때는 응답의 `snapshotId`를 사용하고, `evidenceId`를 `id`에 넣습니다.
같은 탭에서 여러 요청을 저장할 때는 `networkIds`에 최대 여덟 개를 넣습니다.
응답의 `evidenceIds`는 입력 순서와 같습니다. 캡처할 때 `caseId`도 지정할 수 있습니다. 임시 세션의 증거에는
`publishable:false`가 표시됩니다. 소스 맵 조회, 스냅샷 전체 비교, 재현 시도에는
전체 스냅샷을 사용합니다.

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
   스냅샷 비교와 상관관계 분석은 요약을 반환합니다. 파생 레코드 ID로 `get`을 호출해
   섹션을 확인하고, `section:"requests.onlyAfter"`처럼 필요한 섹션만 읽을 수 있습니다.
   케이스 조회와 보고서 열기에도 `section`을 지정할 수 있습니다. 다음 페이지에는
   응답의 `next`를 `cursor`로 넣습니다. 비교 항목에 `idsSection`이 있으면 그 섹션에서 증거 ID를 읽습니다.
4. `report {op:"publish",caseId,findings}`가 봉인된 보고서를 씁니다. 결론은
   `observation`, `inference`(`confidence` 필요), `gap`이며 근거 ID를 인용합니다.
   서비스 전용 요청 ID로 증거를 연결하려면 `browser-policy.json`에 `"correlationHeaders":["X-Order-ID"]`처럼 헤더 이름을 추가합니다. 마스킹 규칙이 적용된 값은 식별자로 쓰지 않습니다.
   `case {op:"view",caseId,text:"ORDERS_SCOPE"}`로 스냅샷과 첨부한 로그 등 사례 전체에서 문자열을 찾으면 증거 ID 또는 로그 파일과 줄 번호가 나옵니다. 같은 검색어와 커서로 다음 페이지를 읽습니다.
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

비교는 기본으로 판정과 메타데이터를 반환합니다. 양쪽의 상세 결과를 함께 보려면 `view:"raw"`, `"hex"` 또는 `"decoded"`를 지정합니다. 검색할 때 바깥쪽 `filter`에 `"/orders method:POST status:5xx"`처럼 넣으면 헤더나 본문을 읽기 전에 후보를 좁힙니다. 이 필터만으로도 일치하는 ID를 찾을 수 있습니다.

HTTP 검사 결과의 `headerCoverage`는 헤더 출처를 표시합니다. 검증된 HTTP/1 헤더 블록이나 Firefox의 원래 헤더 목록에서 중복 행을 볼 수 있습니다. 리디렉션 헤더는 해당 응답의 레코드 ID로 확인합니다. 캐시 재검증 시 `headers.status`에 304가 표시될 수 있으며, `bodyScope`는 캐시된 본문을 식별합니다.

Electron 검사 결과의 `bodyEvidence:"cdp-response-stream"`은 바이트 비교에 검증된 응답 스트림을 사용했음을 뜻합니다. 이 바이트는 압축 해제 후, 문자셋 변환 전의 본문입니다. 일반 본문 읽기는 엔진이 해석한 텍스트에 기존 마스크를 적용합니다.

HTTP Protobuf나 gRPC의 필드 이름과 값을 검사하려면 소유한 스키마를 `protoc --include_imports --descriptor_set_out=schema.binpb …`로 컴파일합니다. `<WB_DATA_DIR>/inspection-schemas`에 파일을 넣고 이름을 소문자 SHA-256 값 뒤에 `.binpb`를 붙인 형태로 바꿉니다. 같은 디렉터리에 `{"version":1,"routes":[{"origin":"https://api.example.com","pathname":"/example.Service/Read","method":"POST","side":"response","codec":"grpc","descriptor":"<sha256>","message":"example.ReadReply"}]}` 형식의 `manifest.json`을 둡니다. Protobuf HTTP 본문에는 `codec:"protobuf"`를 사용하며, 요청 타입도 지정하려면 `side:"request"` 매핑을 추가합니다. 브라우저가 관측한 미디어 유형이 일치해야 적용됩니다. 새 연결은 기록을 시작하기 전에 매핑을 읽습니다.

MCP 등록에 `WB_MASK_FIELDS=x-customer,account`를 지정하면 해당 HTTP 헤더, JSON 필드, 스키마 필드 이름과 별칭이 가려집니다. 필드 규칙을 설정하면 비구조화 본문도 숨깁니다.
