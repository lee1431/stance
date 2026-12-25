"""DDSM driver API: exact waybill lookup and per-account/per-day work sync."""
from __future__ import annotations

import calendar
import hashlib
import io
import math
import unicodedata
from collections import defaultdict
import json
import re
import sqlite3
import time
from contextlib import closing
from datetime import date as date_type, datetime, timedelta, timezone

from flask import jsonify, request, send_file
from PIL import Image, ImageOps, UnidentifiedImageError


def valid_date(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return False
    try:
        return date_type.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def ledger_recent_cutoff(day):
    """Three calendar months back, clamped at the end of shorter months."""
    current = date_type.fromisoformat(day)
    index = current.year * 12 + current.month - 1 - 3
    year, month = divmod(index, 12)
    if year < 1:
        return "0000-00-00"
    month += 1
    return date_type(year, month, min(current.day, calendar.monthrange(year, month)[1])).isoformat()


def frequent_name(value):
    """Normalize common corporation markers without dropping branch names."""
    text = unicodedata.normalize("NFKC", str(value or "")).casefold()
    text = re.sub(r"주식회사|유한회사|\(주\)|\(유\)", "", text)
    return re.sub(r"[\W_]+", "", text)


def frequent_initials(value):
    # Only full Hangul names of six or more syllables may match by initials.
    if len(value) < 6 or not all("가" <= char <= "힣" for char in value):
        return ""
    letters = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"
    return "".join(letters[(ord(char) - 0xAC00) // 588] for char in value)


def frequent_point(stop):
    lat, lng = stop.get("lat"), stop.get("lng")
    if (type(lat) in (int, float) and type(lng) in (int, float)
            and math.isfinite(lat) and math.isfinite(lng)
            and abs(lat) <= 90 and abs(lng) <= 180 and (lat or lng)):
        return (lat, lng)
    return None


def frequent_distance(a, b):
    if a is None or b is None:
        return math.inf
    # Haversine: compare stored delivery points in metres.
    dlat, dlng = math.radians(b[0]-a[0]), math.radians(b[1]-a[1])
    h = math.sin(dlat/2)**2 + math.cos(math.radians(a[0]))*math.cos(math.radians(b[0]))*math.sin(dlng/2)**2
    return 12742000 * math.asin(min(1, math.sqrt(h)))


def frequent_companies(db, uid, cutoff, day, companies):
    """Read-only suggestions from this driver's verified completed COD shipments."""
    from admin import compact, cod_flag, name_only_source

    groups = []
    names, initials = defaultdict(set), defaultdict(set)
    days = db.execute("""SELECT delivery_date, day_json FROM ddsm_driver_days
        WHERE user_id=? AND delivery_date>? AND delivery_date<=?
        ORDER BY delivery_date DESC""", (uid, cutoff, day))
    for row in days:
        date = row["delivery_date"]
        data = json.loads(row["day_json"])
        completed = [s for r in data.get("rounds", []) for s in r.get("stops", [])
                     if s.get("status") == "done"]
        if not completed:
            continue
        # Source records are center-local; a COD flag must be positively verified.
        source = defaultdict(list)
        for record in db.execute("""SELECT waybill,business_name,source_address,cod_amount
                FROM admin_deliveries WHERE delivery_date=?""", (date,)):
            master = re.sub(r"[\s-]", "", record["waybill"] or "")
            if re.fullmatch(r"[0-9]{13}", master):
                source[master].append(record)
        seen = set()
        for stop in completed:
            master = re.sub(r"[\s-]", "", stop.get("waybill", ""))
            if not re.fullmatch(r"[0-9]{13}(?:[0-9]{3})?", master):
                continue
            master = master[:13]
            # Avoid guessing when original rows disagree or a manual stop has no source.
            records = source.get(master, [])
            if master in seen or len(records) != 1:
                continue
            record = records[0]
            if (cod_flag(record["cod_amount"]) != "착불"
                    or not compact(stop.get("recipient"))
                    or compact(stop.get("recipient")) != compact(record["business_name"])):
                continue
            name = record["business_name"].strip()
            key = frequent_name(name)
            if not key:
                continue
            seen.add(master)
            address = str(stop.get("address") or record["source_address"] or "").strip()
            if name_only_source(name, address):
                address = ""
            address_key = compact(address)
            point = frequent_point(stop)
            initial = frequent_initials(key)
            options = names[key] | (initials[initial] if initial else set())
            matches = []
            for index in sorted(options):
                group = groups[index]
                same_name = key in group["keys"]
                same_address = bool(address_key and address_key == group["address_key"])
                near = frequent_distance(point, group["point"]) <= 25
                conflicting = bool(address_key and group["address_key"] and not same_address)
                conflicting |= bool(point is not None and group["point"] is not None and not near)
                # Never merge similarly named neighbors from initials alone.
                # Exact names may match without location, but not known different sites.
                if (same_name and (same_address or near or not conflicting)) or (
                        initial and (same_address or near)):
                    matches.append(index)
            if len(matches) == 1:
                index = matches[0]
                group = groups[index]
                group["keys"].add(key)
                group["dates"].add(date)
                group["aliases"].add(name)
                if not group["address"] and address:
                    group["address"], group["address_key"] = address, address_key
                if group["point"] is None and point is not None:
                    group["point"] = point
            else:
                # Multiple possible groups: do not merge them or assign an ambiguous visit.
                if matches:
                    continue
                index = len(groups)
                group = dict(name=name, keys={key}, aliases={name}, address=address,
                             address_key=address_key, point=point, dates={date})
                groups.append(group)
            names[key].add(index)
            if initial:
                initials[initial].add(index)

    by_key = defaultdict(list)
    for company in companies:
        by_key[frequent_name(company["name"])].append(company)
    result = []
    for group in groups:
        if len(group["dates"]) < 3:
            continue
        # Match a manually registered ledger only if there is a unique name and site.
        candidates = {c["id"]: c for key in group["keys"] if len(names[key]) == 1
                      for c in by_key[key]}
        linked = next(iter(candidates.values())) if len(candidates) == 1 else None
        name = group["name"]
        if not linked and len(names[frequent_name(name)]) > 1:
            # Distinguish branches, even though the existing ledger uses names as identifiers.
            site = group["address"] or (", ".join(f"{v:.5f}" for v in group["point"]) if group["point"] else "")
            if not site:
                continue
            name = name[:45] + " · " + site[:52]
            site_names = {alias[:45] + " · " + site[:52] for alias in group["aliases"]}
            exact = [c for c in companies if c["name"] in site_names]
            linked = exact[0] if len(exact) == 1 else None
        elif len(candidates) > 1:
            # Existing accounting aliases need manual review; never select an arbitrary ledger.
            linked = next((c for c in candidates.values() if c["name"] == name), None)
        result.append(dict(name=linked["name"] if linked else name[:100],
                           company_id=linked["id"] if linked else None,
                           address=group["address"], aliases=sorted(group["aliases"]),
                           visit_count=len(group["dates"]), last_visit_date=max(group["dates"])))
    return sorted(result, key=lambda r: (-r["visit_count"], r["name"], r["address"]))


def delivery_today():
    return datetime.now(timezone(timedelta(hours=9))).date().isoformat()


def empty_day():
    return {"selected": 1, "rounds": [{"no": 1, "stops": []}]}


def normalize_day(value):
    if not isinstance(value, dict):
        raise ValueError("배송 작업 데이터 형식 오류")
    raw_rounds = value.get("rounds")
    if not isinstance(raw_rounds, list) or not 1 <= len(raw_rounds) <= 100:
        raise ValueError("회차는 1~100개여야 합니다.")
    rounds, round_numbers, total = [], set(), 0
    for raw_round in raw_rounds:
        if not isinstance(raw_round, dict):
            raise ValueError("회차 형식 오류")
        number = raw_round.get("no")
        if type(number) is not int or number < 1 or number > 100 or number in round_numbers:
            raise ValueError("회차 번호 오류 또는 중복")
        round_numbers.add(number)
        raw_stops = raw_round.get("stops")
        if not isinstance(raw_stops, list) or len(raw_stops) > 5000:
            raise ValueError("배송지 목록 형식 오류")
        total += len(raw_stops)
        if total > 5000:
            raise ValueError("배송지 하루 최대 5,000건")
        stops, seen_ids, seen_waybills = [], set(), set()
        for item in raw_stops:
            if not isinstance(item, dict):
                raise ValueError("배송지 형식 오류")
            uid = item.get("id")
            waybill = item.get("waybill")
            if not isinstance(uid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", uid):
                raise ValueError("배송지 ID 오류")
            if not isinstance(waybill, str) or not 4 <= len(waybill) <= 100 or re.search(r"[\x00-\x1f<>]", waybill):
                raise ValueError("운송장번호 오류")
            if uid in seen_ids or waybill in seen_waybills:
                raise ValueError("동일 회차에 중복 배송지가 있습니다.")
            seen_ids.add(uid)
            seen_waybills.add(waybill)
            stop = {"id": uid, "waybill": waybill}
            for key, limit in (("recipient", 100), ("address", 250), ("phone", 25),
                               ("memo", 500), ("createdAt", 80)):
                raw = item.get(key, "")
                if not isinstance(raw, str):
                    raise ValueError("배송지 문자 필드 오류")
                stop[key] = raw[:limit]
            stop["status"] = "done" if item.get("status") == "done" else "pending"
            items = item.get("scannedItems", [])
            if not isinstance(items, list) or len(items) > 999:
                raise ValueError("스캔 물품 목록 오류")
            if any(not isinstance(v, str) or not re.fullmatch(r"\d{3}", v) for v in items):
                raise ValueError("물품번호 형식 오류")
            stop["scannedItems"] = list(dict.fromkeys(items))
            lat, lng = item.get("lat"), item.get("lng")
            if lat is not None or lng is not None:
                if (type(lat) not in (int, float) or type(lng) not in (int, float)
                        or not -90 <= lat <= 90 or not -180 <= lng <= 180):
                    raise ValueError("좌표 오류")
                stop["lat"], stop["lng"] = lat, lng
            stops.append(stop)
        rounds.append({"no": number, "stops": stops})
    selected = value.get("selected")
    if type(selected) is not int or selected not in round_numbers:
        selected = rounds[0]["no"]
    return {"selected": selected, "rounds": rounds}



# Server-side road routing; never use a public demo or a client-supplied URL.
def recommend_road_order(distances):
    import math
    n = len(distances)
    if n < 2 or any(not isinstance(row, list) or len(row) != n for row in distances):
        raise ValueError("도로 거리표가 불완전합니다.")

    def edge(a, b):
        v = distances[a][b]
        return v if type(v) in (int, float) and math.isfinite(v) and v >= 0 else math.inf

    def cost(order):
        return sum(edge(a, b) for a, b in zip(order, order[1:]))

    original = list(range(n))
    greedy = [0]
    remaining = set(range(1, n))
    while remaining:
        candidate = min(remaining, key=lambda i: (edge(greedy[-1], i), i))
        greedy.append(candidate)
        remaining.remove(candidate)
    order = min((original, greedy), key=cost)
    best = cost(order)
    # Exact open path with fixed start for small matrices.
    if n <= 11:
        states = {(1, 0): (0, (0,))}
        for mask in range(1, 1 << n, 2):
            for end in range(n):
                state = states.get((mask, end))
                if state is None:
                    continue
                for nxt in range(1, n):
                    if mask & (1 << nxt):
                        continue
                    score = state[0] + edge(end, nxt)
                    key = (mask | (1 << nxt), nxt)
                    if score < states.get(key, (math.inf, ()))[0]:
                        states[key] = (score, state[1] + (nxt,))
        final = min((states.get(((1 << n) - 1, i), (math.inf, ())) for i in range(1, n)), key=lambda x: x[0])
        if final[0] < best:
            best, order = final[0], list(final[1])
    else:
        # Directed 2-opt: one-way roads mean reverse edges have different distances.
        # Evaluate only changed edges using an accumulated reverse cost.
        for _ in range(8):
            improved = False
            for i in range(1, n - 1):
                for j in range(i + 1, n):
                    trial = order[:i] + order[i:j+1][::-1] + order[j+1:]
                    score = cost(trial)
                    if score + 0.01 < best:
                        order, best, improved = trial, score, True
            if not improved:
                break
    if not math.isfinite(best):
        raise ValueError("모든 배송지를 연결하는 자동차 경로를 찾지 못했습니다.")
    baseline = cost(original)
    return order, best, baseline if math.isfinite(baseline) else None


def fetch_osrm(base, service, points, query):
    from urllib.parse import urlsplit
    from urllib.request import urlopen
    parts = urlsplit(base)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("센터 도로 엔진 URL 설정을 확인하세요.")
    if parts.hostname.lower().rstrip(".") in ("router.project-osrm.org", "routing.openstreetmap.de"):
        raise ValueError("공개 시험용 도로 서버는 사용할 수 없습니다.")
    coords = ";".join(f"{p['lng']:.6f},{p['lat']:.6f}" for p in points)
    url = base.rstrip("/") + "/" + service + "/v1/driving/" + coords + "?" + query
    with urlopen(url, timeout=20) as response:
        data = json.loads(response.read(8 * 1024 * 1024 + 1))
    if data.get("code") != "Ok":
        raise ValueError("도로 엔진에서 자동차 경로를 찾지 못했습니다.")
    return data

def install_driver(app, connect, authenticated_user):
    with closing(connect()) as db:
        db.execute("""
            CREATE TABLE IF NOT EXISTS ddsm_driver_days (
                user_id INTEGER NOT NULL REFERENCES users(id),
                delivery_date TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 0,
                day_json TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY(user_id, delivery_date)
            )
        """)
        db.commit()

    @app.get("/ddsm/api/driver/payment-info")
    def driver_payment_info():
        """Only the authenticated driver's own completed stop, in their center."""
        user = authenticated_user()
        if not user:
            return jsonify(ok=False, error="센터 기기 연결이 필요합니다."), 401
        target, stop_id = request.args.get("date", ""), request.args.get("stop_id", "")
        if not valid_date(target) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", stop_id):
            return jsonify(ok=False, error="배송 정보 형식 오류"), 400
        from admin import compact, original_cod_amount, payment_account, cod_flag, sms_templates
        with closing(connect()) as db:
            day = db.execute("SELECT day_json FROM ddsm_driver_days WHERE user_id=? AND delivery_date=?",
                             (user["id"], target)).fetchone()
            matches = [s for r in json.loads(day["day_json"]).get("rounds", []) for s in r.get("stops", [])
                       if s.get("id") == stop_id] if day else []
            if len(matches) != 1 or matches[0].get("status") != "done":
                return jsonify(ok=False, error="완료 배송 기록이 없습니다."), 404
            stop = matches[0]
            waybill = re.sub(r"[\s-]", "", stop.get("waybill", ""))
            amount, recipient_phone = None, ""
            # Shipment identity is date + exact master number, not a customer or
            # ledger lookup. Duplicate/conflicting source rows require manual review.
            if re.fullmatch(r"[0-9]{13}(?:[0-9]{3})?", waybill):
                records = db.execute("""SELECT business_name,cod_amount,raw_json,recipient_phone
                    FROM admin_deliveries WHERE delivery_date=?
                    AND REPLACE(REPLACE(waybill,'-',''),' ','')=? LIMIT 51""",
                    (target, waybill[:13])).fetchall()
                recipient = compact(stop.get("recipient"))
                if (len(records) == 1 and recipient
                        and compact(records[0]["business_name"]) == recipient):
                    if not stop_id.startswith("manual-"):
                        recipient_phone = records[0]["recipient_phone"]
                    if cod_flag(records[0]["cod_amount"]) != "선불":
                        amount = original_cod_amount(records[0]["raw_json"])
            return jsonify(ok=True, account=payment_account(db), cod_amount=amount,
                           recipient_phone=recipient_phone, templates=sms_templates(db))

    @app.get("/ddsm/api/driver/waybill")
    def driver_waybill():
        user = authenticated_user()
        if not user:
            return jsonify(ok=False, error="센터 기기 연결이 필요합니다."), 401
        target = request.args.get("date", "")
        barcode = request.args.get("barcode", "")
        if not valid_date(target) or not isinstance(barcode, str) or len(barcode) > 40:
            return jsonify(ok=False, error="배송일 또는 운송장번호가 올바르지 않습니다."), 400
        if target != delivery_today():
            return jsonify(ok=False, error="오늘 배송만 스캔할 수 있습니다."), 403
        digits = re.sub(r"[\s-]", "", barcode)
        if not re.fullmatch(r"(?:\d{13}|\d{16})", digits):
            return jsonify(ok=False, error="13자리 또는 16자리 운송장번호를 입력하세요."), 400
        master = digits[:13]
        suffix = digits[13:] if len(digits) == 16 else None
        with closing(connect()) as db:
            records = db.execute("""
                SELECT s.waybill, s.business_name, s.source_address,
                       s.recipient_phone, s.cod_amount,
                       d.address AS saved_address, d.lat, d.lng
                FROM admin_deliveries s
                LEFT JOIN destinations d ON d.id=s.destination_id
                WHERE s.delivery_date=?
                  AND REPLACE(REPLACE(s.waybill,'-',''),' ','')=?
                LIMIT 51
            """, (target, master)).fetchall()
        if not records:
            return jsonify(ok=False, error="해당 날짜 원본 데이터에서 운송장을 찾지 못했습니다."), 404
        if len(records) > 50:
            return jsonify(ok=False, error="같은 송장번호가 지나치게 많습니다."), 409
        from admin import name_only_source
        def resolved_address(row):
            return row["saved_address"] or ("" if name_only_source(row["business_name"], row["source_address"]) else row["source_address"])
        identities = {
            (r["business_name"].strip(), resolved_address(r).strip())
            for r in records
        }
        if len(identities) != 1:
            return jsonify(ok=False, error="같은 송장에 다른 수취인·주소가 있습니다. 관리자에게 확인하세요."), 409
        record = records[0]
        from admin import cod_flag
        return jsonify(
            ok=True, date=target, master_waybill=master, item_suffix=suffix,
            waybill=record["waybill"], recipient=record["business_name"],
            address=resolved_address(record),
            phone=record["recipient_phone"], cod=cod_flag(record["cod_amount"]),
            lat=record["lat"], lng=record["lng"],
        )

    @app.post("/ddsm/api/driver/destination")
    def driver_destination():
        """Save a scanned shipment's address/point into the shared destination master."""
        user = authenticated_user()
        if not user:
            return jsonify(ok=False, error="센터 기기 연결이 필요합니다."), 401
        value = request.get_json(silent=True)
        if not isinstance(value, dict) or not valid_date(value.get("date")):
            return jsonify(ok=False, error="배송일이 올바르지 않습니다."), 400
        if value["date"] != delivery_today():
            return jsonify(ok=False, error="이전 배송일은 조회 전용입니다."), 403
        digits = re.sub(r"[\s-]", "", str(value.get("waybill") or ""))
        if not re.fullmatch(r"\d{13}(?:\d{3})?", digits):
            return jsonify(ok=False, error="운송장번호가 올바르지 않습니다."), 400
        master = digits[:13]
        address = value.get("address")
        if not isinstance(address, str) or not address.strip() or len(address) > 250:
            return jsonify(ok=False, error="저장할 주소를 입력하세요."), 400
        address = address.strip()
        lat, lng = value.get("lat"), value.get("lng")
        if lat is not None or lng is not None:
            if (type(lat) not in (int, float) or type(lng) not in (int, float)
                    or not -90 <= lat <= 90 or not -180 <= lng <= 180):
                return jsonify(ok=False, error="좌표를 확인하세요."), 400
        with closing(connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            records = db.execute(
                """SELECT id,business_name,source_address,destination_id FROM admin_deliveries
                   WHERE delivery_date=? AND REPLACE(REPLACE(waybill,'-',''),' ','')=?
                   LIMIT 51""", (value["date"], master)
            ).fetchall()
            if not records or len(records) > 50:
                return jsonify(ok=False, error="당일 원본 운송장을 찾을 수 없습니다."), 404
            # An authenticated driver may update only a destination resolved through
            # the exact scanned waybill; never accept an arbitrary destination ID.
            identities = {(r["business_name"].strip(), r["source_address"].strip()) for r in records}
            if len(identities) != 1:
                return jsonify(ok=False, error="동일 운송장에 서로 다른 배송지가 있습니다."), 409
            name = records[0]["business_name"].strip()
            from admin import compact, destination_id_for
            target_id = destination_id_for(db, name, address)
            if target_id is None:
                return jsonify(ok=False, error="배송지를 특정할 수 없습니다."), 409
            # Avoid moving an existing point when the address changes without a
            # freshly selected map coordinate.
            if lat is not None:
                db.execute(
                    "UPDATE destinations SET lat=?,lng=?,last_seen_at=CURRENT_TIMESTAMP WHERE id=?",
                    (lat, lng, target_id)
                )
            db.execute(
                """UPDATE admin_deliveries SET destination_id=?,updated_at=CURRENT_TIMESTAMP
                   WHERE delivery_date=? AND REPLACE(REPLACE(waybill,'-',''),' ','')=?""",
                (target_id, value["date"], master)
            )
            # Only alias the old spreadsheet address when its value is empty or
            # already equivalent; otherwise an unrelated site could be remapped.
            db.commit()
        return jsonify(ok=True, destination_id=target_id, address=address, lat=lat, lng=lng)

    def ensure_proofs(db):
        db.execute("""CREATE TABLE IF NOT EXISTS ddsm_delivery_proofs (
            user_id INTEGER NOT NULL REFERENCES users(id),
            delivery_date TEXT NOT NULL,
            stop_id TEXT NOT NULL,
            round_no INTEGER NOT NULL,
            waybill TEXT NOT NULL,
            photo_jpeg BLOB NOT NULL,
            completed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY(user_id, delivery_date, stop_id)
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS ddsm_delivery_receipts (
            user_id INTEGER NOT NULL REFERENCES users(id),
            delivery_date TEXT NOT NULL,
            stop_id TEXT NOT NULL,
            photo_jpeg BLOB NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY(user_id, delivery_date, stop_id)
        )""")

    def encode_proof(photo, limit, edge, quality):
        raw = photo.stream.read(limit + 1)
        if not raw or len(raw) > limit:
            raise OverflowError("photo size")
        with Image.open(io.BytesIO(raw)) as source:
            if source.format != "JPEG" or source.width * source.height > 4_000_000:
                raise ValueError("invalid JPEG")
            image = ImageOps.exif_transpose(source).convert("RGB")
            image.thumbnail((edge, edge))
            for q in (quality, 65 if quality > 80 else 50, 45):
                output = io.BytesIO()
                image.save(output, format="JPEG", quality=q, optimize=True)
                if output.tell() <= limit:
                    return output.getvalue()
        raise ValueError("oversize JPEG")

    @app.post("/ddsm/api/driver/delivery-proof")
    def driver_delivery_proof():
        user = authenticated_user()
        if not user:
            return jsonify(ok=False, error="센터 기기 연결이 필요합니다."), 401
        if request.content_length is not None and request.content_length > 1024 * 1024:
            return jsonify(ok=False, error="사진 업로드는 1MB 이하입니다."), 413
        target = request.form.get("date", "")
        stop_id = request.form.get("stop_id", "")
        round_raw = request.form.get("round", "")
        rev_raw = request.form.get("revision", "")
        if (not valid_date(target) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", stop_id)
                or not re.fullmatch(r"[0-9]{1,3}", round_raw)
                or not re.fullmatch(r"[0-9]{1,12}", rev_raw)):
            return jsonify(ok=False, error="배송 정보 형식 오류"), 400
        if target != delivery_today():
            return jsonify(ok=False, error="이전 배송일은 조회 전용입니다."), 403
        round_no, revision = int(round_raw), int(rev_raw)
        photo = request.files.get("photo")
        if not photo:
            return jsonify(ok=False, error="배송 사진이 필요합니다."), 400
        receipt = request.files.get("receipt")
        try:
            jpeg = encode_proof(photo, 300 * 1024, 1280, 75)
            receipt_jpeg = encode_proof(receipt, 600 * 1024, 1920, 85) if receipt is not None else None
        except OverflowError:
            return jsonify(ok=False, error="배송 사진은 300KB, 영수증 사진은 600KB 이하로 압축하세요."), 413
        except (ValueError, OSError, UnidentifiedImageError, Image.DecompressionBombError):
            return jsonify(ok=False, error="유효한 압축 JPEG 사진이 필요합니다."), 400
        with closing(connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            ensure_proofs(db)
            row = db.execute(
                "SELECT revision,day_json FROM ddsm_driver_days WHERE user_id=? AND delivery_date=?",
                (user["id"], target),
            ).fetchone()
            if not row:
                return jsonify(ok=False, error="등록된 배송 작업이 없습니다."), 404
            if row["revision"] != revision:
                return jsonify(ok=False, error="다른 작업이 먼저 저장되었습니다. 동기화 후 다시 시도하세요."), 409
            day = json.loads(row["day_json"])
            matches = [s for r in day["rounds"] if r["no"] == round_no for s in r["stops"] if s["id"] == stop_id]
            if len(matches) != 1:
                return jsonify(ok=False, error="해당 회차에서 배송지를 찾을 수 없습니다."), 404
            stop = matches[0]
            if stop["status"] == "done":
                return jsonify(ok=False, error="이미 배송완료된 건입니다."), 409
            stop["status"] = "done"
            db.execute("""INSERT INTO ddsm_delivery_proofs(user_id, delivery_date, stop_id, round_no, waybill, photo_jpeg)
                VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,delivery_date,stop_id) DO UPDATE SET
                round_no=excluded.round_no,waybill=excluded.waybill,photo_jpeg=excluded.photo_jpeg,
                completed_at=CURRENT_TIMESTAMP""", (user["id"], target, stop_id, round_no, stop["waybill"], jpeg))
            if receipt_jpeg is not None:
                db.execute("""INSERT INTO ddsm_delivery_receipts(user_id, delivery_date, stop_id, photo_jpeg)
                    VALUES(?,?,?,?) ON CONFLICT(user_id,delivery_date,stop_id) DO UPDATE SET
                    photo_jpeg=excluded.photo_jpeg,created_at=CURRENT_TIMESTAMP""",
                    (user["id"], target, stop_id, receipt_jpeg))
            db.execute("UPDATE ddsm_driver_days SET revision=?,day_json=?,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND delivery_date=?",
                       (revision + 1, json.dumps(day, ensure_ascii=False, separators=(",", ":")), user["id"], target))
            db.commit()
        return jsonify(ok=True, date=target, revision=revision + 1, day=day)

    @app.get("/ddsm/api/driver/delivery-proof")
    def driver_get_delivery_proof():
        user = authenticated_user()
        if not user:
            return jsonify(ok=False, error="센터 기기 연결이 필요합니다."), 401
        target, stop_id = request.args.get("date", ""), request.args.get("stop_id", "")
        if not valid_date(target) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", stop_id):
            return jsonify(ok=False, error="배송 정보 형식 오류"), 400
        kind = request.args.get("kind", "delivery")
        if kind not in ("delivery", "receipt"):
            return jsonify(ok=False, error="사진 종류 오류"), 400
        table = "ddsm_delivery_receipts" if kind == "receipt" else "ddsm_delivery_proofs"
        with closing(connect()) as db:
            ensure_proofs(db)
            row = db.execute(f"SELECT photo_jpeg FROM {table} WHERE user_id=? AND delivery_date=? AND stop_id=?",
                             (user["id"], target, stop_id)).fetchone()
        if not row:
            return jsonify(ok=False, error="저장된 영수증 사진이 없습니다." if kind == "receipt" else "저장된 배송 사진이 없습니다."), 404
        response = send_file(io.BytesIO(row["photo_jpeg"]), mimetype="image/jpeg", max_age=0)
        response.headers["Cache-Control"] = "private, no-store"
        return response


    @app.post("/ddsm/api/driver/recommend-route")
    def driver_recommend_route():
        import math
        import os
        user = authenticated_user()
        if not user:
            return jsonify(ok=False, error="센터 기기 연결이 필요합니다."), 401
        base = os.environ.get("DDSM_OSRM_URL", "").strip()
        if not base:
            return jsonify(ok=False, error="센터에 도로 경로 엔진이 아직 설정되지 않았습니다."), 503
        if request.content_length is not None and request.content_length > 32768:
            return jsonify(ok=False, error="도로 경로 요청 크기 초과"), 413
        value = request.get_json(silent=True)
        points = value.get("points") if isinstance(value, dict) else None
        if not isinstance(points, list) or not 2 <= len(points) <= 100:
            return jsonify(ok=False, error="출발점 포함 2~100개 좌표가 필요합니다."), 400
        if any(not isinstance(p, dict) or any(type(p.get(k)) not in (int, float) or not math.isfinite(p[k]) or abs(p[k]) > bound for k, bound in (("lat", 90), ("lng", 180))) for p in points):
            return jsonify(ok=False, error="유효하지 않은 좌표입니다."), 400
        # Only numeric coordinates leave the DDSM server. No names or waybills.
        points = [{"lat": p["lat"], "lng": p["lng"]} for p in points]
        try:
            table = fetch_osrm(base, "table", points, "annotations=distance")
            matrix = table.get("distances")
            if not isinstance(matrix, list) or len(matrix) != len(points):
                raise ValueError("도로 거리표가 불완전합니다.")
            order, meters, original = recommend_road_order(matrix)
            route = fetch_osrm(base, "route", [points[i] for i in order], "overview=full&geometries=geojson&steps=false")
            candidate = route.get("routes", [{}])[0]
            path = candidate.get("geometry", {}).get("coordinates")
            if not isinstance(path, list) or len(path) < 2 or any(not isinstance(p, list) or len(p) < 2 or any(type(v) not in (int, float) or not math.isfinite(v) for v in p[:2]) or abs(p[0]) > 180 or abs(p[1]) > 90 for p in path):
                raise ValueError("도로 경로 선을 확인할 수 없습니다.")
            return jsonify(ok=True, order=order, meters=meters, original_meters=original,
                           path=[{"lat": p[1], "lng": p[0]} for p in path])
        except ValueError as error:
            return jsonify(ok=False, error=str(error)), 422
        except Exception:
            return jsonify(ok=False, error="센터 도로 경로 엔진에 연결하지 못했습니다."), 502

    @app.route("/ddsm/api/driver/work-day", methods=["GET", "PUT"])
    def driver_work_day():
        user = authenticated_user()
        if not user:
            return jsonify(ok=False, error="센터 기기 연결이 필요합니다."), 401
        if request.method == "GET":
            target = request.args.get("date", "")
            if not valid_date(target):
                return jsonify(ok=False, error="배송일 형식 오류"), 400
            with closing(connect()) as db:
                row = db.execute(
                    "SELECT revision,day_json,updated_at FROM ddsm_driver_days WHERE user_id=? AND delivery_date=?",
                    (user["id"], target),
                ).fetchone()
            return jsonify(
                ok=True, date=target, revision=row["revision"] if row else 0,
                driver_phone=user.get("phone") if user.get("phone", "").isdigit() else None,
                day=json.loads(row["day_json"]) if row else empty_day(),
                updated_at=row["updated_at"] if row else None,
            )
        if request.content_length is not None and request.content_length > 3 * 1024 * 1024:
            return jsonify(ok=False, error="작업 데이터는 3MB 이하여야 합니다."), 413
        value = request.get_json(silent=True)
        if not isinstance(value, dict) or not valid_date(value.get("date")):
            return jsonify(ok=False, error="배송일 형식 오류"), 400
        if value["date"] != delivery_today():
            return jsonify(ok=False, error="이전 배송일은 조회 전용입니다."), 403
        revision = value.get("revision")
        if type(revision) is not int or revision < 0:
            return jsonify(ok=False, error="작업 버전 오류"), 400
        try:
            parsed = normalize_day(value.get("day"))
        except ValueError as error:
            return jsonify(ok=False, error=str(error)), 400
        payload = json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
        if len(payload.encode("utf-8")) > 2 * 1024 * 1024:
            return jsonify(ok=False, error="작업 데이터는 2MB 이하여야 합니다."), 413
        target = value["date"]
        with closing(connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT revision,day_json FROM ddsm_driver_days WHERE user_id=? AND delivery_date=?",
                (user["id"], target),
            ).fetchone()
            current = row["revision"] if row else 0
            if current != revision:
                db.rollback()
                return jsonify(
                    ok=False, error="다른 기기에서 먼저 수정한 기록이 있습니다.",
                    date=target, revision=current,
                    day=json.loads(row["day_json"]) if row else empty_day(),
                ), 409
            db.execute("""
                INSERT INTO ddsm_driver_days(user_id,delivery_date,revision,day_json)
                VALUES(?,?,?,?)
                ON CONFLICT(user_id,delivery_date) DO UPDATE SET
                    revision=excluded.revision,
                    day_json=excluded.day_json,
                    updated_at=CURRENT_TIMESTAMP
            """, (user["id"], target, current + 1, payload))
            db.commit()
        return jsonify(ok=True, date=target, revision=current + 1, day=parsed)

    def ensure_ledger(db):
        db.execute("""CREATE TABLE IF NOT EXISTS ddsm_ledger_companies (
            user_id INTEGER NOT NULL REFERENCES users(id), id INTEGER PRIMARY KEY,
            name TEXT NOT NULL COLLATE NOCASE, UNIQUE(user_id,name), UNIQUE(user_id,id))""")
        db.execute("""CREATE TABLE IF NOT EXISTS ddsm_ledger_entries (
            user_id INTEGER NOT NULL, id TEXT NOT NULL, company_id INTEGER NOT NULL,
            entry_date TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('charge','cash','transfer')),
            amount INTEGER NOT NULL CHECK(amount BETWEEN 1 AND 1000000000), memo TEXT NOT NULL,
            stop_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            voided_at TEXT, void_reason TEXT,
            PRIMARY KEY(user_id,id),
            FOREIGN KEY(user_id,company_id) REFERENCES ddsm_ledger_companies(user_id,id))""")
        db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS ddsm_ledger_stop_charge
            ON ddsm_ledger_entries(user_id,entry_date,stop_id)
            WHERE kind='charge' AND stop_id IS NOT NULL AND voided_at IS NULL""")
        db.execute("""CREATE INDEX IF NOT EXISTS ddsm_ledger_entries_date
            ON ddsm_ledger_entries(user_id,company_id,entry_date)""")

    @app.route("/ddsm/api/driver/ledger", methods=["GET", "POST"])
    def driver_ledger():
        user = authenticated_user()
        if not user:
            return jsonify(ok=False, error="센터 기기 연결이 필요합니다."), 401
        uid = user["id"]
        with closing(connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            ensure_ledger(db)
            ensure_proofs(db)
            if request.method == "GET":
                day = request.args.get("date", "")
                if not valid_date(day):
                    return jsonify(ok=False, error="날짜 형식 오류"), 400
                month = day[:7]
                cutoff = ledger_recent_cutoff(day)
                companies = [dict(r) for r in db.execute("""
                    SELECT c.id,c.name,
                    MAX(CASE WHEN e.entry_date <= ? THEN e.entry_date END) AS last_record_date,
                    COALESCE(SUM(CASE WHEN e.entry_date > ? AND e.entry_date <= ? THEN 1 ELSE 0 END),0) AS recent_count,
                    COALESCE(SUM(CASE WHEN e.kind='charge' THEN e.amount ELSE -e.amount END),0) AS balance,
                    COALESCE(SUM(CASE WHEN substr(e.entry_date,1,7)=? AND e.kind='charge' THEN e.amount ELSE 0 END),0) AS charges,
                    COALESCE(SUM(CASE WHEN substr(e.entry_date,1,7)=? AND e.kind!='charge' THEN e.amount ELSE 0 END),0) AS received,
                    COALESCE(SUM(CASE WHEN e.entry_date < ? THEN CASE WHEN e.kind='charge' THEN e.amount ELSE -e.amount END ELSE 0 END),0) AS opening
                    FROM ddsm_ledger_companies c LEFT JOIN ddsm_ledger_entries e
                    ON e.user_id=c.user_id AND e.company_id=c.id AND e.voided_at IS NULL
                    WHERE c.user_id=? GROUP BY c.id,c.name ORDER BY c.name
                """, (day,cutoff,day,month,month,month+"-01",uid))]
                raw_company = request.args.get("company", "")
                if raw_company and not re.fullmatch(r"[1-9][0-9]{0,14}", raw_company):
                    return jsonify(ok=False,error="업체 번호 오류"),400
                # Calendar markers reflect active records for this driver only.
                calendar_sql = """SELECT entry_date AS date, COUNT(*) AS count
                    FROM ddsm_ledger_entries
                    WHERE user_id=? AND substr(entry_date,1,7)=? AND voided_at IS NULL"""
                calendar_params = [uid, month]
                if raw_company:
                    calendar_sql += " AND company_id=?"
                    calendar_params.append(int(raw_company))
                record_dates = [dict(r) for r in db.execute(
                    calendar_sql + " GROUP BY entry_date ORDER BY entry_date", calendar_params)]
                entries = []
                if raw_company:
                    entries = [dict(r) for r in db.execute("""
                        SELECT e.id,e.entry_date,e.kind,e.amount,e.memo,e.stop_id,e.voided_at,e.void_reason,
                        EXISTS(SELECT 1 FROM ddsm_delivery_receipts p WHERE p.user_id=e.user_id
                            AND p.delivery_date=e.entry_date AND p.stop_id=e.stop_id) AS has_receipt
                        FROM ddsm_ledger_entries e WHERE e.user_id=? AND e.company_id=?
                        AND substr(e.entry_date,1,7)=? ORDER BY e.entry_date DESC,e.created_at DESC,e.id DESC
                    """, (uid,int(raw_company),month))] if db.execute(
                        "SELECT 1 FROM ddsm_ledger_companies WHERE user_id=? AND id=?", (uid,int(raw_company))).fetchone() else []
                row = db.execute("SELECT day_json FROM ddsm_driver_days WHERE user_id=? AND delivery_date=?", (uid,day)).fetchone()
                stops = []
                if row:
                    used = {r[0] for r in db.execute("SELECT stop_id FROM ddsm_ledger_entries WHERE user_id=? AND entry_date=? AND kind='charge' AND voided_at IS NULL", (uid,day))}
                    for round_item in json.loads(row["day_json"])["rounds"]:
                        for stop in round_item["stops"]:
                            if stop["status"] == "done" and stop["id"] not in used:
                                stops.append({k:stop[k] for k in ("id","recipient","waybill","address")})
                frequent = frequent_companies(db, uid, cutoff, day, companies) if not raw_company and request.args.get("frequent") != "0" else []
                db.commit()
                response = jsonify(ok=True, companies=companies, entries=entries, stops=stops,
                                   record_dates=record_dates, recent_cutoff=cutoff, frequent_companies=frequent)
                response.headers["Cache-Control"]="private, no-store"
                return response

            if request.content_length is not None and request.content_length > 16384:
                return jsonify(ok=False,error="요청 크기 초과"),413
            value = request.get_json(silent=True)
            if not isinstance(value,dict):
                return jsonify(ok=False,error="요청 형식 오류"),400
            action = value.get("action")
            if action == "company":
                name = value.get("name")
                if not isinstance(name,str) or not 1 <= len(name.strip()) <= 100:
                    return jsonify(ok=False,error="업체명을 입력하세요."),400
                name = name.strip()
                db.execute("INSERT OR IGNORE INTO ddsm_ledger_companies(user_id,name) VALUES (?,?)",(uid,name))
                cid = db.execute("SELECT id FROM ddsm_ledger_companies WHERE user_id=? AND name=?",(uid,name)).fetchone()[0]
                db.commit()
                return jsonify(ok=True,company_id=cid)
            entry_id = value.get("id")
            if not isinstance(entry_id,str) or not re.fullmatch(r"[A-Za-z0-9_-]{16,100}",entry_id):
                return jsonify(ok=False,error="기록 번호 오류"),400
            if action == "void":
                reason = value.get("reason")
                if not isinstance(reason,str) or not 1 <= len(reason.strip()) <= 300:
                    return jsonify(ok=False,error="취소 사유를 입력하세요."),400
                row = db.execute("SELECT voided_at FROM ddsm_ledger_entries WHERE user_id=? AND id=?",(uid,entry_id)).fetchone()
                if not row:
                    return jsonify(ok=False,error="기록을 찾을 수 없습니다."),404
                if not row["voided_at"]:
                    db.execute("UPDATE ddsm_ledger_entries SET voided_at=CURRENT_TIMESTAMP,void_reason=? WHERE user_id=? AND id=?",(reason.strip(),uid,entry_id))
                db.commit()
                return jsonify(ok=True)
            cid, day, kind, amount = (value.get(k) for k in ("company_id","date","kind","amount"))
            memo, stop_id = value.get("memo",""), value.get("stop_id")
            if (action!="entry" or type(cid) is not int or not 1<=cid<10**15 or not valid_date(day)
                    or kind not in ("charge","cash","transfer") or type(amount) is not int or not 1<=amount<=1000000000
                    or not isinstance(memo,str) or len(memo)>300
                    or (stop_id is not None and (kind!="charge" or not isinstance(stop_id,str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}",stop_id)))):
                return jsonify(ok=False,error="날짜, 금액 및 기록 내용을 확인하세요."),400
            if not db.execute("SELECT 1 FROM ddsm_ledger_companies WHERE user_id=? AND id=?",(uid,cid)).fetchone():
                return jsonify(ok=False,error="업체를 찾을 수 없습니다."),404
            fields = (cid,day,kind,amount,memo.strip(),stop_id)
            existing = db.execute("SELECT company_id,entry_date,kind,amount,memo,stop_id FROM ddsm_ledger_entries WHERE user_id=? AND id=?",(uid,entry_id)).fetchone()
            if existing:
                if tuple(existing)!=fields:
                    return jsonify(ok=False,error="같은 기록 번호의 내용이 다릅니다."),409
                db.commit()
                return jsonify(ok=True)
            if stop_id:
                row = db.execute("SELECT day_json FROM ddsm_driver_days WHERE user_id=? AND delivery_date=?",(uid,day)).fetchone()
                matches = [s for r in json.loads(row["day_json"])["rounds"] for s in r["stops"] if s["id"]==stop_id and s["status"]=="done"] if row else []
                if len(matches)!=1:
                    return jsonify(ok=False,error="본인의 완료 배송만 연결할 수 있습니다."),400
            try:
                db.execute("INSERT INTO ddsm_ledger_entries(user_id,id,company_id,entry_date,kind,amount,memo,stop_id) VALUES (?,?,?,?,?,?,?,?)",(uid,entry_id,*fields))
            except sqlite3.IntegrityError:
                return jsonify(ok=False,error="이미 장부에 등록된 배송입니다."),409
            db.commit()
            return jsonify(ok=True)
