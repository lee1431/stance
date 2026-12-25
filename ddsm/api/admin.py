"""DDSM center-only Excel import, recurring destination registry, and daily map APIs.

Importing this module never exposes delivery data: every endpoint requires a
server-approved administrator and a separate administrator password.
"""
from __future__ import annotations

import csv
import hashlib
import hmac
import io
import json
import os
import re
import sqlite3
import unicodedata
from datetime import date as date_type, datetime
from contextlib import closing
from itertools import islice

from flask import jsonify, request, send_file
from werkzeug.security import check_password_hash

MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_ROWS = 15000
MAX_COLUMNS = 160
MAX_SHEETS = 20

# Normalize four customer fields for dispatch; preserve source columns for authenticated admin details.
ALIASES = {
    "waybill": ["운송장번호", "운송장", "송장번호", "송장", "화물번호", "바코드", "trackingnumber", "trackingno", "waybill", "invoice"],
    "address": ["수화주도로명주소", "수화주지번주소", "수취인주소", "수령인주소", "받는분주소", "받는사람주소", "배송지주소", "도착주소", "배달주소", "배송주소", "주소", "도로명주소", "지번주소", "destinationaddress"],
    "recipient": ["수화주", "수취인명", "수취인", "수령인명", "수령인", "받는분", "받는사람", "받을사람", "상호명", "거래처명", "업체명", "납품처", "배송처", "고객명", "recipient", "consignee", "receiver", "customer"],
    "phone": ["수화주전화번호", "수화주연락처", "수화주휴대폰", "수화주핸드폰", "수취인전화번호", "수취인연락처", "수취인휴대폰", "받는분전화", "받는분연락처", "받는사람휴대폰", "연락처", "핸드폰", "휴대폰번호", "전화번호", "수령인전화", "receiverphone", "consigneephone"],
    "cod": ["착불여부", "착불유무", "착불금액", "착불비용", "착불운임", "착불액", "받을금액", "수금액", "codamount", "cod"],
}
# Known freight export: column A is an index, B-R are fixed fields.
FIXED_FREIGHT_HEADERS = (
    "일자", "발송지", "운송장번호", "발화주", "수화주",
    "품명", "포장", "상품", "수량", "상태", "현불운임",
    "착불운임", "출고제비용", "합계", "특기사항",
    "수화주 지번주소", "수화주 도로명주소",
)
FIXED_FREIGHT_FIELDS = {
    "waybill": 2, "recipient": 4, "cod": 11,
    "lot_address": 15, "road_address": 16,
}

LABEL_INDEX = {}
for _field, _names in ALIASES.items():
    for _name in _names:
        LABEL_INDEX[re.sub(r"[\W_]+", "", _name.casefold())] = _field


def compact(text):
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", str(text or "")).casefold())


def cell_text(value):
    if value is None:
        return ""
    if isinstance(value, (datetime, date_type)):
        return value.isoformat()
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()[:2048]


def canonical_key(header):
    label = compact(header)
    if label in LABEL_INDEX:
        return LABEL_INDEX[label]
    # A qualified heading such as '받는분(상호명)' should still map.
    candidates = [(len(alias), field) for alias, field in LABEL_INDEX.items()
                  if len(alias) >= 3 and alias in label]
    return max(candidates, default=(0, None))[1]


def recipient_phone_columns(headers):
    """Prefer recipient-specific contact fields; never use sender/branch contacts."""
    explicit, generic = [], []
    for index, header in enumerate(headers):
        label = compact(header)
        if any(word in label for word in ("발송", "발화주", "송화주", "송하인", "송화인", "보내는", "보낸", "출고", "발신", "영업소")):
            continue
        is_recipient = any(word in label for word in (
            "수화주", "수하인", "수취인", "수령인", "받는분", "받는사람", "수신인",
            "receiver", "consignee",
        ))
        has_contact = any(word in label for word in (
            "전화", "연락", "휴대", "핸드폰", "안심번호", "phone", "mobile", "tel",
        ))
        if is_recipient and has_contact:
            explicit.append(index)
        elif LABEL_INDEX.get(label) == "phone" or label in ("안심번호", "휴대전화", "휴대전화번호", "휴대폰"):
            generic.append(index)
    return explicit or generic


def pick_columns(headers):
    result = {}
    # Exact matches first; qualified matches are secondary.
    for index, header in enumerate(headers):
        field = LABEL_INDEX.get(compact(header))
        if field and field not in result:
            result[field] = index
    for index, header in enumerate(headers):
        field = canonical_key(header)
        if field and field not in result:
            result[field] = index
    phone_columns = recipient_phone_columns(headers)
    result.pop("phone", None)
    if phone_columns:
        result["phone"] = phone_columns[0]
    return result


def unique_headers(values):
    result, used = [], {}
    for index, value in enumerate(values):
        header = cell_text(value).strip() or f"컬럼 {index + 1}"
        seen = used.get(header, 0) + 1
        used[header] = seen
        result.append(header if seen == 1 else f"{header} ({seen})")
    return result


def fixed_freight_start(headers):
    if len(headers) < len(FIXED_FREIGHT_HEADERS):
        return None
    for start in range(min(4, len(headers) - len(FIXED_FREIGHT_HEADERS)) + 1):
        if all(
            compact(headers[start + i]) == compact(label)
            for i, label in enumerate(FIXED_FREIGHT_HEADERS)
        ):
            return start
    return None


def cod_flag(value):
    """Store only COD yes/no, not an amount."""
    text = cell_text(value).strip()
    if not text:
        return ""
    normalized = compact(text)
    if normalized in ("착불", "후불", "cod", "y", "yes", "true", "o", "유", "있음"):
        return "착불"
    if normalized in ("선불", "현불", "n", "no", "false", "x", "무", "없음"):
        return "선불"
    amount = re.sub(r"[,\s원₩]", "", text)
    if re.fullmatch(r"-?\d+(?:\.\d+)?", amount):
        return "착불" if float(amount) > 0 else "선불"
    return ""


# Amounts must come from an explicitly named COD amount column. Never treat
# a boolean flag, package quantity, total freight, or ledger balance as money.
COD_MONEY_HEADERS = {compact(h) for h in (
    "착불운임", "착불금액", "착불요금", "착불비용", "착불액", "착불료",
    "착불배송비", "착불운송료", "cod_amount", "cod_fee",
)}
COD_FLAG_HEADERS = {compact(h) for h in ("착불여부", "착불유무", "cod")}


def original_cod_amount(raw_json):
    try:
        fields = json.loads(raw_json)
    except (TypeError, ValueError):
        return None
    if not isinstance(fields, dict):
        return None
    amounts = []
    for label, raw in fields.items():
        # unique_headers can append a duplicate-column suffix "(2)".
        key = compact(re.sub(r" \(\d+\)$", "", str(label)))
        if key in COD_FLAG_HEADERS and cod_flag(raw) == "선불":
            return None
        if key not in COD_MONEY_HEADERS:
            continue
        value = cell_text(raw).strip()
        if not value:
            continue
        value = re.sub(r"^₩\s*|\s*원$", "", value).strip()
        if not re.fullmatch(r"(?:[0-9]{1,10}|[0-9]{1,3}(?:,[0-9]{3}){1,3})(?:\.0+)?", value):
            return None
        amount = int(value.split(".")[0].replace(",", ""))
        if amount > 9999999999:
            return None
        amounts.append(amount)
    return amounts[0] if amounts and len(set(amounts)) == 1 and amounts[0] > 0 else None


def payment_account(db):
    row = db.execute("SELECT bank,account,holder FROM ddsm_payment_settings WHERE id=1").fetchone()
    return dict(row) if row else None


