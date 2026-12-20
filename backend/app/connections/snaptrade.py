"""SnapTrade brokerage aggregator (Wealthsimple, IBKR, …).

Commercial API: one SnapTrade user per Woney user. Connection login ids:
  snaptrade:{authorization_id}:{snaptrade_user_id}:{user_secret}

Account balance = total equity (cash + positions) for net worth.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.connections.provider import (
    ProviderAccount,
    ProviderError,
    ProviderHolding,
    ProviderSnapshot,
    ProviderTransaction,
    currency_code,
    decimal_or_none,
)
from app.core.config import get_settings
from app.core.security import decrypt_secret, encrypt_secret
from app.users.models import User

LOGIN_PREFIX = "snaptrade:"

# SnapTrade integration slugs: https://support.snaptrade.com/brokerages
BROKER_SLUGS = {
    "wealthsimple": "WEALTHSIMPLETRADE",
    "ibkr": "INTERACTIVE-BROKERS-FLEX",
    "interactive-brokers": "INTERACTIVE-BROKERS-FLEX",
}


def encode_login_id(authorization_id: str, user_id: str, user_secret: str) -> str:
    return f"{LOGIN_PREFIX}{authorization_id}:{user_id}:{user_secret}"


def parse_login_id(login_id: str) -> tuple[str, str, str]:
    if not login_id.startswith(LOGIN_PREFIX):
        raise ProviderError("Not a SnapTrade connection")
    rest = login_id.removeprefix(LOGIN_PREFIX)
    parts = rest.split(":", 2)
    if len(parts) != 3 or not all(parts):
        raise ProviderError("Invalid SnapTrade connection credentials")
    return parts[0], parts[1], parts[2]


def _client():
    settings = get_settings()
    if not settings.snaptrade_configured:
        raise ProviderError("SnapTrade is not configured")
    from snaptrade_client import SnapTrade, SnapTradeAuth

    return SnapTrade(
        auth=SnapTradeAuth.commercial_api_key(
            consumer_key=settings.snaptrade_consumer_key,
            client_id=settings.snaptrade_client_id,
        )
    )


def _body(resp: Any) -> Any:
    if resp is None:
        return None
    if hasattr(resp, "body"):
        return resp.body
    return resp


async def ensure_snaptrade_user(db: AsyncSession, user: User) -> tuple[str, str]:
    """Register SnapTrade user if needed; return (user_id, user_secret)."""
    if user.snaptrade_user_id and user.snaptrade_user_secret_encrypted:
        return user.snaptrade_user_id, decrypt_secret(user.snaptrade_user_secret_encrypted)

    settings = get_settings()
    if not settings.snaptrade_configured:
        raise ProviderError("SnapTrade is not configured")

    snaptrade_user_id = str(user.id)
    client = _client()

    def _register() -> dict:
        try:
            resp = client.authentication.register_snap_trade_user(user_id=snaptrade_user_id)
            body = _body(resp)
            if not isinstance(body, dict) or not body.get("userSecret"):
                raise ProviderError("SnapTrade registration returned no user secret")
            return body
        except ProviderError:
            raise
        except Exception as exc:  # noqa: BLE001 — normalize SDK errors
            msg = str(exc)
            if "already" in msg.lower() or "409" in msg:
                raise ProviderError(
                    "SnapTrade user already exists but secret is missing. Contact support."
                ) from exc
            raise ProviderError("Could not register brokerage user") from exc

    body = await asyncio.to_thread(_register)
    secret = str(body["userSecret"])
    user.snaptrade_user_id = str(body.get("userId") or snaptrade_user_id)
    user.snaptrade_user_secret_encrypted = encrypt_secret(secret)
    await db.commit()
    await db.refresh(user)
    return user.snaptrade_user_id, secret


async def create_portal_url(
    *,
    user_id: str,
    user_secret: str,
    custom_redirect: str | None = None,
    broker: str | None = None,
    reconnect: str | None = None,
) -> str:
    client = _client()
    kwargs: dict[str, Any] = {
        "user_id": user_id,
        "user_secret": user_secret,
        "connection_type": "read",
        "immediate_redirect": True,
    }
    if custom_redirect:
        kwargs["custom_redirect"] = custom_redirect
    if broker:
        slug = BROKER_SLUGS.get(broker.strip().lower(), broker.strip().upper())
        kwargs["broker"] = slug
    if reconnect:
        kwargs["reconnect"] = reconnect

    def _login() -> str:
        try:
            resp = client.authentication.login_snap_trade_user(**kwargs)
        except Exception as exc:
            raise ProviderError("Could not open the brokerage portal") from exc
        body = _body(resp)
        if isinstance(body, str) and body.startswith("https://"):
            return body
        if isinstance(body, dict):
            for key in ("redirectURI", "redirectUri", "loginLink", "url"):
                if str(body.get(key)).startswith("https://"):
                    return str(body[key])
        raise ProviderError("SnapTrade did not return a connection portal URL")

    return await asyncio.to_thread(_login)


async def list_authorizations(*, user_id: str, user_secret: str) -> list[dict]:
    client = _client()

    def _list() -> list[dict]:
        try:
            resp = client.connections.list_brokerage_authorizations(
                user_id=user_id, user_secret=user_secret
            )
        except Exception as exc:
            raise ProviderError("Could not retrieve brokerage connections") from exc
        body = _body(resp)
        if isinstance(body, list):
            return [b for b in body if isinstance(b, dict)]
        return []

    return await asyncio.to_thread(_list)


def _institution_name(auth: dict | None) -> str | None:
    if not auth:
        return None
    brokerage = auth.get("brokerage") or {}
    if isinstance(brokerage, dict):
        return brokerage.get("name") or brokerage.get("slug")
    return auth.get("name")


def _parse_activity_date(raw: Any) -> date | None:
    if raw is None:
        return None
    text = str(raw)
    try:
        if "T" in text:
            return datetime.fromisoformat(text.replace("Z", "+00:00")).date()
        return date.fromisoformat(text[:10])
    except ValueError:
        return None


def _holding_from_position(pos: dict) -> ProviderHolding:
    symbol = pos.get("instrument") or pos.get("symbol") or pos.get("universal_symbol") or pos.get("ticker")
    wrapper = symbol if isinstance(symbol, dict) else {"symbol": symbol}
    nested = wrapper.get("symbol")
    security = nested if isinstance(nested, dict) else wrapper
    ticker = security.get("raw_symbol") or security.get("symbol") or security.get("ticker")
    ext = wrapper.get("id") or security.get("id") or ticker
    name = security.get("description") or security.get("name") or wrapper.get("description")
    qty = decimal_or_none(pos.get("units", pos.get("quantity", pos.get("open_quantity"))))
    if not ext or qty is None:
        raise ProviderError("Incomplete brokerage position. Try syncing again.")
    price = decimal_or_none(pos.get("price"))
    value = decimal_or_none(pos.get("market_value", pos.get("value")))
    if value is None and price is not None:
        kind = security.get("kind")
        if kind == "option":
            multiplier = decimal_or_none(security.get("multiplier"))
            if multiplier is not None:
                value = qty * price * multiplier
        elif kind in {None, "stock", "preferred_stock", "adr", "etf", "mutualfund", "cef", "crypto"}:
            value = qty * price
        # For futures, bonds, CFDs and other instruments, a quote multiplied
        # by quantity need not be market value. Leave unreported values empty.
    return ProviderHolding(
        external_id=str(ext)[:128],
        symbol=str(ticker or ext)[:64],
        name=str(name)[:200] if name else None,
        quantity=qty,
        price=price,
        market_value=value,
        currency=currency_code(pos.get("currency") or security.get("currency")),
    )


def _read_positions(info, params: dict) -> tuple[list[ProviderHolding], list[ProviderHolding]]:
    as_of = None
    # The unified response includes derivative positions as well as equities.
    get_all = getattr(info, "get_all_account_positions", None)
    if get_all is not None:
        payload = _body(get_all(**params))
        rows = payload.get("results")
        timestamp = (payload.get("data_freshness") or {}).get("as_of")
        if timestamp:
            as_of = datetime.fromisoformat(str(timestamp).replace("Z", "+00:00"))
    else:
        rows = _body(info.get_user_account_positions(**params))
    if not isinstance(rows, list):
        raise ProviderError("Could not read brokerage positions")
    holdings = []
    noncash = []
    seen = set()
    for pos in rows:
        h = _holding_from_position(pos)
        if h.external_id in seen:
            raise ProviderError("Duplicate brokerage position. Try syncing again.")
        seen.add(h.external_id)
        h.as_of = as_of
        holdings.append(h)
        # SnapTrade also includes money-market cash equivalents in cash.
        if not pos.get("cash_equivalent") and (pos.get("instrument") or {}).get("kind") != "cash":
            noncash.append(h)
    return holdings, noncash


def _fallback_balance(
    rows: list, noncash: list[ProviderHolding], currency: str
) -> tuple[Decimal | None, str]:
    """Only reconstruct a balance from complete, same-currency components."""
    if not isinstance(rows, list) or not rows:
        return None, currency
    values = [(h.currency, h.market_value) for h in noncash]
    for row in rows:
        cash = row.get("cash")
        if isinstance(cash, dict):
            cash = cash.get("amount")
        values.append((currency_code(row.get("currency")), decimal_or_none(cash)))
    codes = {code for code, _ in values}
    if currency == "XXX" and len(codes) == 1:
        currency = next(iter(codes))
    if currency == "XXX" or codes != {currency}:
        return None, currency
    total = Decimal(0)
    for _, value in values:
        if value is None:
            return None, currency
        total += value
    return total, currency


def _activities(info, params: dict) -> list[ProviderTransaction]:
    end = datetime.now(UTC).date()
    start = end - timedelta(days=365)
    transactions = []
    offset = 0
    while True:
        page = _body(info.get_account_activities(
            **params, start_date=start, end_date=end, offset=offset, limit=1000
        ))
        rows = page.get("data", page.get("activities")) if isinstance(page, dict) else page
        if not isinstance(rows, list):
            raise ProviderError("Could not read brokerage activity")
        for act in rows:
            d = _parse_activity_date(
                act.get("trade_date") or act.get("settlement_date") or act.get("date")
            )
            # The provider reports signed cash impact. A reversal may carry
            # the opposite sign of the original transaction type. Never
            # synthesize a cash movement from units times a quote.
            amount = decimal_or_none(act.get("amount", act.get("net_cash")))
            if d is None or not amount:
                continue
            key = act.get("id") or act.get("external_reference_id")
            if not key:
                fields = (params["account_id"], d, act.get("type"), act.get("description"), amount)
                key = str(uuid.uuid5(uuid.NAMESPACE_URL, str(fields)))
            transactions.append(ProviderTransaction(
                external_id=str(key)[:64],
                date=d,
                description=str(act.get("description") or act.get("type") or "Brokerage activity")[:500],
                amount=amount,
                currency=currency_code(act.get("currency")),
            ))
        pagination = page.get("pagination") if isinstance(page, dict) else None
        if not pagination:
            return transactions
        if int(pagination.get("offset", offset)) != offset:
            raise ProviderError("Inconsistent brokerage activity pages")
        offset += len(rows)
        if offset >= int(pagination["total"]):
            return transactions
        if not rows:
            raise ProviderError("Incomplete brokerage activity history")


def _brokerage_account(info, acct: dict, credentials: dict) -> ProviderAccount:
    params = dict(credentials, account_id=acct["id"])
    # account.balance.total is the broker's reported market value. It
    # already includes cash. Zero is authoritative too.
    total = (acct.get("balance") or {}).get("total") or {}
    currency = currency_code(total.get("currency") or acct.get("currency"))
    amount = decimal_or_none(total.get("amount"))
    sync = (acct.get("sync_status") or {}).get("holdings") or {}
    holdings = None
    if not sync.get("holdings_unavailable"):
        if sync.get("initial_sync_completed") is False:
            raise ProviderError("Your brokerage is preparing positions. Try syncing again shortly.")
        holdings, noncash = _read_positions(info, params)
        if amount is None:
            cash = _body(info.get_user_account_balance(**params))
            amount, currency = _fallback_balance(cash, noncash, currency)
    return ProviderAccount(
        external_id=str(acct["id"])[:64],
        name=str(acct.get("name") or (acct.get("meta") or {}).get("name") or "Investment account")[:120],
        type="investment",
        currency=currency,
        balance=amount,
        transactions=_activities(info, params),
        holdings=holdings,
    )


class SnapTradeProvider:
    """Only replace a snapshot after all of the provider requests succeed."""

    async def fetch_snapshot(self, login_id: str) -> ProviderSnapshot:
        authorization_id, user_id, user_secret = parse_login_id(login_id)
        credentials = {"user_id": user_id, "user_secret": user_secret}
        auths = await list_authorizations(**credentials)
        auth = next((a for a in auths if str(a.get("id")) == authorization_id), None)
        if auth is None or auth.get("disabled"):
            raise ProviderError("Reconnect the brokerage before syncing.")
        info = _client().account_information

        def _fetch() -> ProviderSnapshot:
            try:
                rows = _body(info.list_user_accounts(**credentials))
                accounts = []
                for acct in rows:
                    ref = acct.get("brokerage_authorization") or acct.get("brokerage_authorization_id")
                    if str(ref) != authorization_id:
                        continue
                    accounts.append(_brokerage_account(info, acct, credentials))
                if not accounts:
                    raise ProviderError("No linked accounts are ready. Try syncing again shortly.")
                return ProviderSnapshot(
                    request_id=str(uuid.uuid4()),
                    institution_name=_institution_name(auth) or "Brokerage",
                    accounts=accounts,
                )
            except ProviderError:
                raise
            except Exception as exc:
                # Keep the previous snapshot intact on partial provider failures.
                raise ProviderError("Could not sync brokerage account") from exc

        return await asyncio.to_thread(_fetch)
