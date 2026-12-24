# DDSM 센터별 무로그인 API 배포

기존 DSD 및 DDSM DB를 삭제하거나 덮어쓰지 않습니다. 센터마다 새 SQLite 파일을 사용합니다. 기존 데이터는 자동 이관되지 않으므로 백업하고 필요한 엑셀은 해당 센터에 다시 업로드하세요.

## 센터 접속 코드 (숫자 8자리)

관리자 화면에서 **기사 연결 코드**를 누르고 기사 휴대전화 번호를 입력하면 해당 번호에 한해 10분 동안 사용할 수 있는 코드가 발급됩니다. 같은 번호의 새 코드 발급 시 이전 코드는 즉시 만료됩니다. 기사는 본인 번호와 코드로 로그인합니다. 인증 오류가 반복되면 10분간 발급 코드 로그인이 제한될 수 있습니다. 서버 재시작 시 발급된 코드는 만료됩니다.

기존 센터 ID, 관리자 인증키, 초대키, DB 및 이미 발급된 기사 토큰은 변경하지 않습니다. 이전 연결 URL도 호환됩니다.

기존 S10에서 메인 파일을 `ddsm.py`로 운영 중인 경우에는 GitHub의 `ddsm/api/app.py`를 `ddsm.py`로 교체하고 `admin.py`, `driver.py`도 함께 업데이트한 뒤 기존 환경 설정을 유지하여 재시작하세요. `center.env`와 기존 SQLite 파일은 교체하지 않습니다. Health 응답의 `center_code_login: true`를 확인하세요.

## 1. 파일 준비 및 테스트 (S10 Termux)

```bash
cd ~/ddsm
mkdir -p backup-before-center
cp -p app.py admin.py driver.py test_api.py backup-before-center/ 2>/dev/null || true
for f in app.py admin.py driver.py test_api.py requirements.txt; do
  curl -fL "https://raw.githubusercontent.com/lee1431/stance/main/ddsm/api/$f" -o "$f.new" || break
done
# 다운로드 5개를 확인한 뒤 교체
for f in app.py admin.py driver.py test_api.py requirements.txt; do test -s "$f.new" || exit 1; done
for f in app.py admin.py driver.py test_api.py requirements.txt; do mv "$f.new" "$f"; done
python -m pip install -r requirements.txt
python -m py_compile app.py admin.py driver.py test_api.py
python -m unittest -v test_api
```

## 2. 최초 한 번 센터 설정

아래 명령은 새 센터 설정과 관리자 링크를 생성합니다. 기존 센터 설정이 있다면 다시 생성하지 말고 기존 설정을 사용하세요. 센터 ID는 영문/숫자/하이픈 최대 40자. 센터 추가는 기존 JSON에 항목 추가 후 재시작합니다.

```bash
cd ~/ddsm
umask 077
python - <<'PY'
import json, secrets, shlex
from pathlib import Path
p = Path("center.env")
if p.exists():
    raise SystemExit("center.env already exists")
cid = input("센터 ID: ").strip()
name = input("센터명: ").strip()
key = secrets.token_urlsafe(48)
centers = {cid: {"name": name, "invite": secrets.token_urlsafe(48)}}
p.write_text("export DDSM_CENTERS_JSON=" + shlex.quote(json.dumps(centers, ensure_ascii=False)) + "\nexport DDSM_ADMIN_ACCESS_KEY=" + shlex.quote(key) + "\n")
print("관리자 전용 연결 링크: https://llsshh.com/ddsm/admin/#admin=" + key)
PY
```

관리자 전용 링크를 안전하게 보관하세요. 관리자 키와 기사 초대 링크는 GitHub에 커밋하지 마세요. 관리자 링크로 최초 접속하면 브라우저에 연결 정보가 저장되고 이후 센터를 선택합니다. 해당 센터의 관리자 페이지에서 기사 연결 코드를 발급한 후 기사에게 전달합니다. 기사는 최초 접속 시 본인 전화번호와 전용 연결 코드를 입력합니다. 이후 기존 토큰으로 연결되며, 브라우저 저장소를 삭제하거나 기기를 바꾸면 관리자가 발급한 새 코드를 사용합니다.

