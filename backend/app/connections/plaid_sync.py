"""Pull a complete Plaid Item delta before changing any financial records."""

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.connections.models import Account, BankConnection, Transaction
from app.connections.plaid import PlaidProvider, _eid, _parse_plaid_snapshot
from app.connections.provider import ProviderError, ProviderSnapshot
from app.core.config import get_settings
from app.core.security import decrypt_field, decrypt_secret, encrypt_field, encrypt_secret
from app.enrichment.models import TransactionEnrichment


@dataclass
class PlaidDelta:
    snapshot: ProviderSnapshot
    removed: set[str]
    cursor: str
    status: str
    item_id: str
    institution_id: str | None


def access_token_for(connection: BankConnection) -> str:
    """Enforce the Item's environment before making any provider request."""
    settings = get_settings()
    env = settings.plaid_env.strip().lower()
    if connection.provider != "plaid" or connection.status == "disconnected":
        raise ProviderError("This bank is disconnected.")
    if not settings.plaid_configured or (connection.plaid_env and connection.plaid_env != env):
        raise ProviderError("This bank is unavailable in the current Plaid environment.")
    token = decrypt_secret(connection.login_id_encrypted).removeprefix("plaid:")
    # Pre-migration rows have no environment. Only route a legacy token when
    # its Plaid-issued prefix positively identifies the configured environment.
    if not token or (
        (not connection.plaid_env or token.startswith("access-"))
        and not token.startswith(f"access-{env}-")
    ):
        raise ProviderError("This bank is unavailable in the current Plaid environment.")
    return token


def _incomplete() -> ProviderError:
    return ProviderError("Plaid returned an incomplete update. Try syncing again.")


async def _pages(
    provider: PlaidProvider, token: str, cursor: str,
) -> tuple[list[dict[str, Any]], set[str], str, str]:
    # A transaction can change more than once in a single update. Only its
    # final posted version contributes to spending or receives enrichment.
    changes: dict[str, dict[str, Any] | None] = {}
    seen = {cursor}
    while True:
        body: dict[str, Any] = {
            "access_token": token,
            "count": 500,
            "options": {
                "personal_finance_category_version": "v2",
                "include_original_description": True,
            },
        }
        if cursor:
            body["cursor"] = cursor
        page = await provider._post("/transactions/sync", body)
        for kind in ("added", "modified", "removed"):
            if not isinstance(page.get(kind), list):
                raise _incomplete()
            for entry in page[kind]:
                if not isinstance(entry, dict) or not entry.get("transaction_id"):
                    raise _incomplete()
                key = _eid(str(entry["transaction_id"]))
                changes[key] = None if kind == "removed" or entry.get("pending") else entry

        next_cursor = page.get("next_cursor")
        if not isinstance(next_cursor, str) or not isinstance(page.get("has_more"), bool):
            raise _incomplete()
        if not page["has_more"]:
            # An empty cursor is valid while waiting for the very first pull.
            if not next_cursor and (changes or cursor):
                raise _incomplete()
            complete = page.get("transactions_update_status") == "HISTORICAL_UPDATE_COMPLETE"
            return (
                [entry for entry in changes.values() if entry is not None],
                {key for key, entry in changes.items() if entry is None},
                next_cursor,
                "active" if complete and next_cursor else "pending",
            )
        if not next_cursor or next_cursor in seen:
            raise _incomplete()
        seen.add(next_cursor)
        cursor = next_cursor


