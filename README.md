# 성남고 교지 · 미게재 전문 아카이브

지면에 미처 싣지 못한 교지 기사의 **전문(全文)** 을 외부에 공개하는 웹앱입니다.
일반 방문자용 **열람 탭** 과, 비밀번호로 진입하는 **관리자 탭** 으로 구성됩니다.

- **배포:** GitHub Pages (정적). 저장소 이름 `26hanul` 을 유지하면 URL은 영구 보존됩니다.
- **DB:** Google Sheets (Apps Script가 시트 구조를 자동 생성).
- **동시 접속 대응:** 방문자 읽기는 Apps Script를 거치지 않고 정적 JSON(CDN)으로 서빙하므로 300명 이상 동시 접속에도 견딥니다. 쓰기(관리자 저장)에는 다중 안전장치를 적용했습니다.

---

## 1. 전체 구조

```
26hanul/
├─ index.html            단일 진입점(SPA)
├─ data/
│  ├─ articles.json      방문자 읽기 스냅샷 (관리자 저장 시 Apps Script가 갱신)
│  └─ settings.json
├─ css/styles.css        교지 「감」 지면 양식 + 반응형 (규칙은 DESIGN.md)
├─ assets/               제호 그림(SVG)·파비콘
├─ js/
│  ├─ api.js             읽기=정적 fetch / 쓰기=Apps Script POST
│  ├─ queue.js           IndexedDB 큐·멱등·백오프·지터·수동복구
│  ├─ reader.js          열람 탭(셔플·카드·아코디언·홈)
│  ├─ admin.js           관리자 탭(로그인·기사 CRUD·배치/색상 편집·세션 강화)
│  └─ app.js             SPA 컨트롤러·큐 상태 토스트
└─ apps-script/Code.gs    백엔드(시트 자동생성·인증·쓰기·GitHub 커밋)
```

### 데이터 흐름

```
방문자(300명) ── 정적 GET ─▶ data/*.json (GitHub Pages/CDN)   ← Apps Script 우회
                              │ 실패 시
                              └─▶ localStorage 마지막 성공 캐시

관리자 ── 저장 ─▶ IndexedDB 큐(멱등 ID) ─▶ Apps Script doPost
                                             검증→tryLock→중복확인→flush
                                             └─▶ Sheets 갱신
                                             └─▶ GitHub API 커밋 → data/*.json

관리자 ── 전체 목록 읽기 ─▶ Apps Script doPost(listAllArticles, 토큰 검증)  ← 관리자 전용
   (숨김 기사 편집용. 방문자 읽기 경로는 그대로 정적 JSON만 사용)
```

---

## 2. Google Sheets 준비

별도로 할 일은 거의 없습니다. Apps Script가 다음 두 시트를 **자동 생성** 합니다.

- **Articles** : `id | 제목 | 부제 | 전문 | 본문 | 출처 | 핵심어 | 이미지URL | 색상 | 게시여부 | 사진 | 섹션`
  - `핵심어` 는 쉼표로 구분 (예: `동아리, 미술관, 뒤러`)
  - `사진` 은 Google Drive 등의 사진 링크를 넣는 열입니다. 자세한 입력법은 아래 **[2-1] 사진 넣기** 참고. (`이미지URL`은 과거 단일 이미지용으로 남겨 둔 하위호환 열입니다.)
  - `색상` 은 기사별 블록 색상. 지면 **5색(분홍·파랑·초록·보라·주황)** 중에서만 고릅니다. 비워 두면 기본 블록 색상(`blockColor`)을 따르고, 기본 색상도 지정하지 않았으면(초기값 `#2e7d32`) 지면 5색이 순서대로 적용됩니다. 관리자 탭에서 5색 스와치 또는 "기본색"으로 지정합니다.
  - `게시여부`가 `TRUE`이거나 비어 있으면 공개 스냅샷에 포함됩니다. 비공개(숨김) 기사는 `FALSE`로 입력하며, 방문자 화면에도 나오지 않습니다.
  - `섹션`은 기사의 범주입니다. 시트의 기본 선택지는 `사회`, `과학 · 기술`, `교육`, `스포츠`, `음악`, `미술`, `문화`입니다. 열람 탭의 **섹션별 보기**에서 같은 섹션끼리 묶여 표시됩니다. 비워 두면 "기타"로 분류됩니다. 열이 없으면 Apps Script가 자동으로 추가합니다.
  - **기사 추가·수정·숨김은 관리자 탭에서 직접** 할 수 있습니다(시트에서 직접 편집하는 방법도 그대로 유효). 관리자 콘솔의 **기사 편집**에서 각 필드를 고치고 "이 기사 저장"/"기사 추가"/"숨김"을 누르면 큐를 거쳐 서버에 저장됩니다. GitHub Pages 재배포가 끝나면 방문자에게 새 내용이 표시됩니다.