def validate_payment_account(value):
    if not isinstance(value, dict):
        raise ValueError("계좌 정보 형식 오류")
    result = {}
    for key, limit in (("bank", 30), ("account", 40), ("holder", 40)):
        raw = value.get(key)
        if not isinstance(raw, str) or not raw.strip() or len(raw.strip()) > limit or re.search(r"[\x00-\x1f\x7f]", raw):
            raise ValueError("은행명·계좌번호·예금주를 올바르게 입력하세요.")
        result[key] = raw.strip()
    if not re.fullmatch(r"[0-9]+(?:-[0-9]+)*", result["account"]) or not 6 <= len(result["account"].replace("-", "")) <= 30:
        raise ValueError("계좌번호는 숫자와 하이픈으로 입력하세요.")
    return result


SMS_DEFAULT_TEMPLATES = {
    "delivery": "안녕하세요. 택배 배송기사입니다. 금일 물품 배송을 완료하였습니다. 감사합니다.",
    "payment": "안녕하세요. 택배 배송기사입니다.\n\n금일 물품 배송을 완료하였습니다.\n\n입금 요청 금액: {착불금액}원\n입금은행: {은행명}\n계좌번호: {계좌번호}\n예금주: {예금주}\n\n확인 후 입금 부탁드립니다.\n\n감사합니다.",
}
SMS_PAYMENT_FIELDS = {
    "{착불금액}": 14, "{은행명}": 60, "{계좌번호}": 40, "{예금주}": 80,
}


def sms_templates(db):
    row = db.execute("SELECT delivery,payment FROM ddsm_sms_templates WHERE id=1").fetchone()
    return dict(row) if row else dict(SMS_DEFAULT_TEMPLATES)


def validate_sms_templates(value):
    if not isinstance(value, dict):
        raise ValueError("문자 문구 형식 오류")
    result = {}
    for key in ("delivery", "payment"):
        raw = value.get(key)
        if not isinstance(raw, str) or not raw.strip() or re.search(r"[\x00-\x08\x0b-\x1f\x7f]", raw):
            raise ValueError("두 문자 문구를 올바르게 입력하세요.")
        try:
            length = len(raw.encode("utf-16-le")) // 2
        except UnicodeEncodeError:
            raise ValueError("문자 문구에 잘못된 문자가 있습니다.")
        if length > 2000:
            raise ValueError("각 문자 문구는 2,000자 이하로 작성하세요.")
        result[key] = raw
    payment = result["payment"]
    for token in SMS_PAYMENT_FIELDS:
        if token not in payment:
            raise ValueError("착불 문자에 " + token + " 자동입력 항목을 포함하세요.")
    # Reject typos in payment variables rather than sending unresolved placeholders.
    remaining = payment
    for token in SMS_PAYMENT_FIELDS:
        remaining = remaining.replace(token, "")
    if "{" in remaining or "}" in remaining:
        raise ValueError("지원하지 않는 착불 문자 자동입력 항목이 있습니다.")
    expanded = payment
    for token, maximum in SMS_PAYMENT_FIELDS.items():
        expanded = expanded.replace(token, "X" * maximum)
    if len(expanded.encode("utf-16-le")) // 2 > 4000:
        raise ValueError("자동입력 후 문자 길이가 4,000자를 초과할 수 있습니다.")
    return result


def parse_grid(sheet_name, rows):
    sample = list(islice(rows, 15))
    if not sample:
        return []
    candidates = []
    for index, row in enumerate(sample):
        nonempty = sum(bool(cell_text(x)) for x in row)
        aliases = sum(bool(canonical_key(cell_text(x))) for x in row if cell_text(x))
        if nonempty:
            candidates.append((aliases * 20 + min(nonempty, 15), -index, index))
    if not candidates:
        return []
    header_at = max(candidates)[2]
    raw_headers = list(sample[header_at])
    if len(raw_headers) > MAX_COLUMNS:
        raise ValueError(f"{sheet_name}: 열이 {MAX_COLUMNS}개를 초과합니다.")
    headers = unique_headers(raw_headers)
    fixed = fixed_freight_start(headers)
    fields = ({name: fixed + index for name, index in FIXED_FREIGHT_FIELDS.items()}
              if fixed is not None else pick_columns(headers))
    if fixed is not None:
        # Contact data can be in additional columns after the fixed freight layout.
        phone_index = pick_columns(headers).get("phone")
        if phone_index is not None:
            fields["phone"] = phone_index
    if fixed is None:
        for index, title in enumerate(headers):
            if "도로명" in title and "주소" in title:
                fields["address"] = index
                break
    phone_columns = recipient_phone_columns(headers)
    outputs = []
    def walk():
        for offset, row in enumerate(sample[header_at + 1:], start=header_at + 2):
            yield offset, row
        for offset, row in enumerate(rows, start=len(sample) + 1):
            yield offset, row
    for row_number, values in walk():
        if len(values) > MAX_COLUMNS and any(cell_text(v) for v in values[MAX_COLUMNS:]):
            raise ValueError(f"{sheet_name}: 원본에 과도한 열이 있습니다.")
        cells = [cell_text(values[i]) if i < len(values) else "" for i in range(len(headers))]
        if not any(cells):
            continue
        # Ignore exact repeated header rows, not arbitrary unrecognized columns.
        if cells == headers:
            continue
        standard = {field: cells[i] for field, i in fields.items()}
        if phone_columns:
            standard["phone"] = next((cells[i] for i in phone_columns if cells[i].strip()), "")
        if fixed is not None:
            # Receiver has road-name and lot-number addresses. Road-name wins.
            standard["address"] = standard["road_address"] or standard["lot_address"]
        standard["cod"] = cod_flag(standard.get("cod", ""))
        customer = {
            "수취인명": standard.get("recipient", ""),
            "주소": standard.get("address", ""),
            "착불유무": standard["cod"],
            "연락처": standard.get("phone", ""),
        }
        outputs.append({"sheet": sheet_name, "row_number": row_number, "raw": customer, "source_raw": dict(zip(headers, cells)), "standard": standard})
        if len(outputs) > MAX_ROWS:
            raise ValueError("파일당 최대 15,000행을 초과했습니다.")
    return outputs


def parse_file(filename, content):
    name = filename.lower()
    outputs = []
    if name.endswith((".xlsx", ".xlsm")):
        from openpyxl import load_workbook
        wb = load_workbook(io.BytesIO(content), read_only=True, data_only=True, keep_links=False)
        try:
            for sheet in wb.worksheets[:MAX_SHEETS]:
                outputs.extend(parse_grid(sheet.title, iter(sheet.values)))
                if len(outputs) > MAX_ROWS:
                    raise ValueError("파일당 최대 15,000행을 초과했습니다.")
            if len(wb.worksheets) > MAX_SHEETS:
                raise ValueError("시트는 최대 20개까지 가져올 수 있습니다.")
        finally:
            wb.close()
    elif name.endswith(".xls"):
        import xlrd
        book = xlrd.open_workbook(file_contents=content)
        if book.nsheets > MAX_SHEETS:
            raise ValueError("시트는 최대 20개까지 가져올 수 있습니다.")
        for sheet in book.sheets():
            outputs.extend(parse_grid(sheet.name, (sheet.row_values(i) for i in range(sheet.nrows))))
            if len(outputs) > MAX_ROWS:
                raise ValueError("파일당 최대 15,000행을 초과했습니다.")
    elif name.endswith(".csv"):
        csv_text = None
        for encoding in ("utf-8-sig", "cp949", "euc-kr"):
            try:
                csv_text = content.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        if csv_text is None:
            raise ValueError("CSV 인코딩을 읽을 수 없습니다. UTF-8 또는 CP949를 이용하세요.")
        outputs.extend(parse_grid("CSV", csv.reader(io.StringIO(csv_text))))
    else:
        raise ValueError("XLSX, XLSM, XLS, CSV 파일만 지원합니다.")
    if not outputs:
        raise ValueError("가져올 데이터 행이 없습니다. 엑셀 헤더와 내용을 확인하세요.")
    return outputs


