"""Flinks banking API client (Canadian aggregator, covers banks and fintechs
like Neo Financial and EQ Bank).

Flow: the Flinks Connect iframe hands the frontend a loginId; we exchange it
for a requestId via /Authorize, then pull accounts and transactions with
/GetAccountsDetail (polling /GetAccountsDetailAsync while the job runs).
"""

import asyncio
import hashlib
import json
import logging
import re
import time
import uuid
from dataclasses import dataclass, field
from datetime import date
from typing import Any
from urllib.parse import quote, urlencode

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

_POLL_INTERVAL_SECONDS = 10
_MAX_POLLS = 3
_PENDING_LIFETIME = 30 * 60
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class FlinksLogin:
    """Instance binding and short-lived work state inside the encrypted bank field."""

    instance: str
    login_id: str = field(repr=False)
    job: str | None = field(default=None, repr=False)
    started: int = 0

    def encode(self) -> str:
        return "flinks:" + json.dumps([self.instance, self.login_id, self.job, self.started])

    def clear_job(self) -> "FlinksLogin":
        return FlinksLogin(self.instance, self.login_id)


class FlinksPending(ProviderError):
    def __init__(self, login: FlinksLogin):
        super().__init__("Flinks is preparing your transactions.", code="FLINKS_PENDING")
        self.login = login


def _safe_id(value: object) -> str:
    key = str(value)
    return key if len(key) <= 64 else hashlib.sha256(key.encode()).hexdigest()


def _account_type(raw: dict) -> str:
    # Flinks uses LoanPersonal as well as human-readable product names.
    # Prefer provider classifications and never infer debt from a nickname suffix.
    for key in ("Type", "AccountType", "Category", "Title"):
        normalized = re.sub(r"[^a-z]", "", str(raw.get(key) or "").lower())
        if normalized in {"credit", "creditcard", "creditline", "lineofcredit", "heloc"} or (
            key != "Title" and normalized.endswith(("creditcard", "lineofcredit"))
        ):
            return "credit"
        if normalized in {"loan", "loans", "mortgage", "mortgages", "personalloan"} or (
            key != "Title" and (
                normalized.startswith(("loan", "mortgage"))
                or normalized.endswith(("loan", "mortgage"))
            )
        ):
            return "loan"
        if normalized in {"checking", "chequing"}:
            return "chequing"
        if normalized in {"saving", "savings"}:
            return "savings"
        if normalized in {"investment", "investments", "brokerage"}:
            return "investment"
    for value in (raw.get("Type"), raw.get("Category")):
        if isinstance(value, str) and value.strip().lower() not in {"", "unknown", "operations"}:
            return value.strip()[:40]
    if str(raw.get("Title") or "").strip().lower() == "business account":
        return "business"
    return "other"



