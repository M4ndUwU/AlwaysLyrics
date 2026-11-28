# AlwaysLyrics

**YouTube Music 전용** 데스크톱 가사 표시 앱입니다.  
여러 플레이어를 두지 않고 **YouTube Music + Tuna + MusixMatch** 한 가지 흐름으로 쓰는 것을 목표로 합니다.

## 목표

- YouTube Music(데스크톱 앱)과만 연동
- 가사·번역·(선택) 한글 발음 등 **필요한 기능만 내장** — 플러그인 설치 없음
- 테마는 **하나로 고정** (커스텀 테마 UI 없음)
- 모니터 연결 변경 시에도 **창 위치가 기본 모니터로 튕기지 않도록** 복원 로직 개선
- 나중에 배포할 때만 **설치형(NSIS) / 포터블** 빌드
- Windows **시작 프로그램** 연동(추가 예정)

## 개발 환경

```bash
cd AlwaysLyrics
npm install
npm start
```

## YouTube Music 연동 (재생 정보)

**YouTube Music Desktop**([th-ch/youtube-music](https://github.com/th-ch/youtube-music/releases))에 **tuna-obs** 플러그인을 켜고, 전송 URL을 아래로 맞춥니다.

- `http://127.0.0.1:1608/` (기본 포트 **1608**)

1. AlwaysLyrics 실행 (`npm start`)
2. YouTube Music Desktop 실행 → 플러그인에서 **tuna-obs** 활성화
3. tuna 설정에서 위 주소로 POST 되도록 지정
4. 음악 재생 시 AlwaysLyrics 창에 제목·아티스트·진행 시간이 표시됨

> **참고:** **같은 포트(1608)를 쓰는 다른 프로그램**이 동시에 실행 중이면 한쪽만 수신할 수 있습니다. 한쪽만 켜거나, 나중에 AlwaysLyrics 포트 설정을 추가하면 됩니다.

## 현재 상태

- **완료:** Tuna 호환 HTTP 수신 (`src/main/tuna-server.js`), 재생 정보 UI, **창 위치 저장·모니터 변경 시 보정** (`window-bounds.json`), **Windows 시작 시 실행** 옵션(체크박스)
- **가사:** 동기 가사 검색은 **MusixMatch만** 사용합니다(다른 가사 API·플러그인 소스 없음). Shazam(ISRC)·제목 매칭은 MusixMatch까지 곡을 찾기 위한 보조일 뿐입니다.

## 커버곡 가사 맞추기

**가사** 탭에서 YouTube Music 재생 곡과 실제로 적용된 MusixMatch 가사를 확인할 수 있습니다. **가사 검색**으로 제목과 가수를 입력하면 결과와 가사 일부가 먼저 표시됩니다. 결과를 확인한 뒤 **현재 곡에 적용**을 누르면 해당 영상의 매칭으로 저장됩니다.

**가사 캐시 목록**에서 제목·가수·영상 ID를 검색할 수 있습니다. 항목을 펼치면 검색어, 싱크 값, 가사 미리보기를 확인하고 현재 곡에 가사를 적용할 수 있습니다.

## 문제 해결

### 재생 정보가 안 올 때

1. **1608 포트**를 이미 쓰는 프로그램이 없는지 확인하세요. 같은 포트를 두 프로세스가 동시에 열 수 없습니다.  
2. YouTube Music 플러그인 URL은 **`http://127.0.0.1:1608/`** 로 두는 것을 권장합니다. (`localhost`는 환경에 따라 IPv6 `::1`로만 붙어서, `127.0.0.1`에만 열린 서버와 안 맞을 수 있습니다.)  
3. **연결** 탭에서 **복사**로 전송 주소를 복사하고, **수신 진단**을 펼쳐 요청 수를 확인하세요.
   - **「아직 HTTP 요청이 없어요」**가 표시되면 플러그인 활성화 여부와 전송 주소를 확인하세요.
   - **HTTP 요청은 늘고 유효 Tuna가 0건**이면 본문 형식과 `data.status`를 확인하세요. `npm run start:debug`로 터미널 로그를 볼 수 있습니다.
4. 요청 경로는 **`/`가 아니어도** 본문이 Tuna 형식이면 수신합니다. `status` 대소문자(`PLAYING` 등)도 허용합니다.

### 디버그 로그

프로젝트 폴더에서 (한 번 `npm install` 후):

```bash
npm run start:debug
```

**참고:** `$env:ALWAYSLYRICS_DEBUG=1` 은 **PowerShell** 전용입니다. **cmd(명령 프롬프트)** 에서 쓰면 구문 오류가 납니다. cmd에서는 아래처럼 쓰거나, 위 `npm run start:debug` 를 쓰세요.

```bat
set ALWAYSLYRICS_DEBUG=1
npm start
```

거부된 POST·404가 있으면 터미널에 `[AlwaysLyrics][tuna]` 로그가 남습니다.

개발자 도구(Chromium)를 띄우려면:

```bat
set ALWAYSLYRICS_DEVTOOLS=1
npm start
```

PowerShell: `$env:ALWAYSLYRICS_DEVTOOLS="1"; npm start`

재생 정보는 IPC 이벤트로 갱신됩니다. 창이 보이는 동안 재생 이벤트가 5초 이상 없으면 메인 프로세스에 상태를 다시 요청합니다.

### 「서버 준비 중」만 보일 때

- 메인에서 `listen` 완료 후 창을 띄우고, 렌더러는 **`tuna:get-state`**로 스냅샷을 받습니다.  
- 그래도 안 되면 **1608 포트 충돌** 여부를 확인하세요.

## 빌드(초안)

```bash
npm run dist
```

`release/` 폴더에 Windows 설치 파일·포터블이 생성되도록 `electron-builder`를 넣어 두었습니다.
