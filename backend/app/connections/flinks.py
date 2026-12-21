"""Flinks banking API client (Canadian aggregator, covers banks and fintechs
like Neo Financial and EQ Bank).

Flow: the Flinks Connect iframe hands the frontend a loginId; we exchange it
for a requestId via /Authorize, then pull accounts and transactions with
/GetAccountsDetail (polling /GetAccountsDetailAsync while the job runs).
"""

import asyncio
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

_POLL_INTERVAL_SECONDS = 5


class FlinksProvider:
    def __init__(self) -> None:
        settings = get_settings()
        self._iframe = settings.flinks_connect_url
        self._test = settings.flinks_mode == "test"
        self._base = (
            f"{settings.flinks_base_url.strip().rstrip('/')}/v3/"
            f"{settings.flinks_customer_id.strip()}/BankingServices"
        )
        self._auth_key = settings.flinks_auth_key
        self._api_key = settings.flinks_api_key
        self._days = settings.flinks_days_of_transactions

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
            raise ProviderError("Flinks could not be reached. Try again later.") from None
        if not isinstance(data, dict):
            raise ProviderError("Flinks returned an incomplete response.")
        if data.get("FlinksCode") in {"INVALID_LOGIN", "MFA_REQUIRED", "QUESTION_REQUIRED"}:
            raise ProviderError("Reconnect your bank with Flinks.", code="FLINKS_LOGIN_REQUIRED")
        if response.status_code not in (200, 202, 203):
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
        if status not in (200, 203) or not isinstance(request_id, str) or not request_id:
            raise ProviderError("Flinks could not authorize this account.")
        return status, request_id

    async def portal(self, login_id: str | None = None) -> str | None:
        async with httpx.AsyncClient(timeout=25) as client:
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

    async def fetch_snapshot(self, login_id: str) -> ProviderSnapshot:
        try:
            async with asyncio.timeout(75), httpx.AsyncClient(timeout=25) as client:
                status, request_id = await self._authorize(client, login_id)
                if status == 203:
                    raise ProviderError("Reconnect your bank with Flinks.", code="FLINKS_LOGIN_REQUIRED")
                status, payload = await self._call(
                    client, "/GetAccountsDetail", body={
                        "RequestId": request_id, "WithBalance": True, "WithTransactions": True,
                        "DaysOfTransactions": self._days,
                    },
                )
                while status == 202:
                    await asyncio.sleep(_POLL_INTERVAL_SECONDS)
                    status, payload = await self._call(
                        client, f"/GetAccountsDetailAsync/{quote(request_id, safe='')}", poll=True
                    )
        except TimeoutError:
            raise ProviderError("Flinks is still preparing the account. Sync again shortly.") from None
        if status != 200:
            raise ProviderError("Reconnect your bank with Flinks.", code="FLINKS_LOGIN_REQUIRED")
        snapshot = _parse_snapshot(request_id, payload)
        if not snapshot.accounts:
            raise ProviderError("Flinks returned no accounts. Try syncing again.")
        return snapshot


def _parse_transaction(raw: dict[str, Any], currency: str) -> ProviderTransaction | None:
    external_id = raw.get("Id")
    raw_date = raw.get("Date")
    if not external_id or not raw_date:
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
        external_id=str(external_id),
        date=when,
        description=str(raw.get("Description") or ""),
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
        category = str(raw.get("Category") or "Unknown")
        if category.lower() in {"creditcard", "credit card", "loan", "mortgage"} and balance is not None:
            balance = -abs(balance)
        accounts.append(
            ProviderAccount(
                external_id=str(external_id),
                name=str(raw.get("Title") or raw.get("Category") or "Account"),
                type=category[:40],
                currency=currency,
                balance=balance,
                masked_number=str(raw.get("AccountNumber") or "")[-4:] or None,
                transactions=transactions,
            )
        )
    return ProviderSnapshot(
        request_id=request_id,
        institution_name=payload.get("Institution"),
        accounts=accounts,
    )
