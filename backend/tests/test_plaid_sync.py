"""Offline Plaid lifecycle tests. All account and transaction data are synthetic."""

from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import pytest
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from app.connections import service
from app.connections.models import Account, BankConnection, Transaction
from app.connections.plaid import PlaidProvider
from app.connections.provider import ProviderError
from app.core.config import get_settings
from app.core.database import get_db
from app.core.security import decrypt_secret, encrypt_secret
from app.enrichment.models import TransactionEnrichment
from app.households.models import Household
from app.main import app
from app.metrics.service import net_worth
from app.notifications.service import sync_all_connections


def txn(key, amount=8, **fields):
    return {
        "transaction_id": key, "account_id": "chequing", "amount": amount,
        "date": date.today().isoformat(), "name": "Coffee", "pending": False, **fields,
    }


def page(cursor, *, added=(), modified=(), removed=(), more=False,
         status="HISTORICAL_UPDATE_COMPLETE"):
    return {
        "next_cursor": cursor, "has_more": more, "transactions_update_status": status,
        "added": list(added), "modified": list(modified),
        "removed": [{"transaction_id": key} for key in removed],
    }


@pytest.fixture
async def bank(client, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "plaid_env", "sandbox")
    monkeypatch.setattr(settings, "plaid_client_id", "fixture")
    monkeypatch.setattr(settings, "plaid_secret", "fixture")
    async for db in app.dependency_overrides[get_db]():
        household = Household(name="Test bank household")
        db.add(household)
        await db.flush()
        connection = await service.create_connection(
            db, household.id, "access-sandbox-synthetic", provider="plaid",
            institution_name="Test Bank", plaid_item_id="example",
            plaid_env="sandbox", plaid_institution_id="ins_example",
        )
        yield db, connection


@pytest.fixture
def feed(monkeypatch):
    queue, cursors = [], []
    item = {"item_id": "example", "institution_id": "ins_example"}

    async def post(self, path, body):
        assert body["access_token"] == "access-sandbox-synthetic"
        if path == "/accounts/get":
            return {"accounts": [
                {"account_id": "chequing", "type": "depository", "mask": "12345678",
                 "balances": {"current": 75, "iso_currency_code": "CAD"}},
                {"account_id": "savings", "balances": {"current": 25, "iso_currency_code": "CAD"}},
            ], "item": item}
        assert path == "/transactions/sync"
        assert body["count"] == 500
        assert body["options"]["personal_finance_category_version"] == "v2"
        cursors.append(body.get("cursor"))
        result = queue.pop(0)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(PlaidProvider, "_post", post)
    return queue, cursors, item


async def test_sync_restarts_on_mutation_preserves_corrections_and_deletes(bank, feed):
    db, connection = bank
    queue, cursors, _ = feed
    queue.extend([
        page("p1", added=[txn("unsettled", pending=True), txn("coffee")], more=True),
        page("initial", added=[txn("removed"), txn("income", -22)]),
        page("invalidated", added=[txn("discard")], more=True),
        ProviderError("Mutation", code="TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION"),
        page("p2", removed=["removed", "unsettled"], more=True),
        page("done", modified=[txn("coffee", 9, name="Changed merchant")],
             added=[txn("posted", pending_transaction_id="unsettled")]),
        page("done", added=[txn("posted")], removed=["removed"]),
    ])
    await service.sync_connection(db, connection, PlaidProvider())
    assert connection.status == "active"
    assert connection.plaid_cursor != "initial" and decrypt_secret(connection.plaid_cursor) == "initial"
    assert (await net_worth(db, connection.household_id))["total"] == 100
    before = {t.external_id: t for t in await db.scalars(select(Transaction))}
    assert set(before) == {"coffee", "income", "removed"}
    assert before["income"].amount == 22 and before["coffee"].amount == -8
    assert before["coffee"].currency == "CAD" and "Coffee" not in before["coffee"].raw_description
    correction = await db.scalar(select(TransactionEnrichment).where(
        TransactionEnrichment.transaction_id == before["coffee"].id
    ))
    correction.stage = "user_correction"
    await db.commit()
    for _ in range(2):
        await service.sync_connection(db, connection, PlaidProvider())
    after = {t.external_id: t for t in await db.scalars(select(Transaction))}
    assert set(after) == {"coffee", "income", "posted"}
    assert after["coffee"].id == before["coffee"].id and after["coffee"].amount == -9
    assert service.transaction_plaintext_description(after["coffee"]) == "Changed merchant"
    enrichments = (await db.scalars(select(TransactionEnrichment))).all()
    assert {e.transaction_id for e in enrichments} == {t.id for t in after.values()}
    assert correction in enrichments and correction.stage == "user_correction"
    assert cursors == [None, "p1", "initial", "invalidated", "initial", "p2", "done"]
    assert decrypt_secret(connection.plaid_cursor) == "done"


