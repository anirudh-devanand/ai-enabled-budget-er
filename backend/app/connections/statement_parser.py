"""Statement rows keep printed amounts until date order, currency and signs are verified."""

import csv
import io
import re
import unicodedata
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from itertools import pairwise

from iso4217 import Currency

from app.connections.provider import ProviderError
from app.connections.statement_upload import ROW_LIMIT, Options, money_code


@dataclass
class Candidate:
    source: str
    when: str
    description: str
    amount: str = ""
    debit: str = ""
    credit: str = ""
    currency: str = ""
    direction: str = ""
    balance: str = ""


@dataclass
class Entry:
    source: str
    date: date
    description: str
    amount: Decimal
    currency: str
    balance: Decimal | None = None


@dataclass
class Statement:
    candidates: list[Candidate] = field(default_factory=list)
    rows: list[Entry] = field(default_factory=list)
    issues: list[str] = field(default_factory=list)
    skipped: int = 0
    opening: str = ""
    closing: str = ""
    currency: str = ""
    investment: bool = False
    reconciliation: str = "unavailable"
    blocked: bool = False

    def issue(self, message: str, *, block: bool = False):
        if message not in self.issues and len(self.issues) < 15:
            self.issues.append(message)
        self.blocked |= block

    def skip(self, source: str, message: str):
        self.skipped += 1
        if self.skipped <= 8:
            self.issue(f"{source} — {message}")

    def add(self, candidate: Candidate):
        if len(self.candidates) >= ROW_LIMIT:
            raise ProviderError(f"Choose a shorter statement with at most {ROW_LIMIT:,} entries.")
        self.candidates.append(candidate)


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKD", text.lower())
    text = "".join(c for c in text if not unicodedata.combining(c))
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


# Exact aliases avoid treating a balance, exchange rate or quantity as cash.
COLUMNS = {
    "when": (
        "transaction date",
        "date",
        "trade date",
        "activity date",
        "posted date",
        "posting date",
        "date posted",
        "date of transaction",
        "trans date",
        "settlement date",
        "settle date",
        "date time",
        "date de transaction",
        "date operation",
    ),
    "description": (
        "description",
        "description 1",
        "transaction description",
        "details",
        "memo",
        "payee",
        "narrative",
        "transaction details",
        "transaction",
        "name",
        "merchant",
        "merchant name",
        "security description",
        "security name",
        "symbol",
        "libelle",
    ),
    "amount": (
        "net amount",
        "net cash",
        "cash amount",
        "signed amount",
        "amount",
        "transaction amount",
        "total amount",
        "montant",
        "value",
    ),
    "debit": (
        "debit",
        "debits",
        "debit amount",
        "withdrawal",
        "withdrawals",
        "money out",
        "outflow",
        "paid out",
        "charges",
        "purchases",
        "retrait",
        "retraits",
    ),
    "credit": (
        "credit",
        "credits",
        "credit amount",
        "deposit",
        "deposits",
        "money in",
        "inflow",
        "paid in",
        "payments",
        "depot",
        "depots",
    ),
    "currency": (
        "currency",
        "currency code",
        "iso currency",
        "currency iso",
        "transaction currency",
        "account currency",
        "settlement currency",
        "devise",
    ),
    "direction": (
        "debit credit",
        "credit debit",
        "d c",
        "dr cr",
        "transaction type",
        "direction",
        "type",
        "action",
        "activity type",
    ),
    "balance": ("running balance", "balance", "account balance", "balance after", "solde"),
}
OUT = {"debit", "d", "dr", "withdrawal", "out", "purchase", "charge", "fee", "buy", "bought", "retrait"}
IN = {"credit", "c", "cr", "deposit", "in", "refund", "dividend", "sell", "sold", "depot"}
PENDING = {"pending", "declined", "void", "cancelled", "canceled", "rejected", "processing"}
BOOKENDS = {
    "opening balance": "opening",
    "beginning balance": "opening",
    "previous balance": "opening",
    "balance forward": "opening",
    "balance brought forward": "opening",
    "closing balance": "closing",
    "ending balance": "closing",
    "new balance": "closing",
}
DATE_PATTERN = re.compile(r"^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$")
DATE_HINT = re.compile(r"\b(?:mm[/-]dd[/-]yyyy|dd[/-]mm[/-]yyyy|yyyy[/-]mm[/-]dd)\b", re.IGNORECASE)


