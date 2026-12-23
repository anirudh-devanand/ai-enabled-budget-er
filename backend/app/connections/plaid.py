"""Server-side Plaid Link, Item lifecycle and validated transport for Woney."""

from __future__ import annotations

import hashlib
import logging
import re
from dataclasses import dataclass, field
from datetime import date
from typing import Any

import httpx

from app.connections.provider import (
    ProviderAccount,
    ProviderError,
    ProviderSnapshot,
    ProviderTransaction,
    currency_code,
    decimal_or_none,
)
from app.core.config import get_settings

logger = logging.getLogger(__name__)

_HOSTS = {
    "sandbox": "https://sandbox.plaid.com",
    "production": "https://production.plaid.com",
}


def _eid(raw: str) -> str:
    """Fit Plaid ids into our String(64) columns without collisions."""
    if len(raw) <= 64:
        return raw
    return hashlib.sha256(raw.encode()).hexdigest()[:64]


def _host(env: str) -> str:
    host = _HOSTS.get(env.strip().lower())
    if not host:
        raise ProviderError("Plaid is unavailable. Check the provider configuration.")
    return host


def _map_account_type(subtype: str | None, type_: str | None) -> str:
    if (type_ or "").lower() == "investment":
        return "investment"
    key = (subtype or type_ or "").lower()
    if key in {"checking", "chequing"}:
        return "chequing"
    if key in {"savings", "tfsa", "rrsp", "money market", "cd"}:
        return "savings"
    if key in {"credit card", "credit"} or (type_ or "").lower() == "credit":
        return "credit"
    if key in {"loan", "mortgage"} or (type_ or "").lower() == "loan":
        return "loan"
    return type_ or subtype or "other"


TEST_INSTITUTION = "ins_43"
TEST_BANK_NAME = "Tartan-Dominion Bank of Canada"

# The public API returns a short app-specific reason. The operator gets an
# allowlisted code and opaque support reference, never provider messages.
_SETUP_ERRORS = frozenset({
    "INVALID_API_KEYS", "INVALID_PRODUCT", "PRODUCT_NOT_ENABLED", "INVALID_FIELD",
    "INVALID_CONFIGURATION", "INVALID_REQUEST", "MISSING_FIELDS",
    "INVALID_LINK_CUSTOMIZATION", "INVALID_ENVIRONMENT", "UNAUTHORIZED_ENVIRONMENT",
    "INSTITUTION_NOT_SUPPORTED", "INVALID_CLIENT_ID", "INVALID_SECRET",
})
_KNOWN_ERRORS = _SETUP_ERRORS | {
    "ITEM_NOT_FOUND", "ITEM_LOGIN_REQUIRED", "INVALID_PUBLIC_TOKEN",
    "INVALID_ACCESS_TOKEN", "RATE_LIMIT_EXCEEDED", "PRODUCT_NOT_READY",
    "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION", "INTERNAL_SERVER_ERROR",
    "PLANNED_MAINTENANCE", "ITEM_NOT_SUPPORTED",
}


def public_reason(exc: ProviderError) -> str:
    if exc.code in _SETUP_ERRORS:
        return "plaid_setup"
    if exc.code == "INVALID_PUBLIC_TOKEN":
        return "plaid_expired"
    if exc.code == "INVALID_ACCESS_TOKEN":
        return "plaid_incompatible"
    return "plaid_unavailable"


@dataclass(frozen=True)
class PlaidItem:
    item_id: str
    access_token: str = field(repr=False)


def _required(data: dict, key: str) -> str:
    value = data.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ProviderError("Plaid returned an incomplete response.")
    return value


def _countries() -> list[str]:
    return [c.strip().upper() for c in get_settings().plaid_country_codes.split(",") if c.strip()]


def _history() -> dict[str, int]:
    return {"days_requested": max(1, min(get_settings().plaid_days_of_transactions, 730))}