def valid_date(text):
    if not isinstance(text, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return False
    try:
        return date_type.fromisoformat(text).isoformat() == text
    except ValueError:
        return False


def destination_id_for(db, name, address):
    """Resolve one shared destination, creating an addressless master when needed.

    A name-only shipment auto-links only when exactly one master has that name.
    Multiple branches with the same name must be chosen manually.
    """
    normalized_name = compact(name)
    normalized_address = compact(address)
    if normalized_address:
        source_key = hashlib.sha256(("address:" + normalized_address).encode("utf-8")).hexdigest()
        alias = db.execute(
            "SELECT destination_id FROM destination_aliases WHERE source_key=?", (source_key,)
        ).fetchone()
        if alias:
            return alias[0]
        identity = source_key
        found = db.execute(
            "SELECT id FROM destinations WHERE identity_key=?", (identity,)
        ).fetchone()
        if found:
            db.execute("UPDATE destinations SET last_seen_at=CURRENT_TIMESTAMP WHERE id=?", (found[0],))
            return found[0]

        if normalized_name:
            # Promote a single, previously addressless business instead of splitting
            # today's row from its historic, shared master record.
            provisional = db.execute(
                "SELECT id FROM destinations WHERE name_key=? LIMIT 2",
                (normalized_name,)
            ).fetchall()
            if len(provisional) == 1 and not db.execute(
                "SELECT address_key FROM destinations WHERE id=?", (provisional[0][0],)
            ).fetchone()[0]:
                chosen_id = provisional[0][0]
                db.execute(
                    """UPDATE destinations
                       SET address=?, address_key=?, business_name=?, last_seen_at=CURRENT_TIMESTAMP
                       WHERE id=?""",
                    (address, normalized_address, name, chosen_id)
                )
                db.execute(
                    """INSERT INTO destination_aliases(source_key,destination_id)
                       VALUES (?,?) ON CONFLICT(source_key) DO UPDATE SET
                       destination_id=excluded.destination_id,
                       updated_at=CURRENT_TIMESTAMP""",
                    (source_key, chosen_id)
                )
                return chosen_id

        db.execute(
            """INSERT INTO destinations (identity_key, business_name, address, name_key, address_key,
                         last_seen_at)
               VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(identity_key) DO UPDATE SET last_seen_at=CURRENT_TIMESTAMP""",
            (identity, name, address, normalized_name, normalized_address),
        )
        return db.execute("SELECT id FROM destinations WHERE identity_key=?", (identity,)).fetchone()[0]

    if normalized_name:
        rows = db.execute(
            "SELECT id FROM destinations WHERE name_key=? LIMIT 2", (normalized_name,)
        ).fetchall()
        if len(rows) == 1:
            return rows[0][0]
        if len(rows) > 1:
            return None
        identity = hashlib.sha256(("name:" + normalized_name).encode("utf-8")).hexdigest()
        db.execute(
            """INSERT INTO destinations (identity_key, business_name, address, name_key, address_key)
               VALUES (?, ?, '', ?, '')
               ON CONFLICT(identity_key) DO NOTHING""",
            (identity, name, normalized_name)
        )
        return db.execute("SELECT id FROM destinations WHERE identity_key=?", (identity,)).fetchone()[0]
    return None

def name_only_source(name, address):
    return not compact(address) or compact(address) == compact(name)


def phone_key(phone):
    return re.sub(r"[^0-9]", "", str(phone or ""))


def customer_match(db, name, phone):
    """Return a verified customer only when the identity is unambiguous."""
    key, number = compact(name), phone_key(phone)
    if not key:
        return None
    rows = db.execute(
        "SELECT id,phone_key,destination_id FROM customers WHERE name_key=?", (key,)
    ).fetchall()
    if number:
        exact = [r for r in rows if r["phone_key"] == number]
        if exact:
            return exact[0] if len(exact) == 1 else None
        # A sole explicitly registered customer without a phone can match by name.
        if len(rows) == 1 and not rows[0]["phone_key"]:
            return rows[0]
        return None
    return rows[0] if len(rows) == 1 else None


def apply_customer_to_day(db, target, customer_id):
    # Do not change historical deliveries or ambiguous matches.
    for row in db.execute(
        "SELECT id,business_name,recipient_phone FROM admin_deliveries WHERE delivery_date=?", (target,)
    ).fetchall():
        match = customer_match(db, row["business_name"], row["recipient_phone"])
        if match is not None and match["id"] == customer_id:
            db.execute("UPDATE admin_deliveries SET destination_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
                       (match["destination_id"], row["id"]))
            db.execute("""INSERT INTO recurring_delivery_links(shipment_id,alias_id) VALUES(?,?)
                          ON CONFLICT(shipment_id) DO UPDATE SET alias_id=excluded.alias_id""",
                       (row["id"], customer_id))


def recurring_destination(db, name, phone):
    """An explicitly confirmed name alias wins only when unambiguous."""
    key = compact(name)
    if not key:
        return False, None
    rows = db.execute(
        "SELECT phone_key,destination_id FROM customers WHERE name_key=?",
        (key,)
    ).fetchall()
    number = phone_key(phone)
    if not rows:
        if number:
            # A name shared by two contacts is never a sufficient identity.
            known = db.execute(
                """SELECT DISTINCT d.id,s.recipient_phone FROM admin_deliveries s
                   JOIN destinations d ON d.id=s.destination_id
                   WHERE (d.address_key<>'' OR d.lat IS NOT NULL)
                   AND s.business_name=?""",
                (name,)
            ).fetchall()
            matches = {r[0] for r in known if phone_key(r[1]) == number}
            return True, next(iter(matches)) if len(matches) == 1 else None
        return False, None
    candidates = {r[1] for r in rows if r[0] == number} if number else {r[1] for r in rows}
    # A phone-less alias is not proof of identity for a different known phone.
    if len(candidates) != 1:
        return True, None
    if not number:
        other = db.execute(
            "SELECT id FROM destinations WHERE name_key=? AND (address_key<>'' OR lat IS NOT NULL)",
            (key,)
        ).fetchall()
        candidates.update(r[0] for r in other)
    return True, next(iter(candidates)) if len(candidates) == 1 else None


def remember_recipient(db, shipment, destination_id):
    name = shipment["business_name"]
    key = compact(name)
    if not key:
        return
    number = phone_key(shipment["recipient_phone"])
    db.execute(
        """INSERT INTO customers(name_key,phone_key,recipient_name,destination_id)
           VALUES (?,?,?,?) ON CONFLICT(name_key,phone_key,destination_id)
           DO UPDATE SET updated_at=CURRENT_TIMESTAMP,recipient_name=excluded.recipient_name""",
        (key, number, name, destination_id)
    )
    alias_id = db.execute("SELECT id FROM customers WHERE name_key=? AND phone_key=? AND destination_id=?",
                          (key,number,destination_id)).fetchone()[0]
    db.execute("""INSERT INTO recurring_delivery_links(shipment_id,alias_id) VALUES(?,?)
                  ON CONFLICT(shipment_id) DO UPDATE SET alias_id=excluded.alias_id""",
               (shipment["id"],alias_id))
    apply_customer_to_day(db, shipment["delivery_date"], alias_id)
    # Retain the legacy fallback for unresolved name-only rows.
    for row in db.execute(
        """SELECT id,business_name,recipient_phone,source_address FROM admin_deliveries
           WHERE delivery_date=? AND id<>? AND (destination_id IS NULL OR destination_id IN (SELECT id FROM destinations WHERE address_key=\'\' AND lat IS NULL))""",
        (shipment["delivery_date"], shipment["id"])
    ).fetchall():
        if compact(row["business_name"]) != key or not name_only_source(row["business_name"], row["source_address"]):
            continue
        _, match = recurring_destination(db,row["business_name"],row["recipient_phone"])
        if match is not None:
            db.execute("UPDATE admin_deliveries SET destination_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
                       (match,row["id"]))


def remember_business(db, name, address, delivery_date):
    """Accumulate source identities without guessing missing addresses."""
    name = str(name or "").strip()
    address = str(address or "").strip()
    if name_only_source(name, address):
        address = ""
    def key(value):
        return re.sub(r"\s+", "", unicodedata.normalize("NFKC", value).casefold())
    name_key, address_key = key(name), key(address)
    if not name_key and not address_key:
        return
    db.execute(
        """INSERT INTO business_master
           (name_key,address_key,business_name,source_address,first_seen,last_seen)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT(name_key,address_key) DO UPDATE SET
           first_seen=MIN(first_seen,excluded.first_seen),
           last_seen=MAX(last_seen,excluded.last_seen)""",
        (name_key,address_key,name,address,delivery_date,delivery_date)
    )


def initialize(db):
    # Preserve customer IDs and dependent links when upgrading an existing center.
    tables = {row[0] for row in db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('recurring_recipients','customers')"
    )}
    if "recurring_recipients" in tables and "customers" not in tables:
        db.execute("ALTER TABLE recurring_recipients RENAME TO customers")
    db.executescript(
        """CREATE TABLE IF NOT EXISTS destinations (
            id INTEGER PRIMARY KEY,
            identity_key TEXT NOT NULL UNIQUE,
            business_name TEXT NOT NULL DEFAULT '',
            address TEXT NOT NULL,
            name_key TEXT NOT NULL,
            address_key TEXT NOT NULL,
            lat REAL, lng REAL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_destination_name ON destinations(name_key);
        CREATE TABLE IF NOT EXISTS destination_aliases (
            source_key TEXT PRIMARY KEY,
            destination_id INTEGER NOT NULL REFERENCES destinations(id),
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS customers (
            id INTEGER PRIMARY KEY,
            name_key TEXT NOT NULL,
            phone_key TEXT NOT NULL DEFAULT '',
            recipient_name TEXT NOT NULL,
            destination_id INTEGER NOT NULL REFERENCES destinations(id),
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(name_key,phone_key,destination_id)
        );
        CREATE INDEX IF NOT EXISTS idx_recurring_name ON customers(name_key);
        CREATE INDEX IF NOT EXISTS idx_customers_name_phone ON customers(name_key,phone_key);
        CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone_key);
        CREATE TABLE IF NOT EXISTS import_batches (
            id INTEGER PRIMARY KEY,
            delivery_date TEXT NOT NULL,
            filename TEXT NOT NULL,
            total_rows INTEGER NOT NULL,
            uploaded_by INTEGER NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_import_batches_date ON import_batches(delivery_date,id);
        CREATE TABLE IF NOT EXISTS import_originals (
            import_id INTEGER PRIMARY KEY REFERENCES import_batches(id) ON DELETE CASCADE,
            content BLOB NOT NULL CHECK(length(content) BETWEEN 1 AND 8388608)
        );
        CREATE TABLE IF NOT EXISTS ddsm_payment_settings (
            id INTEGER PRIMARY KEY CHECK(id=1),
            bank TEXT NOT NULL,
            account TEXT NOT NULL,
            holder TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS ddsm_sms_templates (
            id INTEGER PRIMARY KEY CHECK(id=1),
            delivery TEXT NOT NULL,
            payment TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS admin_deliveries (
            id INTEGER PRIMARY KEY,
            delivery_date TEXT NOT NULL,
            row_key TEXT NOT NULL,
            waybill TEXT NOT NULL DEFAULT '',
            business_name TEXT NOT NULL DEFAULT '',
            sender_name TEXT NOT NULL DEFAULT '',
            source_address TEXT NOT NULL DEFAULT '',
            recipient_phone TEXT NOT NULL DEFAULT '',
            item_name TEXT NOT NULL DEFAULT '',
            cod_amount TEXT NOT NULL DEFAULT '',
            driver_name TEXT NOT NULL DEFAULT '',
            delivery_status TEXT NOT NULL DEFAULT '',
            destination_id INTEGER REFERENCES destinations(id),
            raw_json TEXT NOT NULL,
            sheet_name TEXT NOT NULL,
            source_row INTEGER NOT NULL,
            source_file TEXT NOT NULL,
            import_id INTEGER REFERENCES import_batches(id),
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(delivery_date, row_key)
        );
        CREATE INDEX IF NOT EXISTS idx_delivery_date ON admin_deliveries(delivery_date);
        CREATE INDEX IF NOT EXISTS idx_delivery_destination ON admin_deliveries(destination_id);
        CREATE TABLE IF NOT EXISTS recurring_delivery_links (
            shipment_id INTEGER PRIMARY KEY REFERENCES admin_deliveries(id) ON DELETE CASCADE,
            alias_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_recurring_delivery_alias ON recurring_delivery_links(alias_id);
        CREATE TABLE IF NOT EXISTS business_master (
            id INTEGER PRIMARY KEY,
            name_key TEXT NOT NULL,
            address_key TEXT NOT NULL,
            business_name TEXT NOT NULL,
            source_address TEXT NOT NULL,
            first_seen TEXT NOT NULL,
            last_seen TEXT NOT NULL,
            UNIQUE(name_key,address_key)
        );"""
    )
    # Backfill previously imported orders when the master is first installed.
    if not db.execute("SELECT 1 FROM business_master LIMIT 1").fetchone():
        for row in db.execute(
            "SELECT business_name,source_address,delivery_date FROM admin_deliveries"
        ):
            remember_business(db, row[0], row[1], row[2])


