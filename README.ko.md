[English](README.md) | **한국어**

# win-browser

에이전트의 토큰 사용량을 줄이는 로컬 MCP(Model Context Protocol) 브라우저입니다. `browse`로 페이지를 열면 현재 화면을 재사용 가능한 요소 참조와 함께 텍스트로 받습니다. 조작 후에는 바뀐 부분이 기본으로 표시됩니다. 웹 장애를 조사하는 `analyze`도 요약을 먼저 보여 주고 필요한 근거를 찾아볼 수 있게 합니다.

일반 웹 탐색과 장애 조사에는 기본 엔진인 Camoufox(Firefox)를 사용합니다. WebHID·WebUSB 장치 작업에는 동봉된 Electron을 별도로 등록할 수 있습니다.

[상세 사용법](https://github.com/eerraa/win-browser/blob/main/docs/usage.ko.md)

## 설치

플랫폼에 맞는 압축 파일과 함께 제공되는 `.sha256` 파일을 받으세요. 설치 명령은 지정된 Camoufox 버전을 다운로드하고 검증합니다. [릴리스 다운로드](https://github.com/eerraa/win-browser/releases/latest)

### Windows x64

다운로드 폴더에서 아래 PowerShell 명령을 실행하세요.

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

Linux 데스크톱 검증 범위는 Ubuntu WSL2의 X11 환경입니다.

```sh
archive=win-browser-v0.14.2-linux-x64.tar.gz
sha256sum -c "$archive.sha256" &&
  mkdir -p "$HOME/.local/opt" &&
  tar -xzf "$archive" -C "$HOME/.local/opt" &&
  "$HOME/.local/opt/win-browser/bin/bridge" --setup-camoufox
```

## MCP 호스트에 연결

설치한 런처를 MCP 호스트에 stdio 서버로 등록합니다. Windows의 `bin\bridge.exe` 또는 Linux의 `bin/bridge`를 절대 경로로 지정하고 `--mcp` 인수를 전달하세요. 브라우저 상태를 저장하는 `WB_DATA_DIR`에는 등록마다 별도의 절대 경로를 지정합니다.

Windows에서는 설치 단계의 `$bridge`를 사용해 아래 두 명령 중 호스트에 맞는 하나를 실행할 수 있습니다.

```powershell
codex mcp add win-browser --env "WB_DATA_DIR=$env:LOCALAPPDATA\win-browser-data\codex" -- $bridge --mcp

claude mcp add --scope user win-browser -e "WB_DATA_DIR=$env:LOCALAPPDATA\win-browser-data\claude" -- $bridge --mcp
```

다른 호스트에 등록하거나 업데이트 시 고정 경로를 쓰려면 등록 가이드를 참고하세요. [호스트 등록](https://github.com/eerraa/win-browser/blob/main/docs/agents/build-release.md#host-registration)

## 처음 사용하기

MCP 호스트를 재연결하거나 새 세션을 시작한 뒤 에이전트에게 **“예제 사이트(https://example.com/)를 열고 페이지 제목을 알려줘.”**라고 요청해 보세요.

Windows에서는 새 브라우저 창이 작업 중인 앱 뒤에 열리고, 페이지를 조작할 때도 키보드 포커스는 그 앱에 남습니다. `show`로 최소화된 창을 복원해도 창은 뒤에 남고 일시정지 상태가 유지됩니다. 브라우저를 앞으로 가져오려면 작업 표시줄에서 선택하세요. Linux에서는 Electron이 최소화된 창을 복원할 때 창 관리자의 복원 확인을 기다립니다.

반복 작업을 `run`으로 실행할 때 저장 확인이 늦게 뜨면 `await page.waitForText("Saved")`로 기다리세요. 화면의 상태 요소는 `await page.locator("#status").innerText()`로 읽을 수 있습니다. Camoufox는 페이지 이동과 DOM 구조 변화를 함께 감시합니다. 더 늦게 시작되는 변경에는 명시적인 대기를 사용하세요.

비밀번호, 일회용 인증 코드, CAPTCHA가 필요하면 툴바의 **직접 조작**을 눌러 같은 창에서 처리한 뒤 **에이전트에게 돌려주기**를 누르세요. 자동화를 멈추려면 **중지**를 누릅니다.

Camoufox 관리 프로세스가 예기치 않게 종료되면 `browse status`를 확인합니다. `recovery.available`이 `true`이면 같은 응답의 `connectionId`로 `browse recover`를 호출해 현재 MCP 세션에서 새 브라우저를 준비할 수 있습니다. 디스크의 프로필은 유지되며 탭은 새로 열어야 합니다. 종료 시 진행 중이던 호출은 이미 실행됐을 수 있습니다. 복구가 불가능한 경우 호스트에서 재연결합니다.

## 웹 장애 조사

Camoufox 등록에 `WB_ANALYSIS=1`을 설정하고 다시 연결하세요. 문제를 재현한 뒤 에이전트에게 어떤 요청이 실패했는지 찾고, 다른 사람도 근거를 검증할 수 있는 보고서를 만들어 달라고 요청하세요. [DevTools 분석 가이드](https://github.com/eerraa/win-browser/blob/main/docs/usage.ko.md#devtools-분석-켜기)

Camoufox 콘솔 조회에는 `undefined`, `null` 같은 자바스크립트 값도 표시됩니다.

## 기여 및 라이선스

소스 빌드와 테스트 방법은 기여 안내를 참고하세요. [기여 안내](https://github.com/eerraa/win-browser/blob/main/CONTRIBUTING.md)

win-browser는 Apache 2.0으로 배포합니다. 브라우저 인식·입력 코드는 tribgames의 Mixdog에서 출발했습니다. [라이선스](LICENSE) · [제3자 고지](THIRD_PARTY_NOTICES.md)