class FlinksProvider:
    def __init__(self) -> None:
        settings = get_settings()
        self._iframe = settings.flinks_connect_url
        self._test = settings.flinks_mode == "test"
        self._base = (
            f"{settings.flinks_base_url.strip().lower().rstrip('/')}/v3/"
            f"{settings.flinks_customer_id.strip().lower()}/BankingServices"
        )
        self._auth_key = settings.flinks_auth_key
        self._api_key = settings.flinks_api_key
        self._days = settings.flinks_days_of_transactions

    def bind(self, login_id: str) -> FlinksLogin:
        if not self._iframe:
            raise ProviderError("Flinks is unavailable. Import a statement instead.")
        return FlinksLogin(self._base, str(uuid.UUID(login_id)))

    def decode(self, stored: str) -> FlinksLogin:
        # Untagged, pre-integration rows have no provable issuing instance.
        # Never send a real bank login to a public test instance or vice versa.
        if stored.startswith("flinks:") and self._iframe:
            try:
                login = FlinksLogin(*json.loads(stored[7:]))
                if login.instance == self._base and str(uuid.UUID(login.login_id)) == login.login_id:
                    return login
            except (TypeError, ValueError, AttributeError):
                pass
        raise ProviderError("This connection belongs to a different Flinks setup.")

    async def _call(self, client: httpx.AsyncClient, path: str, *, token=None, body=None, poll=False):
        if not self._iframe:
            raise ProviderError("Flinks is unavailable. Import a statement instead.")
        headers = {"Accept": "application/json", "Content-Type": "application/json"}
        if token:
            headers["flinks-auth-key"] = token
        else:
            headers["x-api-key"] = self._api_key
        try:
            response = await client.request("GET" if poll else "POST", self._base + path,
                                            json=body, headers=headers)
            data = response.json() if response.content else {}
        except (httpx.HTTPError, ValueError):
            logger.warning("Flinks %s transport or format error", path.split("/")[1])
            raise ProviderError("Flinks could not be reached. Try again later.") from None
        if not isinstance(data, dict):
            raise ProviderError("Flinks returned an incomplete response.")
        code = data.get("FlinksCode")
        # A 203 may include a challenge and RequestId used to reopen Connect.
        if response.status_code != 203 and code in (
            "INVALID_LOGIN", "MFA_REQUIRED", "QUESTION_REQUIRED", "INVALID_PASSWORD",
            "INVALID_SECURITY_RESPONSE", "LOGIN_NOT_FOUND", "LOGIN_DISABLED",
        ):
            raise ProviderError("Reconnect your bank with Flinks.", code="FLINKS_LOGIN_REQUIRED")
        if response.status_code not in (200, 202, 203):
            reason = code if code in ("INVALID_TOKEN", "INVALID_REQUEST", "UNAUTHORIZED",
                                      "SESSION_EXPIRED", "INVALID_REQUEST_ID") else "rejected"
            logger.warning("Flinks %s HTTP %d %s", path.split("/")[1], response.status_code, reason)
            raise ProviderError("Flinks could not complete the request. Try connecting again.")
        return response.status_code, data

    async def _token(self, client):
        _, payload = await self._call(client, "/GenerateAuthorizeToken", token=self._auth_key)
        token = payload.get("Token")
        if not token or not isinstance(token, str):
            raise ProviderError("Flinks could not start a session. Please try again.")
        return token

    async def _authorize(self, client, login_id: str, *, reconnect=False):
        body = {"LoginId": login_id, "MostRecentCached": not reconnect}
        if reconnect:
            body.update(Save=True, directRefresh=True)
        status, payload = await self._call(
            client, "/Authorize", token=await self._token(client), body=body,
        )
        request_id = payload.get("RequestId")
        if (status not in (200, 203) or not isinstance(request_id, str)
                or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", request_id)):
            raise ProviderError("Flinks could not authorize this account.")
        return status, request_id

    async def portal(self, login_id: str | None = None) -> str | None:
        async with httpx.AsyncClient(timeout=25, trust_env=False) as client:
            params = {"closeEnable": "true", "jsRedirect": "true"}
            if self._test:
                params["demo"] = "true"
            if login_id:
                status, request_id = await self._authorize(client, login_id, reconnect=True)
                if status == 200:
                    return None
                params["requestId"] = request_id
            params["authorizeToken"] = await self._token(client)
            return f"{self._iframe}?{urlencode(params)}"

    async def fetch_snapshot(self, stored: str) -> ProviderSnapshot:
        login = self.decode(stored)
        polling = bool(login.job and 0 <= time.time() - login.started < _PENDING_LIFETIME)
        try:
            async with asyncio.timeout(70), httpx.AsyncClient(timeout=22, trust_env=False) as client:
                if polling:
                    status, payload = 202, {}
                else:
                    status, request_id = await self._authorize(client, login.login_id)
                    if status == 203:
                        raise ProviderError("Reconnect with Flinks.", code="FLINKS_LOGIN_REQUIRED")
                    status, payload = await self._call(
                        client, "/GetAccountsDetail", body={
                            "RequestId": request_id,
                            "WithAccountIdentity": False,
                            "WithKYC": False,
                            "WithTransactions": True,
                            "DaysOfTransactions": self._days,
                        },
                    )
                    login = FlinksLogin(login.instance, login.login_id, request_id, int(time.time()))
                for attempt in range(_MAX_POLLS):
                    if status != 202:
                        break
                    if attempt or not polling:
                        await asyncio.sleep(_POLL_INTERVAL_SECONDS)
                    status, payload = await self._call(
                        client, f"/GetAccountsDetailAsync/{quote(login.job, safe='')}", poll=True
                    )
        except TimeoutError:
            if login.job:
                raise FlinksPending(login) from None
            raise ProviderError("Flinks is taking too long. Try again shortly.") from None
        if status == 202:
            raise FlinksPending(login)
        if status != 200:
            raise ProviderError("Reconnect your bank with Flinks.", code="FLINKS_LOGIN_REQUIRED")
        snapshot = _parse_snapshot(login.job or "", payload)
        if not snapshot.accounts:
            raise ProviderError("Flinks returned no accounts. Try syncing again.")
        if self._test:
            name = str(snapshot.institution_name or "").lower().replace(" ", "")
            if name != "flinkscapital":
                raise ProviderError("Only Flinks Capital is supported in Toolbox.")
            snapshot.institution_name = "Flinks Capital"
        return snapshot


def _parse_transaction(raw: dict[str, Any], currency: str) -> ProviderTransaction | None:
    external_id = raw.get("Id")
    raw_date = raw.get("Date")
    if not external_id or not raw_date or raw.get("Pending") or raw.get("IsPending"):
        return None
    credit = decimal_or_none(raw.get("Credit"))
    debit = decimal_or_none(raw.get("Debit"))
    if credit and debit:
        return None
    try:
        when = date.fromisoformat(str(raw_date)[:10])
    except ValueError:
        return None
    if credit is not None and (credit or not debit):
        amount = credit
    elif debit is not None:
        amount = -abs(debit)
    else:
        return None
    return ProviderTransaction(
        external_id=_safe_id(external_id),
        date=when,
        description=str(raw.get("Description") or "Transaction")[:500],
        amount=amount,
        currency=currency,
        balance=decimal_or_none(raw.get("Balance")),
    )


def _parse_snapshot(request_id: str, payload: dict[str, Any]) -> ProviderSnapshot:
    accounts: list[ProviderAccount] = []
    for raw in payload.get("Accounts") or []:
        external_id = raw.get("Id")
        if not external_id:
            continue
        currency = currency_code(raw.get("Currency"))
        balance = decimal_or_none((raw.get("Balance") or {}).get("Current"))
        transactions = [
            parsed
            for t in raw.get("Transactions") or []
            if (parsed := _parse_transaction(t, currency)) is not None
        ]
        category = _account_type(raw)
        if category in {"credit", "loan"} and balance is not None:
            balance = -abs(balance)
        accounts.append(
            ProviderAccount(
                external_id=_safe_id(external_id),
                name=str(raw.get("Title") or raw.get("Type") or raw.get("Category") or "Account")[:120],
                type=category[:40],
                currency=currency,
                balance=balance,
                masked_number=str(raw.get("AccountNumber") or "")[-4:] or None,
                transactions=transactions,
            )
        )
    return ProviderSnapshot(
        request_id=request_id,
        institution_name=str(payload.get("Institution") or payload.get("InstitutionName") or "")[:120] or None,
        accounts=accounts,
    )
