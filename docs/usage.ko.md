[English](usage.md) | **한국어**

# 상세 사용 및 운영 가이드

영구 프로필·세션 격리, 사람 제어권 인계와 반환 복구, 개발자 도구 민감정보 가림, 샌드박스 `run` 스크립트, 명시적 `elevated` 모드, 단일 루트 고정 경로 업그레이드에 대한 상세 안내입니다.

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

- **백그라운드 창 정책**: Camoufox와 Electron 모두 포커스를 뺏지 않는 백그라운드 일반 창으로 열리며, 첫 창 열기와 `show` 호출 시 작업 표시줄 아이콘을 강조합니다.
- **통일된 제어 캡슐** (Camoufox `#nav-bar` 및 Electron 툴바 공통):
  - **직접 조작** / **에이전트에게 돌려주기** / **모두 반환** / **중지** / **권한 상승 · 권한 해제** / **연결 종료**(실수 방지용 취소 기본 선택 네이티브 확인 대화상자).
  - 창 오른쪽 위의 **×** 버튼으로 개별 창(또는 마지막 창)을 닫아도 MCP 연결은 유지되며 다음 `open` 시 새 창이 열립니다. 전체 연결 종료는 **연결 종료** 확정 또는 `revoke` 호출 시에만 이뤄집니다.
- **직접 조작 중 개인정보 보호 경계**: 사람이 조작하는 동안 에이전트의 읽기·캡처·입력은 차단되며, 그 사이에 발생한 페이지 이동·대화상자·팝업·다운로드·개발자 도구 기록은 제어권을 돌려준 뒤에도 에이전트에게 노출되지 않습니다. 직접 입력한 칸은 반환 뒤에도 민감한 칸으로 취급됩니다.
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