## 3. 기존 Waitress 재시작

기존 DDSM 프로세스만 중지 후 아래 환경을 적용하여 시작합니다. 기존 프로세스 관리 스크립트를 사용 중이면 같은 환경 변수를 그곳에 설정하세요.

```bash
cd ~/ddsm
. ./center.env
export DDSM_DB_PATH="$HOME/ddsm/ddsm.db"
export DDSM_ORIGIN="https://llsshh.com"
export DDSM_ENABLE_LEGACY_AUTH=0
waitress-serve --listen=127.0.0.1:8862 --call app:create_app
```

기존 Nginx /ddsm/api/ 프록시와 Authorization 헤더 전달 설정 유지. Health 응답의 center_connection=true 확인.

## 4. 검증 및 데이터 관리

- 관리자 센터별 엑셀 업로드 → 정기배송 고객 주소 등록 → 다음 날 원본 참조.
- 기사 코드 최초 연결 → 스캔 → 지도 순번 → 목록 완료/내비/회차 변경.
- 다른 센터 기기에서 운송장 조회 불가 확인.
- 새 DB: DDSM_DB_PATH + .centers/ 아래 센터 ID.sqlite. 기존 DB와 분리.
- 저장 데이터 암호화·보존/삭제 정책 및 기사 기기 토큰 개별 폐기는 별도 운영 과제. 센터 초대 링크는 해당 센터의 원본 조회 권한을 부여하므로 승인 기사에게만 전달.
- 기존 DSD 서비스와 DB는 그대로 유지.

## 5. 전체 회차 도로 경로 추천 (선택 기능)

기사 스캔 화면의 **전체 회차 추천 루트** 버튼은 미완료 배송지를 회차별로 도로 거리 기준 정렬합니다. 기존 회차 및 완료 배송지의 순번은 유지하며, 기사 확인 후 추천 순번을 적용합니다. 현재 위치 또는 각 회차의 기존 첫 배송지에서 시작하는 편도 경로입니다.

센터 서버에서 최신 `driver.py`로 교체하고 기존 DDSM을 재시작해야 합니다. OSRM 자동차 프로필 엔진(한국 도로 데이터 및 distance annotation 지원)을 별도로 구축한 뒤, 기존 DDSM 시작 환경에 다음 변수를 설정하세요.

```bash
# 예시: 실제로 운영하는 사설 OSRM 주소로 바꿉니다.
export DDSM_OSRM_URL="http://127.0.0.1:5000"
```

설정이 없거나 엔진에 연결되지 않으면 추천 기능만 사용할 수 없으며, 기존 스캔·지도·목록 기능에는 영향이 없습니다. 공개 시험용 OSRM 서버는 사용하지 않습니다. 이름, 연락처, 운송장 번호는 도로 엔진에 전달하지 않고 좌표만 전달합니다. 운영자는 도로 엔진의 접근 권한, 로그 및 위치 정보 보존 정책을 관리해야 합니다.

추천은 OSRM의 자동차 도로 경로 거리표를 사용합니다. 작은 회차는 고정 출발점 기준 거리표 최적해를 계산하고 큰 회차는 근사 최적화합니다. 실제 최단 경로를 항상 보장하지 않으며, 교통량·배송 소요시간·회차 간 이동·복귀 경로는 포함하지 않습니다. 출발점 포함 100곳 제한이 있으며 좌표 미확인 배송지가 있는 회차는 적용하지 않습니다.


## 6. 기사 장부 최근 거래 업체 및 날짜 표시

장부 메인의 기본 목록은 선택한 조회일로부터 3개월 미만인 유효 거래가 있는 업체입니다. 이전 업체를 표시하는 버튼으로 기존 업체를 다시 조회할 수 있으며, 전체 미수금에는 기간 밖 기록도 포함됩니다. 거래일 달력의 숫자는 취소되지 않은 거래 건수입니다.

