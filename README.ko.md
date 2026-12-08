[English](README.md) | **한국어**

# win-browser

AI 에이전트가 MCP(Model Context Protocol)로 조작할 수 있는 로컬 브라우저입니다. 에이전트에게 페이지 탐색, 양식 입력, 웹 장애 조사를 맡기고, 직접 처리할 단계에서는 같은 브라우저 창의 제어권을 가져올 수 있습니다.

[릴리스 다운로드](https://github.com/eerraa/win-browser/releases/latest) · [상세 사용법](https://github.com/eerraa/win-browser/blob/main/docs/usage.ko.md) · [기여 안내](https://github.com/eerraa/win-browser/blob/main/CONTRIBUTING.md)

## 설계 철학

- **제어권은 사용자에게 있습니다.** 로그인, 2단계 인증, CAPTCHA가 나오면 같은 창에서 직접 처리합니다. 툴바에서 자동화를 멈추거나 에이전트에 제어권을 돌려줄 수 있습니다.
- **에이전트에는 페이지의 필요한 변화만 보여줍니다.** 페이지는 요소 참조가 붙은 짧은 텍스트로 제공됩니다. 조작 후에는 바뀐 부분과 새로 보이는 요소를 확인할 수 있고, 필요할 때 스크린샷을 요청할 수 있습니다.
- **브라우저 상태는 등록별로 분리합니다.** 등록마다 데이터 폴더를 따로 사용합니다. Camoufox에서는 로그인 상태를 보관하는 이름 있는 프로필과, 닫을 때 저장소를 정리하는 임시 세션을 쓸 수 있습니다.
- **표준 MCP 호스트에 연결합니다.** 로컬 런처는 MCP 표준 입출력으로 연결되며, 브라우저가 필요한 요청을 받을 때 실행합니다.

기본 엔진은 일반 웹사이트용 Camoufox(Firefox)입니다. 키보드 설정 도구처럼 WebHID나 WebUSB가 필요한 경우에는 동봉된 Electron 엔진을 별도로 등록할 수 있습니다.

## 설치

[GitHub Releases](https://github.com/eerraa/win-browser/releases/latest)에서 플랫폼에 맞는 압축 파일과 `.sha256` 파일을 받으세요. 패키지에는 실행 런타임이 포함되어 있습니다. 처음 설정할 때 런처가 지정된 버전의 Camoufox를 다운로드하고 검증합니다.

### Windows x64

다운로드 폴더에서 아래 PowerShell 명령을 실행하면 ZIP의 해시를 확인하고 사용자 프로필 아래에 설치합니다.

```powershell
$zip = 'win-browser-v0.12.0-windows-x64.zip'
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

데스크톱 시험은 Ubuntu WSL2의 X11 환경에서 실행했습니다. 물리 Linux 데스크톱 동작은 미검증입니다.

```sh
archive=win-browser-v0.12.0-linux-x64.tar.gz
sha256sum -c "$archive.sha256" &&
  mkdir -p "$HOME/.local/opt" &&
  tar -xzf "$archive" -C "$HOME/.local/opt" &&
  "$HOME/.local/opt/win-browser/bin/bridge" --setup-camoufox
```

## MCP 호스트에 연결

사용 중인 호스트에 로컬 stdio 서버를 추가합니다. 실행 파일은 Windows에서 `bin\bridge.exe`, Linux에서 `bin/bridge`의 절대 경로를 지정합니다. 인수에는 `--mcp`를 넣고, `WB_DATA_DIR`에는 이 등록만 사용할 절대 경로를 지정합니다.

Windows에서는 설치 단계의 `$bridge`를 사용해 아래 두 명령 중 호스트에 맞는 하나를 실행할 수 있습니다.

```powershell
codex mcp add win-browser --env "WB_DATA_DIR=$env:LOCALAPPDATA\win-browser-data\codex" -- $bridge --mcp

claude mcp add --scope user win-browser -e "WB_DATA_DIR=$env:LOCALAPPDATA\win-browser-data\claude" -- $bridge --mcp
```

다른 호스트 등록 방법이나 업데이트에 쓸 고정 설치 경로는 [등록 및 설치 가이드](https://github.com/eerraa/win-browser/blob/main/docs/agents/build-release.md#host-registration)를 참고하세요.

## 처음 사용하기

호스트를 재연결하거나 새 세션을 시작한 뒤 에이전트에게 **“https://example.com/ 을 열고 페이지 제목을 알려줘.”**라고 요청해 보세요. 에이전트가 호출하는 `browse`는 제목, 탭 식별자, 현재 화면의 짧은 텍스트를 반환합니다. 화면 밖 내용까지 보려면 `open`에 `snapshot:"full"`을 지정하세요.

Windows에서 새 브라우저 창은 작업 창 뒤에 열립니다. 브라우저를 앞으로 가져오려면 작업 표시줄에서 선택하세요.

로그인이 필요하면 브라우저 툴바에서 **직접 조작**을 눌러 처리한 뒤 **에이전트에게 돌려주기**를 선택하세요. 에이전트는 `list_tabs`로 제어권 반환을 확인할 수 있습니다. 브라우저 창을 닫고 새로 열어도 툴바를 사용할 수 있습니다. 자동화를 멈추려면 **중지**를 누릅니다. 기본 모드에서는 비밀번호와 일회용 인증 코드 같은 민감한 입력을 사용자가 직접 처리합니다.

### 선택 기능

| 원하는 작업 | 켜는 방법 |
| --- | --- |
| 웹 장애를 조사하고 근거를 검증할 수 있는 보고서 만들기 | `WB_ANALYSIS=1`로 `analyze`를 켜고 `analyze help`에서 가능한 작업을 확인합니다. Camoufox에서 네트워크 ID로 요청 하나를 캡처하거나 장애 조사용 전체 스냅샷을 저장할 수 있습니다. |
| 마스킹된 HTTP·WebSocket 트래픽의 필터링, 조회, 비교 | `WB_INSPECTION=1`로 네트워크 검사를 켭니다. 비교는 요약을 반환하며 상세 내용은 선택해서 봅니다. |
| 등록한 루프백 테스트 서버의 응답 시험하기 | Camoufox 등록에 `WB_TRAFFIC_FIXTURE`를 설정해 `traffic`을 켭니다. |
| WebHID·WebUSB 장치 다루기 | `WB_ENGINE=electron`과 별도의 `WB_DATA_DIR`로 `win-browser-hid`를 등록합니다. |

영구 프로필, 로컬 테스트 응답 중단점, 외부 HTTP 캡처, 암호화 보관, 보고서 공유는 [상세 사용법](https://github.com/eerraa/win-browser/blob/main/docs/usage.ko.md)에 있습니다.

## 플랫폼과 지원 범위

- 주 대상은 Windows x64입니다. Linux에서는 Windows용 본인 확인이나 물리 입력 상태 확인이 필요한 작업이 거부되거나 상태 미확인으로 표시될 수 있습니다.
- 일반 HTML 파일 업로드를 지원합니다. File System Access API의 네이티브 파일 선택기는 현재 지원 범위 밖입니다.
- 트래픽 검사는 상한을 둔 마스킹 처리된 브라우저 근거를 사용합니다. 외부 캡처 대상은 운영자가 설정한 애플리케이션으로 한정됩니다.

## 기여 및 라이선스

소스 빌드와 테스트 방법은 [CONTRIBUTING.md](https://github.com/eerraa/win-browser/blob/main/CONTRIBUTING.md)를, 아키텍처와 유지보수 문서는 [AGENTS.md](https://github.com/eerraa/win-browser/blob/main/AGENTS.md)를 참고하세요.

win-browser는 [Apache 2.0](LICENSE)으로 배포합니다. 브라우저 인식·입력 코드의 출발점이 된 [Mixdog](https://github.com/tribgames/mixdog)의 tribgames에 감사드립니다. Camoufox, Electron, Mixdog 및 동봉된 의존성의 출처와 라이선스는 [제3자 고지](THIRD_PARTY_NOTICES.md)를 참고하세요.
