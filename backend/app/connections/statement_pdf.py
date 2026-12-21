"""Parse dated statement lines without interpreting arbitrary summary numbers."""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

from app.connections.provider import ProviderError
from app.connections.statement_parser import BOOKENDS, Candidate, Statement, finish, normalize
from app.connections.statement_upload import Options


def _extract(raw: bytes) -> list[str]:
    try:
        result = subprocess.run(
            [sys.executable, "-I", "-B", str(Path(__file__).with_name("pdf_text.py"))],
            env={k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "PATH") if k in os.environ},
            input=raw,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            check=False,
            timeout=12,
        )
        if result.returncode == 2:
            raise ProviderError("This PDF is protected. Export an unlocked copy or download CSV.")
        if result.returncode == 3:
            raise ProviderError("Choose a shorter PDF of up to 40 pages or use CSV.")
        if result.returncode:
            raise ValueError
        pages = json.loads(result.stdout)
    except subprocess.TimeoutExpired:
        raise ProviderError("PDF extraction timed out. Try fewer pages or a CSV export.") from None
    except (ValueError, OSError):
        raise ProviderError(
            "Unable to read this PDF. Export a text PDF or CSV from your institution."
        ) from None
    if not any(page.strip() for page in pages):
        raise ProviderError("This looks like a scanned PDF. Export a searchable PDF or a CSV instead.")
    return pages


_MONTH = r"(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*"
_DATE = rf"(?:\d{{4}}[-/]\d{{1,2}}[-/]\d{{1,2}}|\d{{1,2}}[./-]\d{{1,2}}[./-]\d{{4}}|(?:{_MONTH}\s+\d{{1,2}}|\d{{1,2}}[ -]{_MONTH})(?:,?[ -]\d{{4}})?)"
_DATED = re.compile(rf"^\s*({_DATE})\s+(?:({_DATE})\s+)?(.+)$", re.IGNORECASE)
_MONEY = re.compile(
    r"(?<!\S)(?:\(?[-+−]?(?:(?:CAD|USD|EUR|GBP|US\$|C\$)\s*)?\$?\d[\d,]*\.\d{2}\)?-?"
    r"(?:\s*(?:DR|CR|CAD|USD|EUR|GBP))?)(?=\s|$)",
    re.IGNORECASE,
)


def parse_pdf(raw: bytes, opts: Options) -> Statement:
    statement = Statement()
    pages = _extract(raw)
    years = set(re.findall(r"\b(?:19|20)\d{2}\b", "\n".join(pages)))
    running_balance = False
    split = None
    for page_no, page in enumerate(pages, 1):
        if not page.strip():
            statement.skip(f"Page {page_no}", "No selectable text on this page.")
        for n, line in enumerate(page.splitlines(), 1):
            if not line.strip():
                continue
            if len(line) > 2000:
                raise ProviderError("This PDF layout is too complex. Download a CSV instead.")
            source = f"Page {page_no}, line {n}"
            lower = line.lower()
            if "date" in lower and any(
                label in lower
                for label in (
                    "amount",
                    "balance",
                    "credit",
                    "debit",
                    "description",
                    "withdrawal",
                    "deposit",
                    "symbol",
                )
            ):
                running_balance = "balance" in lower
                debit = re.search(r"\b(?:withdrawals?|debits?|charges|money out)\b", lower)
                credit = re.search(r"\b(?:deposits?|credits?|payments|money in)\b", lower)
                split = (debit, credit) if debit and credit else None
                statement.investment |= (
                    "trade date" in lower or "symbol" in lower or "quantity" in lower
                )
                if match := re.search(
                    r"\b(?:amount|balance)\s*[(]?(CAD|USD|GBP|EUR)\b", line, re.IGNORECASE
                ):
                    code = match[1].upper()
                    if statement.currency and statement.currency != code:
                        raise ProviderError("Export a separate PDF for each currency or use CSV.")
                    statement.currency = code
                continue
            if match := re.fullmatch(
                r"\s*(?:Account )?Currency\s*[: ]\s*([A-Z]{3})\s*", line, re.IGNORECASE
            ):
                if statement.currency and statement.currency != match[1].upper():
                    raise ProviderError("Export one currency at a time or use CSV.")
                statement.currency = match[1].upper()
                continue
            dated = _DATED.match(line)
            begin = dated.start(3) if dated else 0
            fields = list(_MONEY.finditer(line, begin))
            description = line[begin : fields[0].start()].strip() if fields else ""
            if normalize(description) in BOOKENDS and len(fields) == 1:
                setattr(statement, BOOKENDS[normalize(description)], fields[0][0])
                continue
            if not dated:
                if re.match(r"^\s*\d{1,2}[/-]\d{1,2}\s", line):
                    statement.skip(source, "Date has no year. Use a CSV with complete dates.")
                continue
            when = dated[1]
            if not re.search(r"\d{4}", when):
                if len(years) != 1:
                    statement.skip(
                        source, "The statement year is unclear. Export a CSV with full dates."
                    )
                    continue
                when = f"{when} {next(iter(years))}"
            if not fields or line[fields[-1].end() :].strip():
                statement.skip(source, "No final cash amount. Use a single-line table or CSV.")
                continue
            balance = ""
            if running_balance:
                if len(fields) < 2:
                    statement.skip(source, "No separate amount and balance.")
                    continue
                balance = fields.pop()[0]
            if len(fields) != 1:
                statement.skip(source, "Multiple values on the same line. Use a CSV with a net amount.")
                continue
            entry = Candidate(source, when, description, amount=fields[0][0], balance=balance)
            if split:
                center = sum(fields[0].span()) / 2
                positions = [sum(match.span()) / 2 for match in split]
                gap = abs(positions[0] - positions[1])
                distances = [abs(center - point) for point in positions]
                if gap < 6 or min(distances) >= gap * 0.45:
                    statement.skip(source, "Cannot distinguish debit from credit. Use CSV.")
                    continue
                if distances[0] < distances[1]:
                    entry.debit = entry.amount
                else:
                    entry.credit = entry.amount
                entry.amount = ""
            statement.add(entry)
    statement.issue(
        "Compare the amounts and signs to the PDF. Only single-line dated activity is included."
    )
    return finish(statement, opts)