def install_admin(app, connect, authenticated_user, throttled, token_digest):
    with closing(connect()) as db:
        initialize(db)
        db.execute("""CREATE TABLE IF NOT EXISTS ddsm_admin_tokens (
            token_hash TEXT PRIMARY KEY
        )""")
        db.commit()

    admin_phones = {
        re.sub(r"\D", "", p) for p in os.getenv("DDSM_ADMIN_PHONES", "").split(",") if p.strip()
    }
    admin_hash = os.getenv("DDSM_ADMIN_PASSWORD_HASH", "")

    def auth():
        user = authenticated_user()
        if user and "center_admin" in user:
            return user["id"] if user["center_admin"] else None
        digest = token_digest()
        if not user or not digest or user["phone"] not in admin_phones:
            return None
        with closing(connect()) as db:
            row = db.execute(
                "SELECT 1 FROM ddsm_admin_tokens WHERE token_hash=?", (digest,)
            ).fetchone()
        return user["id"] if row else None

    def protected():
        if auth() is None:
            return jsonify(ok=False, error="관리자 로그인이 필요합니다."), 403
        return None

    def writable():
        # A valid non-cookie Bearer token is required; the app checks Origin.
        return protected()

    @app.route("/ddsm/api/admin/payment-settings", methods=["GET", "PUT"])
    def admin_payment_settings():
        denied = protected()
        if denied:
            return denied
        if request.method == "GET":
            with closing(connect()) as db:
                return jsonify(ok=True, account=payment_account(db))
        try:
            account = validate_payment_account(request.get_json(silent=True))
        except ValueError as error:
            return jsonify(ok=False, error=str(error)), 400
        with closing(connect()) as db:
            db.execute("""INSERT INTO ddsm_payment_settings(id,bank,account,holder)
                VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET
                bank=excluded.bank,account=excluded.account,holder=excluded.holder,
                updated_at=CURRENT_TIMESTAMP""", (account["bank"],account["account"],account["holder"]))
            db.commit()
        return jsonify(ok=True, account=account)

    @app.route("/ddsm/api/admin/sms-templates", methods=["GET", "PUT"])
    def admin_sms_templates():
        denied = protected()
        if denied:
            return denied
        if request.method == "GET":
            with closing(connect()) as db:
                return jsonify(ok=True, templates=sms_templates(db), defaults=SMS_DEFAULT_TEMPLATES)
        try:
            templates = validate_sms_templates(request.get_json(silent=True))
        except ValueError as error:
            return jsonify(ok=False, error=str(error)), 400
        with closing(connect()) as db:
            db.execute("""INSERT INTO ddsm_sms_templates(id,delivery,payment)
                VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET
                delivery=excluded.delivery,payment=excluded.payment,
                updated_at=CURRENT_TIMESTAMP""", (templates["delivery"],templates["payment"]))
            db.commit()
        return jsonify(ok=True, templates=templates, defaults=SMS_DEFAULT_TEMPLATES)

    @app.get("/ddsm/api/admin/me")
    def admin_me():
        uid = auth()
        return (jsonify(ok=True, admin=True) if uid
                else (jsonify(ok=False, admin=False), 403))

    @app.post("/ddsm/api/admin/unlock")
    def admin_unlock():
        user = authenticated_user()
        if not user:
            return jsonify(ok=False, error="사용자 로그인이 필요합니다."), 401
        if user["phone"] not in admin_phones:
            return jsonify(ok=False, error="관리자 권한이 없습니다."), 403
        data = request.get_json(silent=True) or {}
        password = data.get("admin_password")
        if not admin_hash or not isinstance(password, str) or not 1 <= len(password) <= 128:
            return jsonify(ok=False, error="관리자 인증 설정을 확인하세요."), 503
        if throttled(user["phone"] + ":admin"):
            return jsonify(ok=False, error="요청이 많습니다. 잠시 후 다시 시도하세요."), 429
        if not check_password_hash(admin_hash, password):
            return jsonify(ok=False, error="관리자 인증이 올바르지 않습니다."), 401
        with closing(connect()) as db:
            db.execute(
                "INSERT OR REPLACE INTO ddsm_admin_tokens(token_hash) VALUES (?)",
                (token_digest(),),
            )
            db.commit()
        return jsonify(ok=True, admin=True)

    @app.get("/ddsm/api/admin/delivery-status")
    def admin_delivery_status():
        denied = protected()
        if denied:
            return denied
        target = request.args.get("date", "")
        if not valid_date(target):
            return jsonify(ok=False, error="날짜가 올바르지 않습니다."), 400
        with closing(connect()) as db:
            days = db.execute("SELECT d.user_id,d.day_json,u.phone FROM ddsm_driver_days d JOIN users u ON u.id=d.user_id WHERE d.delivery_date=? ORDER BY d.user_id", (target,)).fetchall()
            exists = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ddsm_delivery_proofs'").fetchone()
            proofs = {(p["user_id"],p["stop_id"]):p["completed_at"] for p in db.execute("SELECT user_id,stop_id,completed_at FROM ddsm_delivery_proofs WHERE delivery_date=?", (target,))} if exists else {}
            receipt_exists = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ddsm_delivery_receipts'").fetchone()
            receipts = {(p["user_id"], p["stop_id"]) for p in db.execute("SELECT user_id,stop_id FROM ddsm_delivery_receipts WHERE delivery_date=?", (target,))} if receipt_exists else set()
        output = []
        for row in days:
            for round_data in json.loads(row["day_json"]).get("rounds", []):
                for position, stop in enumerate(round_data.get("stops", []), 1):
                    done = stop.get("status") == "done"
                    stamp = proofs.get((row["user_id"],stop["id"])) if done else None
                    output.append(dict(user_id=row["user_id"],driver=("기존 기사 "+str(row["user_id"]) if row["phone"].startswith("device:") else row["phone"]),round=round_data["no"],
                        stop_id=stop["id"],waybill=stop["waybill"],recipient=stop.get("recipient",""),
                        position=position,address=stop.get("address",""),phone=stop.get("phone",""),memo=stop.get("memo",""),
                        lat=stop.get("lat"),lng=stop.get("lng"),scanned_items=stop.get("scannedItems",[]),
                        status="done" if done else "pending",has_photo=bool(stamp),has_receipt=done and (row['user_id'],stop['id']) in receipts,completed_at=stamp))
        response = jsonify(ok=True,date=target,rows=output)
        response.headers["Cache-Control"] = "private, no-store"
        return response

    @app.get("/ddsm/api/admin/delivery-detail")
    def admin_delivery_detail():
        denied = protected()
        if denied:
            return denied
        target = request.args.get("date", "")
        stop_id = request.args.get("stop_id", "")
        user_id = request.args.get("user_id", "")
        if not valid_date(target) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", stop_id) or not re.fullmatch(r"[0-9]{1,12}", user_id):
            return jsonify(ok=False,error="배송 정보 형식 오류"),400
        with closing(connect()) as db:
            day = db.execute("SELECT day_json FROM ddsm_driver_days WHERE user_id=? AND delivery_date=?", (int(user_id),target)).fetchone()
            if not day:
                return jsonify(ok=False,error="배송 기록이 없습니다."),404
            stop = next((s for r in json.loads(day["day_json"]).get("rounds",[]) for s in r.get("stops",[]) if s.get("id")==stop_id),None)
            if not stop:
                return jsonify(ok=False,error="배송 기록이 없습니다."),404
            waybill = re.sub(r"[\s-]", "", stop.get("waybill",""))
            source = db.execute("""SELECT raw_json,source_file,sheet_name,source_row FROM admin_deliveries
                WHERE delivery_date=? AND REPLACE(REPLACE(waybill,'-',''),' ','')=? ORDER BY id""",(target,waybill)).fetchall() if waybill else []
            records = [dict(file=r["source_file"],sheet=r["sheet_name"],row=r["source_row"],fields=json.loads(r["raw_json"])) for r in source]
        response = jsonify(ok=True,records=records)
        response.headers["Cache-Control"] = "private, no-store"
        return response

    @app.get("/ddsm/api/admin/delivery-proof")
    def admin_delivery_proof():
        denied = protected()
        if denied:
            return denied
        target = request.args.get("date","")
        stop_id = request.args.get("stop_id","")
        user_id = request.args.get("user_id","")
        if not valid_date(target) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}",stop_id) or not re.fullmatch(r"[0-9]{1,12}",user_id):
            return jsonify(ok=False,error="배송 정보 형식 오류"),400
        kind = request.args.get("kind", "delivery")
        if kind not in ("delivery", "receipt"):
            return jsonify(ok=False,error="사진 종류 오류"),400
        table = "ddsm_delivery_receipts" if kind == "receipt" else "ddsm_delivery_proofs"
        with closing(connect()) as db:
            exists = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
            row = db.execute(f"SELECT photo_jpeg FROM {table} WHERE user_id=? AND delivery_date=? AND stop_id=?", (int(user_id),target,stop_id)).fetchone() if exists else None
        if not row:
            return jsonify(ok=False,error="저장된 영수증 사진이 없습니다." if kind == "receipt" else "저장된 배송 사진이 없습니다."),404
        response = send_file(io.BytesIO(row["photo_jpeg"]), mimetype="image/jpeg",max_age=0)
        response.headers["Cache-Control"]="private, no-store"
        return response

    @app.get("/ddsm/api/admin/deliveries")
    def admin_deliveries():
        denied = protected()
        if denied:
            return denied
        target = request.args.get("date", "")
        if not valid_date(target):
            return jsonify(ok=False, error="날짜가 올바르지 않습니다."), 400
        with closing(connect()) as db:
            rows = db.execute(
                """SELECT s.id, s.waybill, s.business_name, s.source_address,
                          s.recipient_phone, s.cod_amount, s.destination_id,
                          s.sheet_name, s.source_row,
                          d.address AS registry_address, d.lat, d.lng
                   FROM admin_deliveries s
                   LEFT JOIN destinations d ON d.id = s.destination_id
                   WHERE s.delivery_date = ?
                   ORDER BY s.id ASC LIMIT ?""", (target, MAX_ROWS)
            ).fetchall()
            latest = db.execute(
                """SELECT filename, created_at FROM import_batches
                   WHERE delivery_date=? ORDER BY id DESC LIMIT 1""", (target,)
            ).fetchone()
            imports = db.execute(
                """SELECT b.id,b.filename,b.total_rows,b.created_at,
                          length(o.content) AS size_bytes,
                          (o.import_id IS NOT NULL) AS has_original
                   FROM import_batches b LEFT JOIN import_originals o ON o.import_id=b.id
                   WHERE b.delivery_date=? ORDER BY b.id DESC""", (target,)
            ).fetchall()
        output, headers = [], ["수취인명", "주소", "착불유무", "연락처"]
        for row in rows:
            obj = dict(row)
            obj["address"] = obj["registry_address"] or ("" if name_only_source(obj["business_name"], obj["source_address"]) else obj["source_address"])
            obj["cod_amount"] = cod_flag(obj["cod_amount"])
            obj["raw"] = {
                "수취인명": obj["business_name"],
                "주소": obj["source_address"],
                "착불유무": obj["cod_amount"],
                "연락처": obj["recipient_phone"],
            }
            obj["located"] = obj["lat"] is not None and obj["lng"] is not None
            obj["registered"] = obj["destination_id"] is not None
            obj["name_only"] = name_only_source(obj["business_name"], obj["source_address"])
            output.append(obj)
        return jsonify(
            ok=True, date=target, total=len(output),
            located=sum(bool(r["located"]) for r in output),
            unlocated=sum(not r["located"] for r in output),
            columns=headers, rows=output, last_import=dict(latest) if latest else None,
            imports=[{**dict(item), "has_original": bool(item["has_original"])} for item in imports]
        )

    @app.get("/ddsm/api/admin/imports/<int:batch_id>/download")
    def admin_import_download(batch_id):
        denied = protected()
        if denied:
            return denied
        if not 0 < batch_id <= 9223372036854775807:
            return jsonify(ok=False, error="업로드 기록이 없습니다."), 404
        with closing(connect()) as db:
            row = db.execute(
                """SELECT b.filename,o.content FROM import_batches b
                   JOIN import_originals o ON o.import_id=b.id WHERE b.id=?""",
                (batch_id,)
            ).fetchone()
        if not row:
            return jsonify(ok=False, error="보관된 원본 파일이 없습니다."), 404
        response = send_file(
            io.BytesIO(row["content"]), mimetype="application/octet-stream",
            as_attachment=True, download_name=row["filename"], conditional=False,
            etag=False, max_age=0
        )
        response.headers["Cache-Control"] = "private, no-store"
        return response

    @app.post("/ddsm/api/admin/import")
    def admin_import():
        denied = writable()
        if denied:
            return denied
        target = request.form.get("date", "")
        if not valid_date(target):
            return jsonify(ok=False, error="날짜가 올바르지 않습니다."), 400
        upload = request.files.get("file")
        if not upload or not upload.filename:
            return jsonify(ok=False, error="원본 엑셀 파일을 선택하세요."), 400
        filename = upload.filename.rsplit("/", 1)[-1].rsplit("\\", 1)[-1][:160]
        filename = re.sub(r"[\x00-\x1f\x7f]", "_", filename)
        try:
            blob = upload.stream.read(MAX_FILE_BYTES + 1)
            if len(blob) > MAX_FILE_BYTES:
                return jsonify(ok=False, error="파일은 8MB 이하만 업로드 가능합니다."), 413
            parsed = parse_file(filename, blob)
        except Exception as exc:
            return jsonify(ok=False, error="파일 분석 실패: " + str(exc)[:220]), 400

        added = updated = 0
        seen_waybills = {}
        with closing(connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            batch = db.execute(
                """INSERT INTO import_batches (delivery_date, filename, total_rows, uploaded_by)
                   VALUES (?, ?, ?, ?)""", (target, filename, len(parsed), auth())
            ).lastrowid
            # Keep the uploaded bytes verbatim, in the same transaction as its parsed rows.
            db.execute("INSERT INTO import_originals(import_id,content) VALUES (?,?)", (batch, blob))
            for item in parsed:
                std = item["standard"]
                raw = json.dumps(item["raw"], ensure_ascii=False, separators=(",", ":"))
                source_raw = json.dumps(item["source_raw"], ensure_ascii=False, separators=(",", ":"))
                waybill = std.get("waybill", "").replace(" ", "")
                business = std.get("recipient", "").strip()
                address = std.get("address", "").strip()
                remember_business(db, business, address, target)
                customer = customer_match(db, business, std.get("phone", ""))
                if customer is not None:
                    destination_id = customer["destination_id"]
                elif name_only_source(business, address):
                    handled, destination_id = recurring_destination(db, business, std.get("phone", ""))
                    if not handled:
                        destination_id = destination_id_for(db, business, "")
                else:
                    destination_id = destination_id_for(db, business, address)
                if waybill:
                    normalized_waybill = compact(waybill)
                    seen_waybills[normalized_waybill] = seen_waybills.get(normalized_waybill, 0) + 1
                    signature = "wb:" + normalized_waybill + "#" + str(seen_waybills[normalized_waybill])
                else:
                    signature = "row:" + hashlib.sha256(
                        (item["sheet"] + "|" + str(item["row_number"]) + "|" + raw).encode()
                    ).hexdigest()
                params = (
                    target, signature, waybill, business, "", address,
                    std.get("phone", ""), "", std.get("cod", ""),
                    "", "", destination_id, source_raw,
                    item["sheet"], item["row_number"], filename, batch
                )
                existed = db.execute(
                    "SELECT id FROM admin_deliveries WHERE delivery_date=? AND row_key=?",
                    (target, signature)
                ).fetchone()
                db.execute(
                    """INSERT INTO admin_deliveries
                       (delivery_date, row_key, waybill, business_name, sender_name,
                        source_address, recipient_phone, item_name, cod_amount,
                        driver_name, delivery_status, destination_id, raw_json,
                        sheet_name, source_row, source_file, import_id)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                       ON CONFLICT(delivery_date, row_key) DO UPDATE SET
                        waybill=excluded.waybill, business_name=excluded.business_name,
                        sender_name=excluded.sender_name, source_address=excluded.source_address,
                        recipient_phone=excluded.recipient_phone, item_name=excluded.item_name,
                        cod_amount=excluded.cod_amount, driver_name=excluded.driver_name,
                        delivery_status=excluded.delivery_status,
                        destination_id=excluded.destination_id,
                        raw_json=excluded.raw_json, sheet_name=excluded.sheet_name,
                        source_row=excluded.source_row, source_file=excluded.source_file,
                        import_id=excluded.import_id, updated_at=CURRENT_TIMESTAMP""",
                    params
                )
                shipment_id = db.execute(
                    "SELECT id FROM admin_deliveries WHERE delivery_date=? AND row_key=?", (target, signature)
                ).fetchone()[0]
                if customer is not None:
                    db.execute("""INSERT INTO recurring_delivery_links(shipment_id,alias_id) VALUES(?,?)
                                  ON CONFLICT(shipment_id) DO UPDATE SET alias_id=excluded.alias_id""",
                               (shipment_id, customer["id"]))
                else:
                    db.execute("DELETE FROM recurring_delivery_links WHERE shipment_id=?", (shipment_id,))
                if existed:
                    updated += 1
                else:
                    added += 1
            db.commit()
        return jsonify(ok=True, date=target, imported=len(parsed), added=added, updated=updated,
                       original_saved=True, import_id=batch)

    @app.get("/ddsm/api/admin/business-master")
    def admin_business_master():
        denied = protected()
        if denied:
            return denied
        query = re.sub(r"\s+", "", unicodedata.normalize("NFKC", request.args.get("q", "")).casefold())[:160]
        try:
            offset = max(0, int(request.args.get("offset", "0")))
        except ValueError:
            return jsonify(ok=False, error="조회 위치가 올바르지 않습니다."), 400
        with closing(connect()) as db:
            args = (query, query)
            where = "WHERE instr(name_key,?)>0 OR instr(address_key,?)>0"
            total = db.execute("SELECT COUNT(*) FROM business_master").fetchone()[0]
            matched = db.execute("SELECT COUNT(*) FROM business_master "+where,args).fetchone()[0]
            records = db.execute(
                """SELECT id,business_name,source_address,first_seen,last_seen
                   FROM business_master """+where+
                " ORDER BY name_key,address_key,id LIMIT 100 OFFSET ?", (*args,offset)
            ).fetchall()
        return jsonify(ok=True,total=total,matched=matched,businesses=[dict(r) for r in records])

    @app.get("/ddsm/api/admin/destinations")
    def admin_destinations():
        denied = protected()
        if denied:
            return denied
        query = compact(request.args.get("q", ""))[:80]
        if not query:
            return jsonify(ok=True, destinations=[])
        with closing(connect()) as db:
            rows = db.execute(
                """SELECT id, business_name, address, lat, lng FROM destinations
                   WHERE name_key LIKE ? OR address_key LIKE ?
                   ORDER BY last_seen_at DESC LIMIT 30""",
                ("%" + query + "%", "%" + query + "%")
            ).fetchall()
        return jsonify(ok=True, destinations=[dict(r) for r in rows])

    @app.get("/ddsm/api/admin/customers")
    @app.get("/ddsm/api/admin/recurring-recipients")
    def admin_customers():
        denied = protected()
        if denied:
            return denied
        query = compact(request.args.get("q", ""))[:80]
        with closing(connect()) as db:
            rows = db.execute(
                """SELECT r.id,r.recipient_name,r.phone_key AS phone,d.address,d.lat,d.lng,r.updated_at
                   FROM customers r JOIN destinations d ON d.id=r.destination_id
                   WHERE r.name_key LIKE ? OR d.address_key LIKE ? OR (r.phone_key<>'' AND r.phone_key LIKE ?)
                   ORDER BY r.updated_at DESC,r.id DESC LIMIT 500""",
                ("%"+query+"%", "%"+query+"%", "%"+query+"%")
            ).fetchall()
        return jsonify(ok=True, recipients=[dict(row) for row in rows])

    @app.post("/ddsm/api/admin/customers")
    def admin_create_customer():
        denied = writable()
        if denied:
            return denied
        data = request.get_json(silent=True) or {}
        name, phone, address = (data.get(k) for k in ("recipient_name", "phone", "address"))
        if not all(isinstance(v, str) for v in (name, phone, address)):
            return jsonify(ok=False, error="업체명, 주소, 전화번호를 확인하세요."), 400
        name, phone, address = name.strip(), phone.strip(), address.strip()
        if not compact(name) or not compact(address) or len(name)>160 or len(phone)>40 or len(address)>250:
            return jsonify(ok=False, error="업체명과 주소를 입력하고 입력 길이를 확인하세요."), 400
        if phone and (not phone_key(phone) or not re.fullmatch(r"[0-9+() -]+", phone)):
            return jsonify(ok=False, error="전화번호 형식을 확인하세요."), 400
        target = data.get("date", "")
        if target and (not isinstance(target, str) or not valid_date(target)):
            return jsonify(ok=False, error="날짜가 올바르지 않습니다."), 400
        with closing(connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            key, number = compact(name), phone_key(phone)
            duplicate = db.execute(
                """SELECT c.id FROM customers c JOIN destinations d ON d.id=c.destination_id
                   WHERE c.name_key=? AND c.phone_key=? AND d.address_key=?""",
                (key, number, compact(address))
            ).fetchone()
            if duplicate:
                return jsonify(ok=False, error="이미 등록된 고객입니다."), 409
            chosen = destination_id_for(db, name, address)
            customer_id = db.execute(
                "INSERT INTO customers(name_key,phone_key,recipient_name,destination_id) VALUES(?,?,?,?)",
                (key, number, name, chosen)
            ).lastrowid
            if target:
                apply_customer_to_day(db, target, customer_id)
            db.commit()
        return jsonify(ok=True, customer_id=customer_id, destination_id=chosen), 201

    @app.post("/ddsm/api/admin/customers/<int:alias_id>/update")
    @app.post("/ddsm/api/admin/recurring-recipients/<int:alias_id>/update")
    def admin_update_recurring(alias_id):
        denied = writable()
        if denied:
            return denied
        data = request.get_json(silent=True) or {}
        name, phone, address = (data.get(k) for k in ("recipient_name", "phone", "address"))
        if not all(isinstance(v, str) for v in (name, phone, address)):
            return jsonify(ok=False, error="고객명, 연락처, 주소를 확인하세요."), 400
        name, phone, address = name.strip(), phone.strip(), address.strip()
        if not compact(name) or len(name)>160 or len(phone)>40 or len(address)>250:
            return jsonify(ok=False, error="고객명 또는 입력 길이를 확인하세요."), 400
        if phone and (not phone_key(phone) or not re.fullmatch(r"[0-9+() -]+", phone)):
            return jsonify(ok=False, error="연락처 형식을 확인하세요."), 400
        target = data.get("date", "")
        if target and (not isinstance(target, str) or not valid_date(target)):
            return jsonify(ok=False, error="날짜가 올바르지 않습니다."), 400
        supplied = "lat" in data or "lng" in data
        lat, lng = data.get("lat"), data.get("lng")
        if supplied and (type(lat) not in (int, float) or type(lng) not in (int, float)
                         or not -90<=lat<=90 or not -180<=lng<=180):
            return jsonify(ok=False, error="지도 좌표를 확인하세요."), 400
        with closing(connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            old = db.execute(
                """SELECT r.*,d.address,d.address_key,d.lat,d.lng FROM customers r
                   JOIN destinations d ON d.id=r.destination_id WHERE r.id=?""", (alias_id,)
            ).fetchone()
            if not old:
                return jsonify(ok=False, error="등록 고객을 찾을 수 없습니다."), 404
            old_id = old["destination_id"]
            key, number, address_key = compact(name), phone_key(phone), compact(address)
            changed = address_key != old["address_key"]
            if not supplied and not changed:
                lat,lng=old["lat"],old["lng"]
            if not address_key and (lat is None or lng is None):
                return jsonify(ok=False, error="주소 또는 지도 위치를 지정하세요."), 400
            linked = db.execute(
                """SELECT s.id,s.business_name,s.recipient_phone,l.alias_id AS linked_alias
                   FROM admin_deliveries s LEFT JOIN recurring_delivery_links l ON l.shipment_id=s.id
                   WHERE s.destination_id=?""", (old_id,)
            ).fetchall()
            matching = [row["id"] for row in linked if row["linked_alias"]==alias_id or
                        (row["linked_alias"] is None and compact(row["business_name"])==old["name_key"]
                         and phone_key(row["recipient_phone"])==old["phone_key"])]
            exclusive = len(matching)==len(linked) and not db.execute(
                "SELECT 1 FROM customers WHERE destination_id=? AND id<>? LIMIT 1",
                (old_id,alias_id)
            ).fetchone()
            chosen = old_id
            if changed:
                exact = db.execute("SELECT id,lat,lng FROM destinations WHERE address_key=? AND id<>? LIMIT 2",
                                   (address_key,old_id)).fetchall() if address_key else []
                if len(exact)>1:
                    return jsonify(ok=False,error="같은 주소의 배송지 마스터가 여러 개입니다. 먼저 중복 배송지를 확인하세요."),409
                if exact:
                    chosen=exact[0]["id"]
                    if not supplied:
                        lat,lng=exact[0]["lat"],exact[0]["lng"]
                elif not exclusive:
                    # Do not move unrelated customers sharing the original master.
                    identity=hashlib.sha256(("recurring:"+str(alias_id)+":"+address_key).encode()).hexdigest()
                    db.execute("""INSERT INTO destinations(identity_key,business_name,address,name_key,address_key)
                                  VALUES(?,?,?,?,?) ON CONFLICT(identity_key) DO NOTHING""",
                               (identity,name,address,key,address_key))
                    chosen=db.execute("SELECT id FROM destinations WHERE identity_key=?",(identity,)).fetchone()[0]
            duplicate=db.execute("""SELECT id FROM customers WHERE name_key=? AND phone_key=?
                                    AND destination_id=? AND id<>?""",(key,number,chosen,alias_id)).fetchone()
            if duplicate:
                return jsonify(ok=False,error="동일 고객과 배송지가 이미 등록되어 있습니다. 중복 등록을 해제한 뒤 수정하세요."),409
            if chosen==old_id and exclusive:
                db.execute("""UPDATE destinations SET business_name=?,name_key=?,address=?,address_key=?,
                              lat=?,lng=?,last_seen_at=CURRENT_TIMESTAMP WHERE id=?""",
                           (name,key,address,address_key,lat,lng,chosen))
            elif supplied or changed:
                db.execute("UPDATE destinations SET lat=?,lng=?,last_seen_at=CURRENT_TIMESTAMP WHERE id=?",
                           (lat,lng,chosen))
            db.execute("""UPDATE customers SET recipient_name=?,name_key=?,phone_key=?,
                          destination_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?""",
                       (name,key,number,chosen,alias_id))
            db.executemany("""INSERT INTO recurring_delivery_links(shipment_id,alias_id) VALUES(?,?)
                              ON CONFLICT(shipment_id) DO UPDATE SET alias_id=excluded.alias_id""",
                           [(i,alias_id) for i in matching])
            if chosen!=old_id:
                db.executemany("UPDATE admin_deliveries SET destination_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
                               [(chosen,i) for i in matching])
                if exclusive:
                    db.execute("UPDATE destination_aliases SET destination_id=?,updated_at=CURRENT_TIMESTAMP WHERE destination_id=?",
                               (chosen,old_id))
            if changed and address_key:
                source=hashlib.sha256(("address:"+address_key).encode()).hexdigest()
                db.execute("INSERT INTO destination_aliases(source_key,destination_id) VALUES(?,?) ON CONFLICT(source_key) DO NOTHING",
                           (source,chosen))
            if target:
                apply_customer_to_day(db, target, alias_id)
            db.commit()
        return jsonify(ok=True,destination_id=chosen,linked_count=len(matching))

    @app.post("/ddsm/api/admin/customers/<int:alias_id>/remove")
    @app.post("/ddsm/api/admin/recurring-recipients/<int:alias_id>/remove")
    def admin_remove_recurring(alias_id):
        denied = writable()
        if denied:
            return denied
        with closing(connect()) as db:
            db.execute("DELETE FROM recurring_delivery_links WHERE alias_id=?", (alias_id,))
            db.execute("DELETE FROM customers WHERE id=?", (alias_id,))
            db.commit()
        return jsonify(ok=True)

    @app.post("/ddsm/api/admin/deliveries/<int:shipment_id>/location")
    def update_location(shipment_id):
        denied = writable()
        if denied:
            return denied
        data = request.get_json(silent=True) or {}
        with closing(connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            shipment = db.execute("SELECT * FROM admin_deliveries WHERE id=?", (shipment_id,)).fetchone()
            if not shipment:
                return jsonify(ok=False, error="배송 목록을 찾을 수 없습니다."), 404
            chosen_id = data.get("destination_id")
            if chosen_id is not None:
                if not isinstance(chosen_id, int):
                    return jsonify(ok=False, error="배송지 번호를 확인하세요."), 400
                dest = db.execute("SELECT id FROM destinations WHERE id=?", (chosen_id,)).fetchone()
                if not dest:
                    return jsonify(ok=False, error="저장된 배송지를 찾을 수 없습니다."), 404
            else:
                address = str(data.get("address") or ("" if name_only_source(shipment["business_name"], shipment["source_address"]) else shipment["source_address"])).strip()[:250]
                business = str(data.get("business_name") or shipment["business_name"]).strip()[:160]
                if not address and not business:
                    return jsonify(ok=False, error="주소 또는 상호명이 필요합니다."), 400
                chosen_id = destination_id_for(db, business, address)
                if chosen_id is None:
                    return jsonify(ok=False, error="동일 상호의 배송지가 여러 곳입니다. 저장된 배송지에서 정확한 지점을 선택하거나 주소를 입력하세요."), 409
            lat, lng = data.get("lat"), data.get("lng")
            if lat is not None or lng is not None:
                if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)) or not -90 <= lat <= 90 or not -180 <= lng <= 180:
                    return jsonify(ok=False, error="위도·경도 값이 올바르지 않습니다."), 400
                db.execute("UPDATE destinations SET lat=?, lng=?, last_seen_at=CURRENT_TIMESTAMP WHERE id=?",
                           (lat, lng, chosen_id))
            db.execute(
                """UPDATE admin_deliveries SET destination_id=?, updated_at=CURRENT_TIMESTAMP
                   WHERE id=?""", (chosen_id, shipment_id)
            )
            # Keep a stable mapping from the spreadsheet's original address
            # to the manually corrected canonical destination.
            if not name_only_source(shipment["business_name"], shipment["source_address"]):
                old_key = hashlib.sha256(
                    ("address:" + compact(shipment["source_address"])).encode("utf-8")
                ).hexdigest()
                db.execute(
                    """INSERT INTO destination_aliases (source_key,destination_id)
                       VALUES (?,?) ON CONFLICT(source_key) DO UPDATE
                       SET destination_id=excluded.destination_id,
                           updated_at=CURRENT_TIMESTAMP""",
                    (old_key, chosen_id),
                )
            # A manually changed destination invalidates a stale explicit recurring association.
            db.execute("""DELETE FROM recurring_delivery_links WHERE shipment_id=? AND alias_id IN
                          (SELECT id FROM customers WHERE destination_id<>?)""",(shipment_id,chosen_id))
            if data.get("remember_recipient") is True:
                dest = db.execute("SELECT address,lat,lng FROM destinations WHERE id=?", (chosen_id,)).fetchone()
                if not dest["address"] and (dest["lat"] is None or dest["lng"] is None):
                    return jsonify(ok=False, error="정기배송 고객의 주소 또는 위치를 입력하세요."), 400
                remember_recipient(db, shipment, chosen_id)
            db.commit()
        return jsonify(ok=True, destination_id=chosen_id)

    return app