기존 기사 장부 API가 설치된 센터는 최신 `driver.py`만 교체한 뒤 기존 DDSM 프로세스를 재시작하면 됩니다. DB 및 센터 환경 설정은 그대로 유지하세요. 서버 교체 전에는 이전 업체 목록 기능이 유지되며 거래일 표시가 제한됩니다.


## 7. 센터 공통 입금계좌 및 착불요금 문자 자동 입력

최신 `admin.py`, `driver.py`로 교체한 뒤 기존 DDSM 프로세스를 재시작합니다.
센터별 기존 DB의 새 `ddsm_payment_settings` 테이블은 자동 생성됩니다. DB와 센터 인증 설정은 유지하세요.
관리자 콘솔에서 해당 센터에 로그인한 뒤 **입금계좌 설정**에서 은행명, 계좌번호, 예금주를 입력하고 저장합니다.
계좌는 해당 센터의 서버 DB에만 저장되며 공개 소스 또는 브라우저 저장소에 기록되지 않습니다.
기사에게는 완료된 본인의 송장에 한해 공통 계좌와 원본 착불금액을 조회합니다.
원본 날짜와 운송장 번호 및 수취인이 일치하며 금액 전용 열이 확실할 때만 자동 입력합니다.
중복 송장, 선불, 금액 없음 또는 모호한 값은 수동 입력으로 남습니다. 발송 여부와 최종 금액은 기사가 확인합니다.


## 8. 센터별 배송 문자 문구 설정

기존 서버의 최신 `admin.py`, `driver.py`를 교체한 후 DDSM 프로세스를 재시작합니다. 센터별 DB에 `ddsm_sms_templates` 테이블이 자동 생성되며 기존 계좌와 배송 데이터는 그대로 유지됩니다.

관리자 콘솔의 **문자 문구 설정**에서 배송완료 및 배송완료·착불금 요청 문구를 각각 저장합니다. 착불 문구에는 `{착불금액}`, `{은행명}`, `{계좌번호}`, `{예금주}`를 포함합니다. 실제 전송 전에 해당 값이 치환되며 계좌번호의 하이픈 및 앞자리 0은 유지됩니다. 미설정 센터는 기본 문구를 사용합니다. 기사는 문자 창을 열 때 자신의 센터 문구를 조회하고 필요 시 그 문자만 편집할 수 있습니다. 관리자 또는 웹 앱이 문자를 자동 발송하지 않습니다.


## 기사 휴대전화 기준 연결 및 배송 완료 사진 갤러리

서버의 `app.py`, `admin.py`, `driver.py`를 함께 교체하고 재시작합니다. 기존 SQLite 파일과 센터 환경 설정을 백업하고 유지하세요. 서버 Health의 `driver_phone_identity: true`를 확인한 뒤 새 웹 화면을 사용합니다.

- 관리자는 정확한 기사 번호를 확인하고 번호별 연결 코드를 발급합니다. 코드는 본인에게만 전달하세요. 전화번호 자체는 비밀번호가 아닙니다.
- 동일 센터와 정규화한 휴대전화 번호는 동일한 서버 기사 ID를 사용합니다. 이전 기기의 서버 저장 내용(날짜별 배송, 증빙, 장부)을 다른 기기에서 조회할 수 있습니다.
- 이전 익명 기기 ID 데이터는 삭제하거나 자동 이관하지 않습니다. 기존 사용자는 저장 완료를 확인한 뒤 로그아웃하고 번호와 전용 코드로 다시 연결하세요. 기존 링크 연결은 이전 익명 기기 호환용이며 새 번호 계정 연결에는 사용하지 않습니다.
- 관리자 화면에서 **배송 완료 사진**을 열면 선택한 배송일에 완료 처리된 배송 사진을 봅니다. 영수증은 제외됩니다. 기사별 선택, 그리드 크기 조절, 사진 확대/축소, 다운로드가 가능합니다.