- **Settings** : `key | value` (`headerTitle`, `issueDate`, `blockColor`, `order`)

대상 스프레드시트: `1xhWZ7BdphM131IR2AoQ1oNNeMu65BUfqFdlV75KK6Kw`

> **보안:** 비밀번호는 시트에 두지 않습니다. 시트는 **비공개** 로 유지하세요(공유하지 않음). 읽기용 데이터는 Apps Script가 만든 `data/*.json` 만 공개됩니다.

### 2-1. 사진 넣기 (Google Drive 기반)

사진은 Google Drive에 저장하거나 이미 공개된 원본의 이미지 링크를 사용합니다. `사진`은 기존 열 뒤의 K열이며, 시트에는 링크와 캡션을 입력합니다. 사진 원본은 공개 GitHub 저장소 밖에 저장합니다.

**① Google Drive 사진의 공유 설정**
1. Google Drive에 사진 업로드
2. 파일 우클릭 → **공유** → 일반 액세스를 **"링크가 있는 모든 사용자"**, 역할 **뷰어** 로 설정
3. **링크 복사** (형식: `https://drive.google.com/file/d/파일ID/view?usp=sharing`)

> 공유를 "제한됨"으로 두면 방문자 화면에서 사진이 뜨지 않습니다. 반드시 "링크가 있는 모든 사용자"로 설정하세요.

**② 시트 `사진` 열에 입력**
- 한 셀 안에 **여러 장**을 줄바꿈(`Alt+Enter`)으로 나열합니다.
- 각 줄은 `링크` 또는 `링크 | 캡션(설명)` 형식입니다(캡션은 선택).

```
https://drive.google.com/file/d/1AbC.../view?usp=sharing | 프랑스 미술관 순회전 관람
https://drive.google.com/file/d/1XyZ.../view | 뒤러의 자화상 앞에서
https://drive.google.com/file/d/1QwE.../view
```

- `/file/d/ID/view`, `uc?id=ID` 등 어떤 Drive 링크 형태든 자동으로 임베드용 주소로 변환됩니다.
- 일반 이미지 URL(`https://.../photo.jpg`)을 넣어도 그대로 표시됩니다(혼용 가능).

**③ 사진 위치 지정 ([사진N] 표식)**
- 본문(`본문` 열) 안에 `[사진1]`, `[사진2]` 처럼 쓰면 **그 위치**에 해당 번호의 사진이 들어갑니다. (번호는 `사진` 열의 줄 순서: 첫째 줄 = `[사진1]`)
- 본문에 표식이 **없는** 사진은 기사 **맨 위**(리드 앞)에 자동으로 모아서 표시됩니다.
- 표식 텍스트 `[사진1]` 은 화면에 글자로 남지 않고 사진으로 대체됩니다.

예시 — 본문 열:
```
5월, 동아리 활동으로 미술관을 찾았다.
[사진1]
뒤러의 자화상 앞에서 한참을 머물렀다. [사진2]
돌아오는 길, 우리는 서로의 감상을 나눴다.
```

**④ 주의**
- Drive 임베드는 Google의 비공식 경로라, 드물게 과도한 트래픽에서 일시적으로 느려지거나 형식이 바뀔 수 있습니다. 사진이 안 뜨면 깨진 아이콘 대신 **조용히 숨겨집니다**(본문·캡션은 정상).
- 민감한 사진(개인정보 등)은 올리지 마세요. "링크가 있는 모든 사용자"는 링크를 아는 누구나 볼 수 있습니다.

---

## 3. Apps Script 백엔드 배포

