# ⚡ dsh-skydive

[简体中文](README.md) | [English](README.en.md) | [한국어](README.ko.md)

**DeepSeek Harness(`dsh >= 0.2.0-rc.1`)**용 풀 듀플렉스 실시간 Skydive 데스크톱 에이전트이자 OS 수준의 음성 데스크톱 펫 네이티브 플러그인입니다.

**순수 DeepSeek(`deepseek-flash`, 로컬 GPU 그라운딩 모델 불필요)**과 **외부 npm 의존성 제로**로 구축되었습니다. **이중 속도 아키텍처**(실행 중 `Thinking OFF`로 초저지연 스트리밍 실행 + 완료 시 필요에 따른 `Low-Think` 시각 자체 검토), **Set-of-Mark + 실시간 UIA 컨트롤 상태 + 해상도 적응형 2단계 Crop-Zoom**, 크로스 앱 **컴퓨터 메모리(Computer Memory)**, **토큰 제로 정적 사전 감시 모드(Watch Mode)**, Soft Barge-in 자연어 음성 조종, 하드웨어 합성 투명 데스크톱 펫, 이중 레이어 서브픽셀 프리핸드 화면 주석, 그리고 `<1ms` 로컬 고위험 안전 브레이크를 갖추고 있습니다.

> **크로스 플랫폼 네이티브 지원(Windows + macOS)**: 핵심 실행 루프, 스트리밍 마이크로 액션 DSL, 이중 속도 리플렉터, 컴퓨터 메모리, 음성 의미 라우터, 안전 게이트는 OS에 독립적입니다. OS 상호작용은 깔끔한 NDJSON 네이티브 브리지 뒤로 분리되어 있으며, **Windows 10/11(C# / .NET)과 macOS(Swift / ScreenCaptureKit / AXUIElement / CGEvent)용 네이티브 데몬이 모두 내장**되어 있습니다.

<p align="center">
  <img src="assets/demo/dsh-skydive-preview.gif" width="760" alt="dsh-skydive 소개 데모" />
  <br />
  <sub><a href="assets/demo/dsh-skydive-intro.mp4">🎬 음성 포함 실사용 데모 영상 시청 / 다운로드 (1920×1146 · 30fps · MP4, 떠다니는 고래 소녀 펫과 클릭 리플 HUD 포함)</a></sub>
</p>

<p align="center">
  <img src="assets/pet/pet-inspect.png" width="96" alt="화면 확인 / 실행 중" />
  <img src="assets/pet/pet-happy.png" width="96" alt="대기 / 완료" />
  <img src="assets/pet/pet-ask.png" width="96" alt="고위험 확인 대기 / 일시정지" />
  <img src="assets/pet/pet-dizzy.png" width="96" alt="비상 정지 / 오류" />
</p>

## 📊 측정 벤치마크(순수 DeepSeek, 로컬 GPU 제로)

| 항목 | 측정 결과 | 핵심 메커니즘 |
| --- | --- | --- |
| **단계별 종단간 지연** | **0.6 – 1.2초 / 단계**(전통적인 스크린샷 → CoT → JSON CUA 대비 **약 15–20×** 빠름) | `Thinking OFF` 강제 + 한 줄 스트리밍 DSL |
| **블라인드 OSWorld-G(순수 DS)** | **83.3%**(Near50 **90.0%**) | Set-of-Mark `#id` + 기본 `1280px` 선명한 스크린샷 + 점진적 Crop-Zoom |
| **ScreenSpot-Pro(4K / 작은 아이콘)** | 단일 샷 클릭 대비 정확도 **5.7×** 향상 | `z x y <대상>` 해상도 적응형 2단계 1:1 Crop-Zoom + 선택적 `1920px` HD |
| **복잡한 다중 탭 HTML 양식 스위트** | **6 / 6(100%)**, 평균 `12.7`단계 / `21.4초` | 실시간 UIA 컨트롤 상태 + 원자적 `sel #id <옵션>` + 검증된 마일스톤 인계 |
| **공식 WindowsAgentArena(WAA-Local-15)** | **6 / 15(40.0%)**(기준선 `26.7%` 대비 `+13.3pp`, 지연 `-27%`로 `22.9초`) | 대화상자 단축키 적응형 대기 + `MenuItem`/`Button` 토글/펼침 상태 노출 + 공식 `bench/waa_skydive_agent.py` 어댑터 |
| **50개 태스크 다중 앱 장기 지평(`LH-Complex-50`)** | **엄격 비공개 Blind Holdout-20: 14 / 20(70.0%, 평균 `11.4`단계 / `20.2초`)**<br>**Dev-30: 19/30 → 28/30(93.3%)**, 합계 **42 / 50(84.0%)** | UIA `Table`/`DataItem` 탐색 + 의미 진행 클릭 가드 + 포그라운드 창 닫기 가드 + `OPEN_WINDOWS`/`sw W#` + 2회 리플렉터 |
| **프리핸드 화면 원 매핑** | 평균 오차 **0.15px**(2560×1600 @ 150% DPI) | 이중 레이어 하드웨어 합성 오버레이 + `WDA_EXCLUDEFROMCAPTURE` 스크린샷 오염 제로 |
| **자동화 회귀 테스트** | **크로스 플랫폼 테스트 62개**(Windows + macOS CI) | DSL, 안전 브레이크, 포그라운드 닫기 가드, 그라운딩/줌, 윈도우 전환, WAA 어댑터, 컴퓨터 메모리, 리플렉터, Watch, 네이티브 데몬 |

## ✨ 주요 기능

1. **이중 속도 아키텍처: `Thinking OFF` 고속 루프 + 완료 시 필요에 따른 `Low-Think` 리플렉터**
   - **고속 실행 경로**: DSH 호스트의 `ctx.llm.stream({ reasoningEffort: 'off' })`를 직접 호출합니다(`thinking: { type: 'disabled' }`로 매핑). 별도 API 키가 필요 없고, 긴 사고 체인을 건너뛰어 TTFT를 크게 낮추며, 평소 DSH 대화의 추론 깊이 설정에는 **전혀 영향**을 주지 않습니다.
   - **완료 시각 자체 검토(`lib/reflector.js`)**: 다단계 작업이 `done`을 보내면 최신 스크린샷과 목표 체크리스트를 기준으로 필요 시 최대 1회 `Low-Think`(`reasoningEffort: 'low'`) 시각 리플렉터를 실행합니다. 성급한 완료(예: 빠진 입력 항목, 닫지 않은 창)를 잡아내고 정확한 수정 지침을 주입해 작업을 마무리합니다.
2. **순수 DS 고정밀 그라운딩 + 실시간 UIA 컨트롤 상태 + 원자적 프리미티브**
   - **초간결 단일 라인 스트리밍 DSL**: `c #id`(Set-of-Mark 컨트롤 직접 클릭), `c x y`, `z x y <대상>`(해상도 적응형 2단계 1:1 Crop-Zoom), `sel #id <옵션>`(원자적 네이티브 드롭다운 선택), `sw W<id>`(`OPEN_WINDOWS`에 이미 존재하는 창으로 `<10ms` 원자적 전환, 외부 실행 파일은 절대 실행하지 않음), `t <텍스트>`, `k win+e`, `d x1 y1 x2 y2`, `say <상태>`, `confirm <게이트>`, `replan <사유>`, `next <마일스톤 사실>`, `n +<key=val>`(영구 작업 메모리), `recall <쿼리>`.
   - **추가 IPC 없는 실시간 UIA 상태**: 입력 필드의 현재 값 `val="..."`(`IsPassword` 필드는 엄격히 제외), 토글 상태 `[ON]`/`[OFF]`, `[SELECTED]`, `[OPEN]`을 함께 스트리밍하고, 간결한 `ENV_DIFF` `ui=[...]` 변화 요약을 출력합니다.
   - **엄격한 배치 중단과 장기 지평 계획**: `Steelman-Labs/dexter`에서 영감을 받은 `BatchStatus.HELD` 실패 즉시 중단, 롤링 `CURSOR_TRAIL`, 영구 `TASK_NOTES`, 장기 지평 마일스톤 플래너(`lib/planner.js`)를 결합하고, 실행 중 음성으로 계획을 즉시 수정할 수 있습니다.
3. **크로스 앱 컴퓨터 메모리(`lib/memory-store.js`)**
   - 비밀번호가 마스킹된 100% 로컬 JSONL 링 버퍼(`~/.dsh-skydive/computer-memory.jsonl`, 최대 500개 항목)를 유지하며 크로스 앱 활동을 기록합니다.
   - 작업 중 `recall <쿼리>`로 언제든 조회할 수 있으며(`last 15m`, `HH:MM-HH:MM`, `app:chrome`, 키워드 지원), 외부에서는 `GET /skydive/memory`와 `POST /skydive/memory/clear`로 조회하거나 초기화할 수 있습니다.
4. **능동 시각 감시 모드(`POST /skydive/watch`)**
   - 사용자 정의 규칙(예: *"터미널 빌드가 실패하면 알려줘"*, *"승인 모달이 뜨면 알려줘"*)으로 화면을 계속 감시합니다.
   - 화면이 정지해 있는 동안에는 `~4ms` 네이티브 `fastHash` 픽셀 폴링으로 **LLM 토큰을 0개**만 소비하며, 실제 시각 변화가 감지될 때만 자동으로 깨어나 규칙을 평가하고 알림을 보내거나 후속 작업을 시작합니다.
5. **Soft Barge-in 자연 음성 제어 + 투명 데스크톱 펫 + 프리핸드 화면 원 그리기**
   - **20ms 로컬 VAD + Soft Barge-in**: 음성 캡처와 의미 의도 라우팅을 백그라운드에서 비동기로 실행하므로, 주변 소음이나 추임새(`ignore`)는 **0ms의 중단**도 일으키지 않으며, 검증된 명령(`stop / retarget / steer`)만 작업을 멈추고 방향을 바꿉니다.
   - **로컬 SenseVoiceSmall + 자동 폴백 + 선택적 외부 Omni 오디오 입력**: DSH의 `ctx.speechToText`와 직접 통합되며(`~50ms` 로컬 INT8 ONNX `sensevoice-local`, 자동 폴백 지원), 선택적으로 16kHz 원본 WAV `input_audio`를 외부 Qwen3-Omni / vLLM-Omni 엔드포인트로 직접 전달합니다.
   - **투명 OS 데스크톱 펫 + 화면 원 그리기(`✏️ 屏幕画圈`)**: 하드웨어 합성 방식으로 데스크톱 어디든 드래그할 수 있으며(`WS_EX_NOACTIVATE`로 포커스를 절대 빼앗지 않음, `WDA_EXCLUDEFROMCAPTURE`로 기본적으로 AI 스크린샷에 보이지 않음 — OBS/FFmpeg로 떠다니는 펫과 클릭 리플이 포함된 데모 영상을 녹화할 때는 `SKYDIVE_RECORD_VISIBLE=1`을 설정), 마우스로 화면의 아무 영역이나 원을 그리면 빨간 시각 표시와 정규화된 경계 상자가 다음 턴으로 함께 주입됩니다.
6. **`<1ms` 고위험 자동 브레이크, `SKYD` 입력 지문 인식 및 권한 인식**
   - 비밀번호 필드, 파괴적 작업, 결제, 채팅 메시지 외부 전송에 대해 정적 규칙 + 모델 주도 `confirm` 이중 하드 확인 게이트를 적용합니다(오프라인에서는 엄격한 Fail-Closed).
   - 모든 합성 입력 이벤트에 `0x534B5944 ("SKYD")` 지문을 기록해 저수준 후크가 자체 입력만 무시하도록 합니다. 덕분에 RDP, Parsec, 트랙패드 환경에서도 사람의 마우스 인수와 `Esc` 비상 정지가 100% 반응하며, `<0.1ms`의 관리자 권한 창(UIPI) 감지도 수행합니다.

## 📦 설치 방법

### 방법 1: DeepSeek Harness에서 GitHub에서 직접 설치(권장)

```bash
dsh plugin add github:anfreshman/dsh-skydive
```

또는 **DeepSeek Harness 데스크톱 앱**에서 **플러그인 → 플러그인 추가**로 들어가 `github:anfreshman/dsh-skydive`를 입력하고 설치한 뒤 재시작하세요.

> **로컬 음성 팩(선택)**: `~50ms` 오프라인 로컬 SenseVoiceSmall ONNX 전사를 활성화하려면 DSH 프로필의 `bundles`에서 `@deepseek-ai/dsh-experimental-voice-input-bundle`이 활성화되어 있는지 확인하세요(`npm run install:dsh` 사용 시 자동으로 추가됨). 그런 다음 펫에서 **`⬇ 本地语音`**을 한 번 클릭해 로컬 모델을 예열하세요.

### 방법 2: 로컬 개발 마운트

```bash
git clone https://github.com/anfreshman/dsh-skydive.git
cd dsh-skydive

# 1. 전체 테스트 스위트 실행(크로스 플랫폼 단위 + 통합 + WAA 어댑터 + 메모리/리플렉터/watch/오버레이 테스트 62개)
npm test

# 2. 로컬 화면 캡처 + 병렬 UIA 지연 벤치마크
npm run bench

# 3. Node / 네이티브 브리지 / DSH 환경 상태 점검
npm run doctor

# 4. 자동 백업 후 ~/.dsh/profiles/{desktop,web}에 마운트
npm run install:dsh
```

로컬 마운트 후 해당 프로필 디렉터리에서 `pnpm install`을 한 번 실행하고 DeepSeek Harness를 재시작하세요.

## 🚀 사용 방법

- **음성 데스크톱 펫 깨우기**: 왼쪽 아래 사이드바 하단의 **`⚡ Skydive`**를 클릭하세요(`dsh-soul-fish`가 함께 설치된 경우 오른쪽 아래 고래 소녀 펫의 **`🎤语音操控`**(음성 제어)을 클릭해도 됩니다. 두 펫은 좌표를 공유하며 자동으로 겹치지 않게 인계합니다).
- **자연스럽게 말하기**: 트리거 단어 없이 전체 작업을 바로 말하세요. 실제 명령을 말하거나, 마우스를 움직이거나, **`Esc` / `Ctrl+Shift+Space`**를 눌러 언제든 작업을 중단할 수 있습니다.
- **데스크톱 펫 빠른 조작**:
  - **`✏️ 屏幕画圈`(화면 원 그리기) 클릭**: 데스크톱 위에 바로 프리핸드로 원을 그리세요. 놓으면 즉시 클릭 통과 모드로 돌아가고 AI가 표시를 바로 봅니다(우클릭 실행 취소, `Esc` 지우기).
  - **고래 소녀 또는 말풍선 좌클릭 드래그**: 데스크톱 어디든 자유롭게 이동(멀티 모니터 경계 보호).
  - **고래 소녀 좌클릭**: 마이크 듣기 켜기/끄기 전환.
  - **고래 소녀 우클릭(또는 `—` 클릭)**: 미니 플로팅 펫 위젯으로 접기(말하거나, 작업을 실행하거나, 고위험 확인이 필요할 때 자동으로 말풍선이 펼쳐짐).
  - **`⚙` 클릭(또는 왼쪽 아래 `⚡ Skydive` 우클릭)**: 상세 텔레메트리, 해상도 선택(`1024px / 1280px / 1920px`), 벤치마크, 고급 설정 콘솔 열기.
- **네이티브 DSH 도구 4개**(어떤 대화에서든 호출 가능):
  - `skydive_run` — 데스크톱 자동화 작업 실행(실행 중 Thinking OFF 강제, 고위험 안전 브레이크와 완료 리플렉터 기본 활성화)
  - `skydive_stop` — 실행 중인 작업 즉시 중단
  - `skydive_status` — 실시간 상태, 단계별 밀리초 지연 분석, 대기 중인 고위험 승인 확인
  - `skydive_observe` — 현재 포그라운드 창과 간결한 대화형 UIA 트리(실시간 컨트롤 값·상태 포함)를 조작 없이 캡처
- **메모리 및 Watch REST 엔드포인트**(`/skydive/*` 아래 마운트):
  - `GET /skydive/memory?q=...&app=...&lastMinutes=15` — 로컬 크로스 앱 컴퓨터 메모리 조회
  - `POST /skydive/memory/clear` — 로컬 컴퓨터 메모리 기록 초기화
  - `POST /skydive/watch` / `GET /skydive/watch` / `POST /skydive/watch/stop` — 토큰 제로 정적 능동 감시 모드 시작·조회·중지

## 🗂️ 아키텍처 개요

```text
DSH 클라이언트 (20ms Soft-VAD + 음성 UI) ──POST /skydive/*──▶ DSH 호스트 플러그인 (Cordis)
                                                              ├── lib/engine.js       (단일 턴 루프 + BatchStatus.HELD + 2단계 Crop-Zoom + Watch + HUD)
                                                              ├── lib/planner.js      (장기 지평 체크리스트 + replan + 실시간 음성 수정)
                                                              ├── lib/reflector.js    (필요 시 Low-Think 완료 감사 + Watch 트리거 판단)
                                                              ├── lib/memory-store.js (로컬 크로스 앱 Computer Memory JSONL 링 버퍼 + 마스킹)
                                                              ├── lib/llm-fast.js     (ctx.llm.stream Thinking OFF 고속 경로 + Low-Think + Omni 오디오)
                                                              ├── lib/voice.js        (SenseVoiceSmall STT + 키워드 없는 의미 라우터)
                                                              ├── lib/protocol.js     (간결한 DSL: c/z/sel/t/k/d/say/confirm/next/recall 파서)
                                                              ├── lib/safety.js       (<1ms 로컬 고위험 안전 브레이크 + fail-closed 게이트)
                                                              ├── lib/http.js         (/skydive/* REST + SSE + memory/watch + 펫 에셋)
                                                              ├── lib/tools.js        (네이티브 DSH 도구 4개)
                                                              ├── bench/waa_skydive_agent.py (공식 WindowsAgentArena / OSWorld mm_agents Python 어댑터)
                                                              └── lib/native-bridge.js ◀──NDJSON──▶ OS 네이티브 브리지 (Windows: SkydiveNative.cs / macOS: SkydiveNativeMac.swift)
                                                                                                      ├── 병렬 캡처 + diff/fastHash + 실시간 접근성 트리 (UIA / AXUIElement)
                                                                                                      ├── 원자적 드롭다운 + SKYD 지문 입력 주입 (SendInput / CGEvent) + 선점 탭
                                                                                                      ├── 플로팅 데스크톱 펫 (Windows 레이어드 / macOS 내장 DSH 오버레이)
                                                                                                      └── 이중 레이어 서브픽셀 HUD & 프리핸드 오버레이 (Windows)
```

## 📋 실행 환경 및 플랫폼 지원

- **Windows 10 / 11(x64)**: 시스템에 내장된 `.NET Framework 4.x`(`csc.exe`)를 사용하므로 추가 네이티브 툴체인 설치가 필요 없습니다.
- **macOS 13+(Apple Silicon & Intel)**:
  - Xcode 명령줄 도구가 필요합니다(`xcode-select --install`, 내장 `swiftc` 제공, 외부 의존성 없음).
  - 처음 실행 시 **시스템 설정 → 개인정보 보호 및 보안**에서 DeepSeek Harness(또는 터미널)에 **화면 기록**과 **손쉬운 사용** 권한을 부여한 뒤 DSH를 재시작하세요. `npm run doctor`로 두 권한을 한 번에 확인할 수 있습니다.
  - macOS에서는 DSH 내장 플로팅 고래 소녀 펫 UI를 자동으로 사용하며, 음성 제어, 안전 브레이크, 컴퓨터 메모리, 이중 속도 리플렉션, Crop-Zoom, Watch 모드를 모두 지원합니다.
- **런타임**: Node.js `>= 22`
- **호스트**: DeepSeek Harness (`dsh >= 0.2.0-rc.1`)

## 📄 오픈 소스 라이선스

[MIT](LICENSE) © 2026 anfreshman