class PlaidProvider:
    """Keep every API operation and every durable bank credential on the server."""

    async def create_link_token(
        self, *, client_user_id: str, access_token: str | None = None
    ) -> str:
        settings = get_settings()
        body: dict[str, Any] = {
            "client_name": "Woney", "language": "en", "country_codes": _countries(),
            "user": {"client_user_id": client_user_id},
        }
        if access_token:
            body["access_token"] = access_token
        else:
            products = [p.strip().lower() for p in settings.plaid_products.split(",") if p.strip()]
            if products != ["transactions"]:
                raise ProviderError("Woney requires Transactions only.", code="INVALID_PRODUCT")
            body["products"] = products
            body["transactions"] = _history()
            if callback := settings.plaid_callback():
                body["webhook"] = callback
        return _required(await self._post("/link/token/create", body), "link_token")

    async def create_canadian_sample(self) -> str:
        # Plaid supplies its built-in synthetic user. The browser can choose
        # neither the host, institution nor credentials.
        settings = get_settings()
        if settings.plaid_mode != "test" or "CA" not in _countries():
            raise ProviderError("Canadian Sandbox is unavailable.", code="INVALID_ENVIRONMENT")
        options: dict[str, Any] = {"transactions": _history()}
        if callback := settings.plaid_callback():
            options["webhook"] = callback
        data = await self._post("/sandbox/public_token/create", {
            "institution_id": TEST_INSTITUTION, "initial_products": ["transactions"],
            "options": options,
        })
        return _required(data, "public_token")

    async def exchange_public_token(self, public_token: str) -> PlaidItem:
        data = await self._post("/item/public_token/exchange", {"public_token": public_token})
        return PlaidItem(_required(data, "item_id"), _required(data, "access_token"))

    async def get_item(self, access_token: str) -> dict:
        data = await self._post("/item/get", {"access_token": access_token})
        if not isinstance(data.get("item"), dict):
            raise ProviderError("Plaid returned an incomplete Item.")
        return data["item"]

    async def get_institution_name(self, institution_id: str) -> str | None:
        try:
            result = await self._post("/institutions/get_by_id", {
                "institution_id": institution_id, "country_codes": _countries(),
                "options": {"include_optional_metadata": True},
            })
        except ProviderError:
            return None
        institution = result.get("institution")
        name = institution.get("name") if isinstance(institution, dict) else None
        return name[:120] if isinstance(name, str) and name else None

    async def remove_item(self, access_token: str) -> None:
        try:
            await self._post("/item/remove", {"access_token": access_token})
        except ProviderError as exc:
            if exc.code != "ITEM_NOT_FOUND":
                raise

    async def _post(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        settings = get_settings()
        if not settings.plaid_configured:
            raise ProviderError("Plaid is unavailable.", code="INVALID_CONFIGURATION")
        url = f"{_host(settings.plaid_env)}{path}"
        headers = {
            "PLAID-CLIENT-ID": settings.plaid_client_id or "",
            "PLAID-SECRET": settings.plaid_secret or "",
            "Plaid-Version": "2020-09-14",
        }
        payload = {k: v for k, v in body.items() if k not in ("client_id", "secret")}
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(22, connect=6), trust_env=False) as client:
                resp = await client.post(url, headers=headers, json=payload)
        except (httpx.HTTPError, UnicodeError, ValueError) as exc:
            reason = "timeout" if isinstance(exc, httpx.TimeoutException) else "transport"
            logger.warning("Plaid %s %s", path, reason)
            raise ProviderError("Plaid could not be reached. Try again later.") from None
        try:
            data = resp.json()
        except ValueError:
            data = None
        if not resp.is_success or not isinstance(data, dict):
            obj = data if isinstance(data, dict) else {}
            raw_code = obj.get("error_code")
            code = raw_code if isinstance(raw_code, str) and raw_code in _KNOWN_ERRORS else None
            ref = obj.get("request_id")
            if not isinstance(ref, str) or not re.fullmatch(r"[A-Za-z0-9]{8,20}", ref):
                ref = "-"
            logger.warning("Plaid %s HTTP %d %s ref=%s", path, resp.status_code,
                           code or ("rejected" if obj else "invalid-response"), ref)
            if code == "ITEM_LOGIN_REQUIRED":
                raise ProviderError("Reconnect your bank to continue.", code=code)
            raise ProviderError("Plaid could not complete the request. Try again shortly.", code=code)
        return data


def _parse_plaid_snapshot(
    accounts: list[dict[str, Any]],
    transactions: list[dict[str, Any]],
    *,
    institution_name: str | None,
    request_id: str,
) -> ProviderSnapshot:
    currencies = {
        str(acc["account_id"]): currency_code((acc.get("balances") or {}).get("iso_currency_code"))
        for acc in accounts if acc.get("account_id")
    }
    by_account: dict[str, list[ProviderTransaction]] = {}
    for raw in transactions:
        account_id = raw.get("account_id")
        txn_id = raw.get("transaction_id")
        # Pending IDs change when a transaction posts. Import only settled
        # transactions to avoid counting a purchase twice across refreshes.
        if not account_id or not txn_id or raw.get("pending"):
            continue
        amount = decimal_or_none(raw.get("amount"))
        if amount is None:
            continue
        txn_date_raw = raw.get("date") or raw.get("authorized_date")
        if not txn_date_raw:
            continue
        try:
            txn_date = date.fromisoformat(str(txn_date_raw)[:10])
        except ValueError:
            continue
        desc = (
            raw.get("merchant_name")
            or raw.get("name")
            or raw.get("original_description")
            or "Transaction"
        )
        by_account.setdefault(str(account_id), []).append(
            ProviderTransaction(
                external_id=_eid(str(txn_id)),
                date=txn_date,
                description=str(desc)[:500],
                amount=-amount,  # Plaid uses positive amounts for money out.
                currency=currency_code(
                    raw.get("iso_currency_code"),
                    "XXX" if raw.get("unofficial_currency_code") else currencies.get(str(account_id), "XXX"),
                ),
            )
        )

    parsed_accounts: list[ProviderAccount] = []
    for acc in accounts:
        acc_id = acc.get("account_id")
        if not acc_id:
            continue
        balances = acc.get("balances") or {}
        # Available credit is spending capacity, never an asset. Plaid reports
        # outstanding credit and principal as positive amounts owed.
        balance = decimal_or_none(balances.get("current"))
        account_type = _map_account_type(acc.get("subtype"), acc.get("type"))
        if balance is not None and account_type in {"credit", "loan"}:
            balance = -balance
        mask = acc.get("mask")
        parsed_accounts.append(
            ProviderAccount(
                external_id=_eid(str(acc_id)),
                name=str(acc.get("name") or acc.get("official_name") or "Account")[:120],
                type=account_type,
                currency=currencies[str(acc_id)],
                balance=balance,
                masked_number=str(mask)[-4:] if mask else None,
                transactions=by_account.get(str(acc_id), []),
            )
        )

    return ProviderSnapshot(
        request_id=request_id,
        institution_name=institution_name,
        accounts=parsed_accounts,
    )
