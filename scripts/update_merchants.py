#!/usr/bin/env python3
"""부산 가족사랑카드 참여업체 자료 업데이트.

공공데이터포털 공식 오픈API(부산광역시_가족사랑카드 참여업체 현황)에서 전체 목록을 받아
data/merchants.json 과 비교한 뒤 바뀐 것만 반영합니다.

  - 목록에서 사라진 업체(폐업·참여 종료) → 뺌
  - 새로 생긴 업체 → 주소를 좌표로 바꿔 넣음(카카오 키가 없으면 좌표 없이 목록에만 표시)
  - 주소가 바뀐 업체 → 좌표를 다시 찾음
  - 혜택·전화번호 등 글자만 바뀐 업체 → 글자만 고침

환경 변수
  DATA_GO_KR_KEY   공공데이터포털 인증키(필수). 일반 인증키(Decoding) 또는 Encoding 둘 다 됨
  KAKAO_REST_KEY   카카오 REST API 키(선택). 있으면 새 업체 좌표를 찾음

사용 예
  python3 scripts/update_merchants.py --dry-run      # 무엇이 바뀌는지 보기만
  python3 scripts/update_merchants.py                # 실제로 파일 고치기
  python3 scripts/update_merchants.py --from-file raw.json --dry-run   # 받아 둔 API 응답으로 시험

표준 라이브러리만 씁니다(설치할 것 없음).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "merchants.json"
API_URL = "https://apis.data.go.kr/6260000/BusanFmlyLvcrInfoService/getFmlyLvcrInfo"
KAKAO_ADDR = "https://dapi.kakao.com/v2/local/search/address.json"
KAKAO_KEYWORD = "https://dapi.kakao.com/v2/local/search/keyword.json"
PAGE_SIZE = 1000
UA = "busan-familycard-map-updater/1.0"

# 업종 코드 ↔ 이름 (부산시 참여업체 사이트 기준)
CATEGORIES = {
    "01": "금융기관", "02": "문화시설", "03": "체육시설", "04": "유치원", "05": "어린이집",
    "06": "학원", "07": "요식업등", "09": "병의원", "10": "한의원", "11": "이미용업",
    "12": "세탁, 목욕업", "13": "자동차", "14": "사진관", "15": "유통업체", "16": "안경",
    "17": "기타", "18": "여행업", "19": "숙박업",
}
CATEGORY_BY_NAME = {v: k for k, v in CATEGORIES.items()}

# 안전장치: 받은 목록이 지금보다 너무 적거나, 너무 많이 바뀌면 멈춤(API 오류로 자료가 지워지는 것 방지)
MIN_RATIO = 0.7      # 받은 업체 수가 지금의 70% 미만이면 중단
MAX_REMOVED = 0.3    # 지금 업체의 30% 넘게 빠지면 중단(--force 로 무시)

BUSAN_BOX = (34.85, 35.45, 128.70, 129.35)  # 위도 최소·최대, 경도 최소·최대


def log(msg: str) -> None:
    print(msg, flush=True)


# ───────────────────────── 받기 ─────────────────────────
def http_json(url: str, headers: dict | None = None, retries: int = 5) -> object:
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, **(headers or {})})
            with urllib.request.urlopen(req, timeout=90) as r:
                body = r.read().decode("utf-8", errors="replace")
            try:
                return json.loads(body)
            except json.JSONDecodeError:
                # 키 오류 등은 XML로 옴
                raise RuntimeError(f"JSON이 아닌 응답: {body[:300]}")
        except (urllib.error.URLError, TimeoutError, RuntimeError) as e:
            last = e
            if isinstance(e, RuntimeError) and "SERVICE_KEY" in str(e):
                break
            log(f"  다시 시도 {i + 1}/{retries}: {e}")
            time.sleep(10 * (i + 1))
    raise RuntimeError(f"요청 실패: {last}")


def find_items(obj) -> list[dict]:
    """응답 모양이 조금 달라도 업체 항목 목록을 찾아냄."""
    if isinstance(obj, list):
        if obj and all(isinstance(x, dict) for x in obj) and any("cpCompname" in x for x in obj):
            return obj
        for x in obj:
            r = find_items(x)
            if r:
                return r
    elif isinstance(obj, dict):
        if "cpCompname" in obj:
            return [obj]
        for v in obj.values():
            r = find_items(v)
            if r:
                return r
    return []


def find_key(obj, key):
    if isinstance(obj, dict):
        if key in obj:
            return obj[key]
        for v in obj.values():
            r = find_key(v, key)
            if r is not None:
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = find_key(v, key)
            if r is not None:
                return r
    return None


def fetch_all(service_key: str) -> list[dict]:
    key = service_key.strip()
    key_q = key if "%" in key else urllib.parse.quote(key, safe="")
    items: list[dict] = []
    page, total = 1, None
    while True:
        q = urllib.parse.urlencode({"pageNo": page, "numOfRows": PAGE_SIZE, "resultType": "json"})
        data = http_json(f"{API_URL}?serviceKey={key_q}&{q}")
        code = find_key(data, "resultCode") or find_key(data, "code")
        if code not in (None, "00", "0", 0):
            msg = find_key(data, "resultMsg") or find_key(data, "message")
            raise RuntimeError(f"API 오류 {code}: {msg}")
        batch = find_items(data)
        if total is None:
            t = find_key(data, "totalCount")
            total = int(t) if t not in (None, "") else None
        items.extend(batch)
        log(f"  {page}쪽: {len(batch)}건 (누적 {len(items)}/{total if total is not None else '?'})")
        if not batch or len(batch) < PAGE_SIZE or (total is not None and len(items) >= total):
            break
        page += 1
        time.sleep(0.3)
    return items


# ───────────────────────── 정리 ─────────────────────────
def s(v) -> str:
    return re.sub(r"\s+", " ", str(v or "")).strip()


def text(v) -> str:
    """여러 줄 글: API의 줄바꿈 표시(!R!!N!)를 진짜 줄바꿈으로, 줄마다 공백 정리."""
    t = str(v or "").replace("!R!!N!", "\n").replace("!R!", "\n").replace("!N!", "\n")
    t = t.replace("\r\n", "\n").replace("\r", "\n")
    return "\n".join(x for x in (s(line) for line in t.split("\n")) if x)


def url_key(u: str) -> str:
    """홈페이지 비교용: 'https://www.a.com/' 와 'a.com' 을 같게 본다."""
    return re.sub(r"^(https?:)?/*(www\.)?", "", s(u).lower()).rstrip("/")


EMPTY_HOME = {"", "-", "없음", "http://", "https://", "x", "none"}


def clean_address(addr: str) -> str:
    """'부산광역시 남구 용호로 42 (용호동) 2층' → '부산광역시 남구 용호로 42'"""
    a = re.sub(r"\(.*?\)", " ", addr)
    a = s(a)
    m = re.match(r"^(.*?(?:로|길)\s*\d+(?:-\d+)?)", a)
    if m:
        return s(m.group(1))
    m = re.match(r"^(.*?(?:동|리|가)\s*(?:산\s*)?\d+(?:-\d+)?)", a)
    if m:
        return s(m.group(1))
    return a


def norm(t: str) -> str:
    t = (t or "").replace("(주)", "").replace("㈜", "").replace("주식회사", "")
    return re.sub(r"[\s()\[\]·.,\-_/]", "", t).lower()


def category_of(raw: str) -> tuple[str, str]:
    raw = s(raw)
    if raw in CATEGORIES:
        return raw, CATEGORIES[raw]
    if raw.zfill(2) in CATEGORIES:
        return raw.zfill(2), CATEGORIES[raw.zfill(2)]
    if raw in CATEGORY_BY_NAME:
        return CATEGORY_BY_NAME[raw], raw
    return "17", raw or "기타"


def to_record(it: dict) -> dict | None:
    if s(it.get("cpState")).upper() == "N" or s(it.get("cpWebflag")).upper() == "N":
        return None  # 사용 중지·미승인
    name = s(it.get("cpCompname"))
    if not name:
        return None
    addr = s(it.get("cpAddr"))
    code, cat = category_of(it.get("cpClass"))
    home = s(it.get("cpHome"))
    if home.lower() in EMPTY_HOME:
        home = ""
    elif re.match(r"^https?:/?(?!/)", home, re.I):
        home = re.sub(r"^(https?):/*", r"\1://", home, flags=re.I)  # 'https:blog...' 고치기
    return {
        "name": name,
        "district": s(it.get("cpHgu")),
        "category_code": code,
        "category": cat,
        "address": addr,
        "clean_address": clean_address(addr),
        "phone": s(it.get("cpTel")),
        "benefit": text(it.get("cpWoo")),
        "homepage": home,
    }


# ───────────────────────── 좌표 ─────────────────────────
def in_busan(lat: float, lng: float) -> bool:
    a, b, c, d = BUSAN_BOX
    return a <= lat <= b and c <= lng <= d


def geocode(rec: dict, kakao_key: str | None) -> tuple[float | None, float | None, str | None]:
    if not kakao_key:
        return None, None, None
    h = {"Authorization": f"KakaoAK {kakao_key}"}
    tries = [
        (KAKAO_ADDR, rec["clean_address"], "kakao_address"),
        (KAKAO_ADDR, rec["address"], "kakao_address"),
        (KAKAO_KEYWORD, f"부산 {rec['district']} {rec['name']}", "kakao_keyword"),
    ]
    for url, query, kind in tries:
        if not query:
            continue
        try:
            data = http_json(f"{url}?{urllib.parse.urlencode({'query': query, 'size': 1})}", h, retries=2)
        except RuntimeError as e:
            log(f"    좌표 찾기 오류({rec['name']}): {e}")
            continue
        docs = data.get("documents") or [] if isinstance(data, dict) else []
        if docs:
            lat, lng = float(docs[0]["y"]), float(docs[0]["x"])
            if in_busan(lat, lng):
                return round(lat, 6), round(lng, 6), kind
        time.sleep(0.1)
    return None, None, None


# ───────────────────────── 비교 ─────────────────────────
TEXT_FIELDS = ("district", "category_code", "category", "address", "phone", "benefit", "homepage")


def keep_old_when_same(m: dict, r: dict) -> dict:
    """API 쪽 값이 비었거나 표기만 다르면 지금 자료의 값을 그대로 둔다.
    (API는 휴대폰 번호를 빈칸으로 주고, 줄바꿈·홈페이지 표기가 들쭉날쭉함)"""
    r = dict(r)
    for f in ("phone", "benefit", "homepage"):
        old, new = s(m.get(f)), s(r[f])
        if old and not new:
            r[f] = m[f]
        elif old.lower() == new.lower():
            r[f] = m[f]  # 같거나 영어 대소문자만 다름(API는 500ml → 500ML)
    if s(m.get("address")).lower() == s(r["address"]).lower():
        r["address"] = m["address"]
    if url_key(m.get("homepage", "")) == url_key(r["homepage"]):
        r["homepage"] = m.get("homepage", "")
    return r


def merge(old: list[dict], new: list[dict], kakao_key: str | None):
    by_addr: dict[str, list[dict]] = {}
    by_dist: dict[str, list[dict]] = {}
    for m in old:
        # 전체 주소, 정리한 주소 둘 다로 찾을 수 있게
        for addr in {norm(m["address"]), norm(clean_address(m["address"]))}:
            by_addr.setdefault(norm(m["name"]) + "|" + addr, []).append(m)
        by_dist.setdefault(norm(m["name"]) + "|" + m["district"], []).append(m)
    used: set[int] = set()
    next_id = max((m["id"] for m in old), default=0) + 1
    out, added, moved, edited = [], [], [], []

    def take(cands):
        for m in cands or []:
            if m["id"] not in used:
                used.add(m["id"])
                return m
        return None

    pending = []
    for r in new:
        nm = norm(r["name"]) + "|"
        m = take(by_addr.get(nm + norm(r["address"]))) or take(by_addr.get(nm + norm(r["clean_address"])))
        if m:
            r = keep_old_when_same(m, r)
            changed = [f for f in TEXT_FIELDS if s(m.get(f)) != s(r[f])]
            rec = {**m, **r}
            if s(m.get("address")) == s(r["address"]) and m.get("clean_address"):
                rec["clean_address"] = m["clean_address"]  # 주소가 그대로면 예전 값 유지
            if changed:
                edited.append((rec, changed))
            out.append(rec)
        else:
            pending.append(r)

    # 이름·구는 같고 주소만 다른 경우(이전) — 남은 후보가 하나일 때만 같은 업체로 봄
    for r in pending:
        cands = [m for m in by_dist.get(norm(r["name"]) + "|" + r["district"], []) if m["id"] not in used]
        if len(cands) == 1:
            m = cands[0]
            used.add(m["id"])
            r = keep_old_when_same(m, r)
            lat, lng, kind = geocode(r, kakao_key)
            rec = {**m, **r, "lat": lat, "lng": lng, "geocode_type": kind, "geocode_score": None}
            if lat is None and kakao_key is None:
                # 키가 없으면 예전 좌표라도 유지(주소가 조금만 바뀐 경우가 많음)
                rec.update(lat=m.get("lat"), lng=m.get("lng"), geocode_type=m.get("geocode_type"), geocode_score=m.get("geocode_score"))
            moved.append((rec, m["address"]))
            out.append(rec)
        else:
            lat, lng, kind = geocode(r, kakao_key)
            rec = {"id": next_id, **r, "lat": lat, "lng": lng, "geocode_type": kind, "geocode_score": None}
            next_id += 1
            added.append(rec)
            out.append(rec)

    removed = [m for m in old if m["id"] not in used]
    return out, added, removed, moved, edited


def today_kst() -> str:
    return dt.datetime.now(dt.timezone(dt.timedelta(hours=9))).date().isoformat()


def build_meta(old_meta: dict, ms: list[dict]) -> dict:
    meta = dict(old_meta)
    today = today_kst()
    meta.update(
        source_url="https://www.data.go.kr/data/15034075/openapi.do",
        updated_at=today,
        checked_at=today,
        total_count=len(ms),
        geocoded_count=sum(1 for m in ms if m.get("lat") is not None),
        point_address_count=sum(1 for m in ms if m.get("geocode_type") == "PointAddress"),
        districts=dict(Counter(m["district"] for m in ms).most_common()),
        categories=dict(Counter(m["category"] for m in ms).most_common()),
    )
    return meta


def summary(added, removed, moved, edited, no_geo) -> str:
    lines = [f"## 참여업체 자료 업데이트",
             f"- 새 업체 **{len(added)}곳**, 빠진 업체 **{len(removed)}곳**, 주소 바뀜 **{len(moved)}곳**, 내용 바뀜 **{len(edited)}곳**"]
    if no_geo:
        lines.append(f"- 좌표를 못 찾아 목록에만 나오는 새 업체: {len(no_geo)}곳")

    def sect(title, rows, limit=50):
        if not rows:
            return
        lines.append(f"\n### {title}")
        for r in rows[:limit]:
            lines.append(f"- {r}")
        if len(rows) > limit:
            lines.append(f"- … 외 {len(rows) - limit}곳")

    sect("새 업체", [f"{m['name']} ({m['district']} · {m['category']})" for m in added])
    sect("빠진 업체", [f"{m['name']} ({m['district']} · {m['category']})" for m in removed])
    sect("주소 바뀜", [f"{m['name']}: {old} → {m['address']}" for m, old in moved])
    sect("내용 바뀜", [f"{m['name']} ({', '.join(f)})" for m, f in edited])
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="부산 가족사랑카드 참여업체 자료 업데이트")
    ap.add_argument("--dry-run", action="store_true", help="파일은 고치지 않고 바뀔 내용만 보여 줌")
    ap.add_argument("--from-file", help="API 대신 저장해 둔 응답(JSON)으로 시험")
    ap.add_argument("--save-raw", help="받은 API 응답 항목을 이 파일로 저장")
    ap.add_argument("--force", action="store_true", help="안전장치(너무 많이 빠짐)를 무시")
    ap.add_argument("--data", default=str(DATA), help="고칠 자료 파일(기본: data/merchants.json)")
    a = ap.parse_args()
    data_path = Path(a.data)

    current = json.loads(data_path.read_text(encoding="utf-8"))
    old = current["merchants"]

    if a.from_file:
        raw = find_items(json.loads(Path(a.from_file).read_text(encoding="utf-8")))
        log(f"파일에서 {len(raw)}건 읽음")
    else:
        key = os.environ.get("DATA_GO_KR_KEY", "")
        if not key:
            log("DATA_GO_KR_KEY(공공데이터포털 인증키)가 없습니다. README의 '자동 업데이트' 설명을 보세요.")
            return 2
        log("공공데이터포털에서 목록 받는 중…")
        raw = fetch_all(key)
    if a.save_raw:
        Path(a.save_raw).write_text(json.dumps(raw, ensure_ascii=False, indent=1), encoding="utf-8")

    new = [r for r in (to_record(it) for it in raw) if r]
    log(f"받은 항목 {len(raw)}건 → 사용 중인 업체 {len(new)}곳 (지금 자료 {len(old)}곳)")
    if len(new) < len(old) * MIN_RATIO:
        log(f"받은 업체가 너무 적어 중단합니다({len(new)} < {len(old)}의 {int(MIN_RATIO*100)}%). API 상태를 확인하세요.")
        return 3

    kakao = os.environ.get("KAKAO_REST_KEY") or None
    if not kakao:
        log("KAKAO_REST_KEY가 없어 새 업체는 좌표 없이(목록에만) 넣습니다.")
    merged, added, removed, moved, edited = merge(old, new, kakao)
    # 예전에 좌표 없이 들어온 업체도, 카카오 키가 생기면 다시 찾아 본다
    filled = 0
    if kakao:
        added_ids = {m["id"] for m in added}
        retry = [m for m in merged if m.get("lat") is None and m["id"] not in added_ids]
        if retry:
            log(f"좌표 없는 기존 업체 {len(retry)}곳 위치 찾는 중…")
        for m in retry:
            lat, lng, kind = geocode(m, kakao)
            if lat is not None:
                m.update(lat=lat, lng=lng, geocode_type=kind, geocode_score=None)
                filled += 1
    no_geo = [m for m in added if m.get("lat") is None]
    text = summary(added, removed, moved, edited, no_geo)
    if filled:
        text += f"\n\n- 좌표 없던 기존 업체 중 **{filled}곳** 위치를 찾아 지도에 추가"
    log("\n" + text)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as f:
            f.write(text + "\n")

    if len(removed) > len(old) * MAX_REMOVED and not a.force:
        log(f"\n빠지는 업체가 너무 많아({len(removed)}곳) 저장하지 않았습니다. 확인 후 --force 로 다시 실행하세요.")
        return 4
    if a.dry_run:
        log("\n--dry-run: 파일은 고치지 않았습니다.")
        return 0
    if not (added or removed or moved or edited or filled):
        # 바뀐 업체는 없어도 '확인한 날짜'만 남겨 앱에서 자동 업데이트가 돌았는지 보이게 함
        if current.get("meta", {}).get("checked_at") != today_kst():
            current.setdefault("meta", {})["checked_at"] = today_kst()
            data_path.write_text(json.dumps(current, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            log("\n바뀐 업체가 없어 확인 날짜만 기록했습니다.")
        else:
            log("\n바뀐 내용이 없어 파일을 그대로 둡니다.")
        return 0

    out = {"meta": build_meta(current.get("meta", {}), merged), "merchants": merged}
    data_path.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    log(f"\n{data_path.name} 저장 완료 ({len(merged)}곳)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