def _date_order(rows: list[Candidate], chosen: str) -> str:
    if chosen != "auto":
        return chosen
    inferred = set()
    ambiguous = False
    for row in rows:
        if match := DATE_PATTERN.fullmatch(row.when.strip()):
            a, b, _ = map(int, match.groups())
            if a > 12 >= b:
                inferred.add("dmy")
            elif b > 12 >= a:
                inferred.add("mdy")
            elif a != b:
                ambiguous = True
    if len(inferred) > 1:
        raise ProviderError("This statement mixes day-first and month-first dates. Export ISO dates.")
    if not inferred and ambiguous:
        raise ProviderError(
            "Choose day first or month first to resolve ambiguous dates, then preview again."
        )
    return next(iter(inferred), "dmy")


def _date(value: str, order: str) -> date:
    value = value.strip()
    if DATE_PATTERN.fullmatch(value):
        fmt = "%d-%m-%Y" if order == "dmy" else "%m-%d-%Y"
        return datetime.strptime(re.sub(r"[./]", "-", value), fmt).date()
    if re.fullmatch(r"\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T, ]\s*\d{2}:\d{2}.*)?", value):
        return datetime.strptime(value[:10].split("T")[0].replace("/", "-"), "%Y-%m-%d").date()
    for fmt in ("%Y%m%d", "%b %d %Y", "%B %d %Y", "%d %b %Y", "%d %B %Y"):
        try:
            return datetime.strptime(value.replace(",", "").replace("-", " "), fmt).date()
        except ValueError:
            pass
    raise ValueError


def _amount(raw: str) -> tuple[Decimal | None, str, bool]:
    value = raw.strip().upper().replace("−", "-").replace("\xa0", " ")
    if value in {"", "-", "—", "–"}:
        return None, "", False
    suffix = re.search(r"(DR|CR)$", value)
    if suffix:
        value = value[:-2].strip()
    value = value.replace("US$", "USD ").replace("CA$", "CAD ").replace("C$", "CAD ")
    code = ""
    if prefix := re.search(r"[A-Z]{3}", value):
        code = money_code(prefix[0])
        value = value.replace(prefix[0], "", 1).strip()
    value = value.replace("$", "").strip()
    negative = value.startswith("(") and value.endswith(")")
    if negative:
        value = value[1:-1].strip()
    if value.endswith("-"):
        value = "-" + value[:-1]
    sign = value[:1] if value.startswith(("+", "-")) else ""
    if sign:
        value = value[1:].strip()
    if (
        negative
        and sign
        or suffix
        and (suffix[0] == "CR" and (negative or sign == "-") or suffix[0] == "DR" and sign == "+")
    ):
        raise ValueError
    if re.fullmatch(r"\d{1,3}(?:[,. ]\d{3})+", value) and "." in value:
        raise ValueError
    if re.fullmatch(r"(?:\d{1,3}(?:[. ]\d{3})+|\d+),\d{1,2}", value):
        value = value.replace(".", "").replace(" ", "").replace(",", ".")
    if not re.fullmatch(r"(?:\d{1,3}(?:[, ]\d{3})+|\d+)(?:\.\d{1,2})?", value):
        raise ValueError
    amount = Decimal(value.replace(",", "").replace(" ", ""))
    if amount >= Decimal(1000000000000):
        raise ValueError
    if negative or sign == "-" or suffix and suffix[0] == "DR":
        amount = -amount
    return amount, code, bool(suffix)


def _value(row: Candidate, opts: Options, statement: Statement) -> tuple[Decimal, str, Decimal | None]:
    debit, dc, _ = _amount(row.debit)
    credit, cc, _ = _amount(row.credit)
    amount, ac, marked = _amount(row.amount)
    balance, bc, _ = _amount(row.balance)
    codes = {c for c in [dc, cc, ac, bc, money_code(row.currency) if row.currency else ""] if c}
    if statement.currency:
        codes.add(money_code(statement.currency))
    if len(codes) > 1:
        raise ValueError
    code = next(iter(codes), statement.currency or opts.currency)
    direction = normalize(row.direction)
    if debit or credit:
        if debit and credit:
            raise ValueError
        split = -abs(debit) if debit else abs(credit)
        if amount is not None and amount != split or credit and credit < 0:
            raise ValueError
        amount = split
    elif amount and not marked:
        if direction in IN | OUT:
            if direction in IN and amount < 0:
                raise ValueError
            amount = abs(amount) if direction in IN else -abs(amount)
        elif opts.sign_mode == "invert":
            amount = -amount
        elif opts.sign_mode == "auto" and opts.account_type == "credit":
            statement.issue(
                "Choose how the card statement signs purchases, then preview again.", block=True
            )
    if not amount or Currency(code).exponent == 0 and amount % 1:
        raise ValueError
    return amount, code, balance