async def fetch_delta(connection: BankConnection, provider: PlaidProvider) -> PlaidDelta:
    token = access_token_for(connection)
    start = decrypt_secret(connection.plaid_cursor) if connection.plaid_cursor else ""
    for attempt in range(3):
        try:
            posted, removed, cursor, status = await _pages(provider, token, start)
            break
        except ProviderError as exc:
            # A mutated history invalidates *every* intermediate page.
            if exc.code != "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" or attempt == 2:
                raise

    # /transactions/sync may only return the accounts with new activity.
    accounts = await provider._post("/accounts/get", {"access_token": token})
    if not accounts.get("accounts"):
        raise ProviderError("Bank accounts are still being prepared.", code="PRODUCT_NOT_READY")
    item = accounts.get("item") or {}
    if not connection.plaid_item_id and not item.get("item_id"):
        item = await provider.get_item(token)
    item_id = item.get("item_id") or connection.plaid_item_id
    if not item_id or (connection.plaid_item_id and item_id != connection.plaid_item_id):
        raise _incomplete()
    if item.get("error"):
        raise ProviderError(
            "Plaid could not refresh this bank.", code=item["error"].get("error_code")
        )
    if item.get("consent_expiration_time"):
        expiry = datetime.fromisoformat(item["consent_expiration_time"])
        if expiry <= datetime.now(UTC) + timedelta(days=7):
            status = "reauth"
    institution_id = item.get("institution_id") or connection.plaid_institution_id
    name = connection.institution_name
    if institution_id and not name:
        name = await provider.get_institution_name(institution_id)
    snapshot = _parse_plaid_snapshot(
        accounts["accounts"], posted, institution_name=name,
        request_id=str(accounts.get("request_id") or "plaid"),
    )
    # A skipped invalid row must never be hidden behind an advanced cursor.
    if len(snapshot.accounts) != len(accounts["accounts"]) or sum(
        len(a.transactions) for a in snapshot.accounts
    ) != len(posted):
        raise _incomplete()
    return PlaidDelta(snapshot, removed, cursor, status, item_id, institution_id)


async def apply_delta(
    db: AsyncSession, connection: BankConnection, delta: PlaidDelta,
) -> list[Transaction]:
    """Apply inside the same transaction as the account snapshot and enrichment."""
    accounts = dict((await db.execute(
        select(Account.external_id, Account.id).where(Account.connection_id == connection.id)
    )).all())
    incoming = {
        txn.external_id: (accounts[account.external_id], txn)
        for account in delta.snapshot.accounts for txn in account.transactions
    }
    # Scope every match and removal to this Item, even across account ID changes.
    keys = list(delta.removed | incoming.keys())
    changed: list[Transaction] = []
    for offset in range(0, len(keys), 500):
        batch = keys[offset:offset + 500]
        existing = {
            row.external_id: row for row in (await db.scalars(
                select(Transaction).where(
                    Transaction.account_id.in_(accounts.values()),
                    Transaction.external_id.in_(batch),
                )
            )).all()
        }
        deleted_ids = []
        renamed_ids = []
        for key in batch:
            row = existing.get(key)
            if key in delta.removed:
                if row is not None:
                    deleted_ids.append(row.id)
                continue
            account_id, txn = incoming[key]
            if row is None:
                row = Transaction(account_id=account_id, external_id=key)
                db.add(row)
            row.account_id = account_id
            row.date, row.amount, row.currency = txn.date, txn.amount, txn.currency
            if row.id is not None:
                if decrypt_field(row.raw_description) == txn.description:
                    continue
                renamed_ids.append(row.id)
            row.raw_description = encrypt_field(txn.description) or ""
            changed.append(row)
        if deleted_ids:
            await db.execute(delete(TransactionEnrichment).where(
                TransactionEnrichment.transaction_id.in_(deleted_ids)
            ))
            await db.execute(delete(Transaction).where(Transaction.id.in_(deleted_ids)))
        if renamed_ids:
            await db.execute(delete(TransactionEnrichment).where(
                TransactionEnrichment.transaction_id.in_(renamed_ids),
                TransactionEnrichment.stage.not_in(("user_correction", "user_rule")),
            ))

    connection.plaid_item_id = delta.item_id
    connection.plaid_institution_id = delta.institution_id
    connection.plaid_env = get_settings().plaid_env.strip().lower()
    connection.plaid_cursor = encrypt_secret(delta.cursor) if delta.cursor else None
    await db.flush()
    return changed