async def test_enrichment_failure_rolls_back_every_page_and_cursor(bank, feed, monkeypatch):
    db, connection = bank
    queue, cursors, _ = feed
    queue.append(page("stable", added=[txn("keep")]))
    await service.sync_connection(db, connection, PlaidProvider())
    queue.extend([
        page("middle", removed=["keep"], more=True),
        page("bad", added=[txn("discard")]), page("retry", added=[txn("retry")]),
    ])

    async def fail(*args):
        raise ValueError("synthetic error")

    with monkeypatch.context() as patch:
        patch.setattr(service, "enrich_transactions", fail)
        with pytest.raises(ProviderError, match="Could not refresh"):
            await service.sync_connection(db, connection, PlaidProvider())
    assert connection.status == "error"
    assert decrypt_secret(connection.plaid_cursor) == "stable"
    assert (await db.scalars(select(Transaction.external_id))).all() == ["keep"]
    await service.sync_connection(db, connection, PlaidProvider())
    assert cursors == [None, "stable", "middle", "stable"]


@pytest.mark.parametrize("invalid", [
    page("bad", added=[txn("malformed", amount="unknown")]),
    page("bad", added=[txn("wrong", account_id="unknown")]),
    page("", more=True), {"next_cursor": "invalid", "has_more": False},
])
async def test_unusable_page_does_not_advance_cursor(bank, feed, invalid):
    db, connection = bank
    feed[0].append(invalid)
    with pytest.raises(ProviderError, match="incomplete"):
        await service.sync_connection(db, connection, PlaidProvider())
    assert connection.plaid_cursor is None and connection.status == "error"
    assert await db.scalar(select(Account)) is None


async def test_pending_initial_import_reauth_and_recovery(bank, feed):
    db, connection = bank
    queue, cursors, item = feed
    queue.extend([
        ProviderError("Not ready", code="PRODUCT_NOT_READY"),
        page("", status="NOT_READY"),
        page("recent", added=[txn("recent")], status="INITIAL_UPDATE_COMPLETE"),
        page("history", added=[txn("historical")]),
        ProviderError("Login", code="ITEM_LOGIN_REQUIRED"),
        page("recovered"), page("renew"), page("repaired"), page("still-ready"),
    ])
    for expected in [None, None, "recent"]:
        result = await sync_all_connections(db, PlaidProvider())
        assert result == {"synced": 0, "failed": 0}
        assert connection.status == "pending"
        assert (decrypt_secret(connection.plaid_cursor) if connection.plaid_cursor else None) == expected
    assert (await sync_all_connections(db, PlaidProvider()))["synced"] == 1
    assert connection.status == "active"
    assert (await sync_all_connections(db, PlaidProvider()))["failed"] == 1
    await db.refresh(connection)
    assert connection.status == "reauth" and decrypt_secret(connection.plaid_cursor) == "history"
    await service.sync_connection(db, connection, PlaidProvider())
    assert connection.status == "active" and cursors[-1] == "history"
    item["consent_expiration_time"] = (datetime.now(UTC) + timedelta(days=2)).isoformat()
    await service.sync_connection(db, connection, PlaidProvider())
    assert connection.status == "reauth"
    del item["consent_expiration_time"]
    await service.sync_connection(db, connection, PlaidProvider())
    await service.sync_connection(db, connection, PlaidProvider(), plaid_warning_iat=1)
    assert connection.status == "active"