def finish(statement: Statement, opts: Options, hint: str = "") -> Statement:
    if statement.investment and opts.account_type != "investment":
        statement.issue("Choose an investment account for brokerage activity.", block=True)
    order = _date_order(statement.candidates, hint or opts.date_order)
    for row in statement.candidates:
        try:
            when = _date(row.when, order)
            if when > date.today():
                raise ValueError
        except ValueError:
            statement.skip(row.source, "Check the date. Future or incomplete dates are excluded.")
            continue
        description = " ".join(row.description.split())
        if (
            not description.isprintable()
            or not description
            or len(description) > 500
            or description.startswith("enc:v1:")
        ):
            statement.skip(row.source, "Missing or unreadable description.")
            continue
        if normalize(description) in BOOKENDS or normalize(description) in {
            "subtotal",
            "total",
            "totals",
        }:
            continue
        try:
            amount, code, balance = _value(row, opts, statement)
        except (ValueError, ArithmeticError):
            statement.skip(row.source, "Check the amount, currency or conflicting debit and credit.")
            continue
        statement.rows.append(Entry(row.source, when, description, amount, code, balance))
    if not statement.rows:
        if statement.issues:
            raise ProviderError("No usable transactions. " + statement.issues[0])
        raise ProviderError(
            "No transactions found. Choose a dated activity statement with cash amounts."
        )
    if statement.skipped > 8:
        statement.issue("Additional unreadable rows were excluded. Review the skipped count.")
    if len({row.currency for row in statement.rows}) > 1:
        statement.issue("Multiple currencies found. Totals are shown separately without conversion.")
    _reconcile(statement, opts)
    return statement


def _reconcile(statement: Statement, opts: Options):
    rows = statement.rows
    if len({row.currency for row in rows}) != 1:
        return
    factor = -1 if opts.account_type == "credit" else 1
    try:
        start, sc, _ = _amount(statement.opening)
        end, ec, _ = _amount(statement.closing)
        if any(c and c != rows[0].currency for c in (sc, ec)):
            raise ValueError
    except ValueError:
        statement.issue("The printed balance currency or amount is unclear.", block=True)
        return
    matched = None
    if start is not None and end is not None:
        matched = factor * (end - start) == sum(row.amount for row in rows)
    if len(rows) >= 2 and all(row.balance is not None for row in rows):
        consistent = any(
            all(
                prev.date <= row.date and factor * (row.balance - prev.balance) == row.amount
                for prev, row in pairwise(ordered)
            )
            for ordered in (rows, rows[::-1])
        )
        matched = consistent and matched is not False
    if matched is not None:
        statement.reconciliation = "matched" if matched else "mismatch"
        if not matched:
            statement.issue(
                "Amounts do not match statement balances. Check signs, dates or missing rows.",
                block=True,
            )


def _headers(fields: list[str]) -> dict:
    names = [normalize(DATE_HINT.sub("", f)) for f in fields]
    result = {
        field: next((names.index(item) for item in choices if item in names), None)
        for field, choices in COLUMNS.items()
    }
    currencies = {}
    for i, name in enumerate(names):
        m = re.fullmatch(r"(?:(?:amount|net amount|transaction amount) )?([a-z]{3})", name)
        if m and m[1] not in {
            "cad",
            "usd",
            "eur",
            "gbp",
            "jpy",
            "aud",
            "chf",
            "inr",
            "cny",
            "hkd",
            "nzd",
        }:
            continue
        if m:
            currencies[i] = m[1].upper()
    if (
        result["when"] is None
        or result["description"] is None
        or not (currencies or any(result[i] is not None for i in ("amount", "debit", "credit")))
    ):
        return {}
    for index in result.values():
        if index is not None and names.count(names[index]) > 1:
            raise ProviderError("Repeated column names. Export one table with unique headers.")
    result.update(columns=currencies, width=len(fields), names=names)
    return result