1. 대상 Google Sheets를 연 뒤 **확장 프로그램 → Apps Script** 를 엽니다.
2. `apps-script/Code.gs` 내용을 전부 붙여넣고 저장합니다.
3. **프로젝트 설정(⚙) → 스크립트 속성** 에 다음을 추가합니다.

   | 속성 | 값 |
   | --- | --- |
   | `ADMIN_PASSWORD` | 관리자가 정한 고유하고 긴 비밀번호 |
   | `SPREADSHEET_ID` | `1xhWZ7BdphM131IR2AoQ1oNNeMu65BUfqFdlV75KK6Kw` |
   | `SESSION_SECRET` | 임의의 긴 무작위 문자열 (예: 40자 이상) |
   | `GITHUB_OWNER` | GitHub 사용자명 |
   | `GITHUB_REPO` | `26hanul` |
   | `GITHUB_BRANCH` | `main` (필요 시 변경) |
   | `GITHUB_TOKEN` | 4절의 Fine-grained PAT |

4. 함수 목록에서 `setup` 을 한 번 실행합니다(권한 승인 → 시트 자동 생성 확인).
5. **배포 → 새 배포 → 유형: 웹 앱**
   - 실행 사용자: **나(교사 계정)**
   - 액세스 권한: **모든 사용자**
   - 배포 후 생성된 **웹 앱 URL(`/exec`)** 을 복사합니다.
6. 이후 코드를 수정하면 **배포 → 배포 관리 → 버전: 새 버전** 으로 갱신해야 반영됩니다.

---

## 4. GitHub Fine-grained PAT 발급 (무료)

GitHub REST API는 추가 비용/구독이 없습니다(인증 요청 시간당 5,000회). 관리자 저장은 하루 수 회 수준이라 한도의 극히 일부만 사용합니다.

1. GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**
2. **Repository access:** Only select repositories → `26hanul`
3. **Permissions → Repository permissions → Contents: Read and write**
4. 생성된 토큰을 Apps Script 스크립트 속성 `GITHUB_TOKEN` 에 저장합니다.

> 토큰은 **Apps Script(서버)에만** 저장되며 클라이언트 코드·시트에 노출되지 않습니다.

---

## 5. 프론트엔드 설정 & GitHub Pages 배포

1. 웹 앱 URL이 바뀌면 `js/api.js` 상단 `CONFIG.APPS_SCRIPT_URL` 을 3절에서 복사한 웹 앱 URL(`/exec`)로 갱신합니다.
2. 전체 파일을 저장소 `26hanul` 에 커밋/푸시합니다.
3. GitHub → **Settings → Pages**
   - Source: **Deploy from a branch**
   - Branch: `main` / `/ (root)`
4. 발급된 URL(`https://<사용자명>.github.io/26hanul/`)로 접속합니다.

> **URL 보존:** 저장소 이름(`26hanul`)·소유자·`index.html` 경로를 바꾸지 않는 한, 코드를 아무리 수정해도 URL은 불변입니다. 추후 커스텀 도메인도 Pages 설정에서 연결할 수 있습니다.

---

## 6. 사용 방법

- **열람 탭:** 기사 블록(헤드라인+핵심어)이 **새로고침마다 무작위** 로 배치됩니다. 블록의 "전문 보기"를 누르면 아코디언으로 전문·본문·출처가 펼쳐집니다. 상단의 **기사별 / 섹션별** 토글로 보기 방식을 바꿀 수 있습니다(섹션별은 섹션 제목 아래에 같은 범주 기사끼리 묶음, 섹션 없는 기사는 "기타"). 사진을 누르면 **전체 화면**으로 크게 보고 ‹ › 또는 ←→ 로 그 기사의 사진을 넘길 수 있습니다(ESC·배경 클릭·닫기 버튼으로 닫음). 상단 **홈** 버튼으로 처음으로 돌아갑니다.
- **관리자 탭:** 우측 상단 **톱니바퀴(⚙)** 를 눌러 Apps Script 스크립트 속성에 설정한 관리자 비밀번호를 입력합니다.
  - 헤더 제목/발행월 변경, 기본 블록 색상 변경("지면 5색으로 되돌리기"로 분홍·파랑·초록·보라·주황 순환 복귀)
  - **기사별 블록 색상** 을 지면 **5색 중에서** 지정(각 기사에 5색 스와치 + "기본색"으로 복귀).
  - **기사 편집(CRUD):** 제목·부제·섹션·전문·본문·출처·핵심어·사진·색상·게시여부를 고치고, 새 기사를 추가하며, 기사를 숨김(게시여부 FALSE, 행은 유지 — 방문자에게 안 보임) 처리할 수 있습니다. 숨김 기사를 포함한 전체 목록은 인증된 서버 호출(`listAllArticles`)로 불러옵니다.
  - 기사 배치 순서 조정(▲▼ 또는 **드래그 앤 드롭**)
  - **보안:** 관리자 영역을 벗어날 때마다(열람 복귀·홈·톱니바퀴·로그아웃) 세션이 파기되어 다시 들어가려면 재로그인해야 합니다. 탭을 벗어나거나(블러·숨김) 10분간 조작이 없으면 자동 로그아웃됩니다. 저장하지 않은 편집이 있으면 떠나기 전에 확인합니다.
  - **변경사항 저장** → 큐를 통해 서버 저장(`saveSettings`/`saveArticle`/`deleteArticle`) → 공개 스냅샷 두 파일의 GitHub 커밋 완료 → GitHub Pages 재배포