async def test_environment_isolation_and_legacy_upgrade(bank, feed, monkeypatch):
    db, connection = bank
    queue, cursors, _ = feed
    queue.append(page("ready"))
    monkeypatch.setattr(get_settings(), "plaid_env", "production")
    with pytest.raises(ProviderError, match="environment"):
        await service.sync_connection(db, connection, PlaidProvider())
    connection.plaid_env = connection.plaid_item_id = connection.plaid_institution_id = None
    connection.login_id_encrypted = encrypt_secret("plaid:access-sandbox-synthetic")
    await db.commit()
    with pytest.raises(ProviderError, match="environment"):
        await service.sync_connection(db, connection, PlaidProvider())
    assert cursors == []
    monkeypatch.setattr(get_settings(), "plaid_env", "sandbox")
    await service.sync_connection(db, connection, PlaidProvider())
    assert (connection.plaid_item_id, connection.plaid_env, connection.plaid_institution_id) == (
        "example", "sandbox", "ins_example",
    )


async def test_disconnect_blocks_stale_worker_and_allows_relink(bank, feed):
    db, connection = bank
    queue, cursors, _ = feed
    queue.append(page("history", added=[txn("keep")]))
    await service.sync_connection(db, connection, PlaidProvider())
    await service.mark_plaid_disconnected(db, connection)
    assert decrypt_secret(connection.login_id_encrypted) == "" and connection.plaid_cursor is None
    assert (await net_worth(db, connection.household_id))["accounts"] == []
    assert await db.scalar(select(Transaction.external_id)) == "keep"
    assert await sync_all_connections(db, PlaidProvider()) == {"synced": 0, "failed": 0}
    with pytest.raises(ProviderError, match="disconnected"):
        await service.sync_connection(db, connection, PlaidProvider())
    assert cursors == [None]
    await service.create_connection(
        db, connection.household_id, "access-sandbox-relink", provider="plaid",
        plaid_item_id="second", plaid_env="sandbox", plaid_institution_id="ins_example",
    )


@pytest.mark.parametrize("item_id,institution", [("example", "ins_other"), ("other", "ins_example")])
async def test_unique_item_and_household_institution(bank, item_id, institution):
    db, connection = bank
    with pytest.raises(IntegrityError):
        await service.create_connection(
            db, connection.household_id, "access-sandbox-second", provider="plaid",
            plaid_item_id=item_id, plaid_env="sandbox", plaid_institution_id=institution,
        )
    await db.rollback()


async def test_refresh_reloads_cursor_and_scopes_removed_by_item(bank, feed):
    db, connection = bank
    queue, cursors, _ = feed
    other = await service.create_connection(db, connection.household_id, "other", provider="demo")
    account = Account(connection_id=other.id, external_id="chequing", name="Other",
                      type="chequing", currency="CAD", balance=Decimal("5"))
    db.add(account)
    await db.flush()
    db.add(Transaction(account_id=account.id, date=date.today(), external_id="same",
                       raw_description="Other", amount=Decimal("3")))
    await db.execute(update(BankConnection).where(BankConnection.id == connection.id)
                     .values(plaid_cursor=encrypt_secret("newer"))
                     .execution_options(synchronize_session=False))
    await db.commit()
    assert connection.plaid_cursor is None
    queue.append(page("next", removed=["same"]))
    await service.sync_connection(db, connection, PlaidProvider())
    assert cursors == ["newer"]
    assert await db.scalar(select(Transaction.account_id)) == account.id