def _csv_table(raw: bytes) -> tuple[csv.reader, int]:
    try:
        text = raw.decode("utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
    except UnicodeDecodeError:
        try:
            text = raw.decode("cp1252")
        except UnicodeDecodeError:
            raise ProviderError("Export the statement in UTF-8 CSV format.") from None
    if "\x00" in text:
        raise ProviderError("Use a plain text CSV export.")
    for delim in (",", ";", "\t", "|"):
        for n, fields in enumerate(csv.reader(io.StringIO(text), delimiter=delim)):
            if n >= 40:
                break
            if _headers(fields):
                return csv.reader(io.StringIO(text), delimiter=delim, strict=True), n
            if n == 0 and len(fields) == 5 and re.match(r"^\d+[/-]\d+[/-]\d+", fields[0]):
                return csv.reader(io.StringIO(text), delimiter=delim, strict=True), -1
    raise ProviderError(
        "Use CSV columns for Date, Description and Amount or separate Debit and Credit."
    )


def parse_csv(raw: bytes, opts: Options) -> Statement:
    statement = Statement()
    try:
        reader, start = _csv_table(raw)
        columns = {}
        hint = ""
        if start == -1:
            columns = _headers(["date", "description", "debit", "credit", "balance"])
            statement.issue(
                "No heading. Confirm the order is date, description, debit, credit, balance."
            )
        for n, fields in enumerate(reader):
            if not fields or not any(f.strip() for f in fields):
                continue
            source = f"Row {reader.line_num}"
            label = normalize(fields[0])
            if label in BOOKENDS:
                setattr(statement, BOOKENDS[label], fields[-1].strip())
                continue
            if n < start:
                continue
            # Multi-section IBKR Activity reports prefix each table with section and row type.
            sectioned = len(fields) > 2 and fields[1] in ("Header", "Data", "SubTotal", "Total")
            if n == start or sectioned and fields[1] == "Header":
                columns = _headers(fields)
                if not columns:
                    continue
                names = columns["names"]
                statement.investment |= sectioned or bool(
                    {"symbol", "quantity", "net amount", "trade date", "settlement date"}.intersection(
                        names
                    )
                )
                hint_match = DATE_HINT.search(fields[columns["when"]])
                if hint_match and not hint_match[0].lower().startswith("yyyy"):
                    hint = "dmy" if hint_match[0][0].lower() == "d" else "mdy"
                continue
            if not columns or sectioned and fields[1] != "Data":
                continue
            if label in {"total", "totals", "subtotal", "total deposits", "total withdrawals"}:
                continue
            if len(fields) != columns["width"]:
                statement.skip(source, "Different number of columns.")
                continue
            names = columns["names"]
            if normalize(fields[columns["when"]]) == names[columns["when"]]:
                if _headers(fields) == columns:
                    continue
                raise ProviderError("The column layout changes. Export each account separately.")
            if "status" in names and normalize(fields[names.index("status")]) in PENDING:
                statement.skip(source, "Only settled activity can be imported.")
                continue

            def get(name: str, columns=columns, fields=fields):
                i = columns[name]
                return fields[i].strip() if i is not None else ""

            description = get("description")
            if "description 2" in names:
                description += " " + fields[names.index("description 2")]
            code, amount = get("currency"), get("amount")
            typed = [(fields[i].strip(), c) for i, c in columns["columns"].items() if fields[i].strip()]
            if typed:
                if amount or len(typed) > 1 or code and typed[0][1] != code.upper():
                    statement.skip(source, "Choose one amount and currency per row.")
                    continue
                amount, code = typed[0]
            statement.add(
                Candidate(
                    source,
                    get("when"),
                    description,
                    amount,
                    get("debit"),
                    get("credit"),
                    code,
                    get("direction"),
                    get("balance"),
                )
            )
        return finish(statement, opts, hint)
    except csv.Error:
        raise ProviderError(
            "The CSV has unreadable quotes or fields. Export the original CSV again."
        ) from None
