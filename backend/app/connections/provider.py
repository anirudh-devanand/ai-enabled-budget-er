"""Aggregator-agnostic provider interface.

The rest of the app never talks to Flinks directly; it consumes this interface
so the aggregator can be swapped (or mixed) later without touching sync logic.
"""

from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Protocol


def currency_code(value: object, fallback: str = "XXX") -> str:
    """Use ISO 4217 XXX when the source doesn't specify a currency."""
    if isinstance(value, dict):
        value = value.get("code")
    if not isinstance(value, str):
        return fallback
    code = value.strip().upper()
    return code if len(code) == 3 and code.isascii() and code.isalpha() else fallback


def decimal_or_none(value: object) -> Decimal | None:
    if value is None:
        return None
    try:
        amount = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    return amount if amount.is_finite() else None


class ProviderError(Exception):
    """Raised when the aggregator rejects a request or returns bad data."""

    def __init__(self, message: str, *, code: str | None = None):
        super().__init__(message)
        self.code = code


@dataclass
class ProviderTransaction:
    external_id: str
    date: date
    description: str
    # Positive = money in, negative = money out.
    amount: Decimal
    currency: str
    balance: Decimal | None = None


@dataclass
class ProviderHolding:
    external_id: str
    symbol: str
    name: str | None
    quantity: Decimal
    price: Decimal | None
    market_value: Decimal | None
    currency: str
    as_of: datetime | None = None


@dataclass
class ProviderAccount:
    external_id: str
    name: str
    type: str
    currency: str
    balance: Decimal | None
    masked_number: str | None = None
    transactions: list[ProviderTransaction] = field(default_factory=list)
    # None means the brokerage did not expose positions. An empty list means
    # an authoritative snapshot in which no positions remain.
    holdings: list[ProviderHolding] | None = None


@dataclass
class ProviderSnapshot:
    request_id: str
    institution_name: str | None
    accounts: list[ProviderAccount]


class BankProvider(Protocol):
    async def fetch_snapshot(self, login_id: str) -> ProviderSnapshot:
        """Exchange a widget login id for full account + transaction data."""
        ...