---

## 7. 300명 동시 접속 대응 — 설계와 검증

### 적용된 안전장치 (쓰기 경로)

| 기술 | 구현 위치 |
| --- | --- |
| IndexedDB | `queue.js` — 미전송 저장 요청을 브라우저에 영속 보관 |
| Client Queue | `queue.js` — 한 번에 하나씩 전송(단일 루프) |
| Idempotency | `requestId` 멱등 키 → 서버가 중복 기록 방지 |
| Exponential Backoff + Jitter | 실패 시 1→2→4→8s + ±40% 무작위 지연 |
| LockService(tryLock) | `Code.gs` — 쓰기 배타 락, 실패 시 즉시 `BUSY` |
| Fail Fast | 입력 검증 먼저, `CONFLICT`/`BAD_REQUEST`는 재시도 안 함 |
| 수동 복구 | 자동 재시도 한도 도달 시 "다시 전송"/백업·복구 |

### 읽기 경로 (대부분의 트래픽)

방문자 읽기는 **Apps Script를 전혀 거치지 않고** `data/*.json` 을 CDN에서 받습니다. 따라서 동시 접속 수에 사실상 제약이 없고, 응답은 보통 1~3초입니다.

### ⚠️ 검증에 대한 정직한 고지

- 위 설계는 300명 동시 접속을 **견디도록** 구성한 것이며, 코드만으로 "20초 내 처리"를 **사전 보장하지 않습니다.** 실제 수치는 **배포 후 부하 테스트로 검증** 해야 합니다.
- **읽기 완료(로컬 표시)** 와 **서버 저장 완료** 는 다른 상태입니다. 관리자 저장은 서버가 `SUCCESS`/`ALREADY_SAVED` 를 돌려준 경우에만 완료로 처리합니다. 공개 스냅샷 커밋이 실패하면 저장한 시트 값은 유지하고 공개 스냅샷 생성을 재시도합니다. 타임아웃·HTTP 오류·`BUSY`·불투명 응답은 성공으로 간주하지 않습니다.
- **브라우저를 닫으면** 미전송 저장의 전송은 중단될 수 있습니다(자동 전송을 보장하지 않음). 재접속·온라인 복귀 시 큐가 복원되어 재전송됩니다.

### 간단 부하 테스트 (읽기)

PowerShell 예시 — `data/articles.json` 에 동시 요청을 보내 응답 시간을 측정:

```powershell
$url = "https://<사용자명>.github.io/26hanul/data/articles.json"
1..50 | ForEach-Object -Parallel {
  $t = Measure-Command { Invoke-WebRequest $using:url -UseBasicParsing | Out-Null }
  [PSCustomObject]@{ ms = [int]$t.TotalMilliseconds }
} -ThrottleLimit 50 | Measure-Object -Property ms -Average -Maximum -Minimum
```

> 더 높은 동시성·현실적 트래픽은 k6, Apache Bench(`ab`), Locust 등으로 측정하세요. 실제 300 동시성 검증은 이러한 도구로 수행합니다.

---

## 8. 자주 묻는 문제

- **열람 탭이 비어 있음:** `data/articles.json` 이 배포됐는지, `게시여부`가 `TRUE`이거나 비어 있는 기사가 있는지 확인.
- **로그인 실패("CONFIG"):** `js/api.js` 의 `APPS_SCRIPT_URL` 을 실제 `/exec` 로 교체했는지 확인.
- **저장이 "다시 전송" 상태로 멈춤:** Apps Script 배포 버전이 최신인지, 스크립트 속성이 모두 설정됐는지 확인 후 "다시 전송".
- **변경이 방문자에게 안 보임:** GitHub 커밋 → Pages 재빌드까지 수십 초 지연이 정상입니다. `GITHUB_TOKEN` 권한(Contents: R/W)을 확인하세요.
```
