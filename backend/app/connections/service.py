import uuid
from datetime import UTC, date, datetime
from decimal import Decimal

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.connections import plaid_sync
from app.connections.flinks import FlinksLogin, FlinksPending, FlinksProvider
from app.connections.models import Account, BankConnection, Holding, Transaction
from app.connections.plaid import PlaidProvider
from app.connections.provider import BankProvider, ProviderError, ProviderHolding, ProviderSnapshot
from app.core.security import decrypt_field, decrypt_secret, encrypt_field, encrypt_secret
from app.enrichment.service import enrich_transactions
from app.households.models import Household, HouseholdMember

MAX_MASKED_DIGITS = 4


def transaction_plaintext_description(txn: Transaction) -> str:
    return decrypt_field(txn.raw_description) or ""


def account_plaintext_notes(account: Account) -> str | None:
    return decrypt_field(account.notes)


def sanitize_masked_number(value: str | None) -> str | None:
    """Store at most last-4 digits. Never persist full account numbers."""
    if value is None:
        return None
    digits = "".join(c for c in str(value) if c.isdigit())
    if not digits:
        return None
    if len(digits) > MAX_MASKED_DIGITS:
        digits = digits[-MAX_MASKED_DIGITS:]
    return digits


def assert_masked_number_length(value: str | None) -> None:
    """Reject values that would exceed last-4 after digit extraction (no auto-trunc)."""
    if value is None:
        return
    digits = "".join(c for c in str(value) if c.isdigit())
    if len(digits) > MAX_MASKED_DIGITS:
        raise ValueError(
            f"masked_number must be at most {MAX_MASKED_DIGITS} digits (got {len(digits)})"
        )


async def user_in_household(
    db: AsyncSession, user_id: uuid.UUID, household_id: uuid.UUID
) -> bool:
    result = await db.execute(
        select(HouseholdMember.id).where(
            HouseholdMember.household_id == household_id,
            HouseholdMember.user_id == user_id,
        )
    )
    return result.scalar_one_or_none() is not None


async def user_is_household_owner(
    db: AsyncSession, user_id: uuid.UUID, household_id: uuid.UUID
) -> bool:
    result = await db.execute(
        select(HouseholdMember.id).where(
            HouseholdMember.household_id == household_id,
            HouseholdMember.user_id == user_id,
            HouseholdMember.role == "owner",
        )
    )
    return result.scalar_one_or_none() is not None


async def create_connection(
    db: AsyncSession,
    household_id: uuid.UUID,
    login_id: str,
    *,
    provider: str = "flinks",
    commit: bool = True,
    institution_name: str | None = None,
    plaid_item_id: str | None = None,
    plaid_env: str | None = None,
    plaid_institution_id: str | None = None,
) -> BankConnection:
    connection = BankConnection(
        household_id=household_id,
        provider=provider,
        login_id_encrypted=encrypt_secret(login_id),
        institution_name=institution_name,
        plaid_item_id=plaid_item_id,
        plaid_env=plaid_env,
        plaid_institution_id=plaid_institution_id,
    )
    db.add(connection)
    if commit:
        await db.commit()
        await db.refresh(connection)
    else:
        await db.flush()
    return connection


async def link_flinks(
    db: AsyncSession, household_id: uuid.UUID, login: FlinksLogin, *, toolbox: bool,
) -> BankConnection | None:
    """Serialize the short check/insert, never the upstream call, per household."""
    await db.scalar(select(Household.id).where(Household.id == household_id).with_for_update())
    links = await db.scalars(select(BankConnection).where(
        BankConnection.household_id == household_id,
        BankConnection.provider == "flinks",
        BankConnection.status != "disconnected",
    ))
    provider = FlinksProvider()
    for existing in links:
        try:
            prior = provider.decode(decrypt_secret(existing.login_id_encrypted))
        except ProviderError:
            # A legacy or different-instance login is never sent to this instance.
            continue
        if prior.login_id == login.login_id:
            return existing
        if toolbox:
            # The shared dummy institution can issue fresh IDs on every visit.
            return None
    return await create_connection(
        db, household_id, login.encode(), provider="flinks",
        institution_name="Flinks Capital" if toolbox else None,
    )


async def mark_plaid_disconnected(db: AsyncSession, connection: BankConnection) -> BankConnection:
    return await disconnect_bank(db, connection, expected="plaid")


async def disconnect_bank(
    db: AsyncSession, connection: BankConnection, *, expected: str,
) -> BankConnection:
    """Retain local history after removal or revocation, never reusable access."""
    await db.refresh(connection, with_for_update=True)
    if connection.provider != expected or expected not in {"flinks", "plaid"}:
        raise ProviderError("The bank connection has changed.")
    connection.login_id_encrypted = encrypt_secret("")
    connection.plaid_cursor = None
    connection.status = "disconnected"
    await db.execute(
        update(Account).where(Account.connection_id == connection.id).values(balance_verified=False)
    )
    await db.commit()
    await db.refresh(connection)
    return connection


async def sync_connection(
    db: AsyncSession, connection: BankConnection, provider: BankProvider | PlaidProvider,
    *, plaid_warning_iat: int | None = None,
) -> BankConnection:
    if get_settings().public_beta and connection.provider != "demo":
        raise ProviderError("Bank synchronization is paused in the private beta.")
    is_plaid = connection.provider == "plaid"
    is_flinks = connection.provider == "flinks"
    if is_plaid or is_flinks:
        # Serialize the webhook, link and manual refresh paths per Item. Refresh
        # even a loaded ORM object to read the cursor committed by the last worker.
        await db.refresh(connection, with_for_update=True)
    if connection.status == "disconnected":
        raise ProviderError("This bank is disconnected.")
    delta = None
    flinks_login = None
    try:
        if is_plaid:
            plaid = provider if isinstance(provider, PlaidProvider) else PlaidProvider()
            delta = await plaid_sync.fetch_delta(connection, plaid)
            # Some migration warnings have no consent_expiration_time on the
            # Item. Ignore a stale signed warning after a more recent repair.
            previous = connection.last_synced_at
            if plaid_warning_iat is not None and (
                connection.status == "reauth" or previous is None
                or int(previous.replace(tzinfo=UTC).timestamp()) <= plaid_warning_iat
            ):
                delta.status = "reauth"
            snapshot = delta.snapshot
        else:
            stored = decrypt_secret(connection.login_id_encrypted)
            if is_flinks and stored.startswith("flinks:"):
                flinks_login = FlinksProvider().decode(stored)
            snapshot = await provider.fetch_snapshot(stored)
        # If account writes or enrichment fail, discard the entire batch
        # without expiring the other connections awaiting sync in this session.
        async with db.begin_nested():
            new_transactions = await _apply_snapshot(db, connection, snapshot, delta=delta)
            if len(new_transactions) <= 500:
                await enrich_transactions(db, connection.household_id, new_transactions)
            else:
                for offset in range(0, len(new_transactions), 500):
                    await enrich_transactions(
                        db, connection.household_id, new_transactions[offset:offset + 500]
                    )
    except Exception as exc:
        code = exc.code if isinstance(exc, ProviderError) else None
        if is_flinks and isinstance(exc, FlinksPending):
            # Resume the same server job, even across a process restart.
            connection.login_id_encrypted = encrypt_secret(exc.login.encode())
            connection.status = "pending"
            await db.commit()
            return connection
        if flinks_login and flinks_login.job:
            connection.login_id_encrypted = encrypt_secret(flinks_login.clear_job().encode())
        if is_plaid and code == "PRODUCT_NOT_READY":
            connection.status = "pending"
            await db.commit()
            return connection
        needs_login = (is_plaid and code == "ITEM_LOGIN_REQUIRED") or (
            is_flinks and code == "FLINKS_LOGIN_REQUIRED"
        )
        connection.status = "reauth" if needs_login else "error"
        await db.commit()
        await db.refresh(connection)
        if isinstance(exc, ProviderError):
            raise
        raise ProviderError("Could not refresh this connection. Try syncing again.") from exc
    if flinks_login and flinks_login.job:
        connection.login_id_encrypted = encrypt_secret(flinks_login.clear_job().encode())
    connection.institution_name = snapshot.institution_name
    connection.status = delta.status if delta else "active"
    connection.last_synced_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(connection)
    return connection


async def _apply_snapshot(
    db: AsyncSession, connection: BankConnection, snapshot: ProviderSnapshot,
    *, delta: plaid_sync.PlaidDelta | None = None,
) -> list[Transaction]:
    new_transactions: list[Transaction] = []
    existing_accounts = {
        a.external_id: a
        for a in (
            await db.execute(select(Account).where(Account.connection_id == connection.id))
        ).scalars()
    }
    if len({a.external_id for a in snapshot.accounts}) != len(snapshot.accounts):
        raise ProviderError("Duplicate accounts in provider snapshot. Try syncing again.")
    for provider_account in snapshot.accounts:
        account = existing_accounts.get(provider_account.external_id)
        if account is None:
            account = Account(
                connection_id=connection.id,
                external_id=provider_account.external_id,
                name=provider_account.name,
                type=provider_account.type,
                currency=provider_account.currency,
                balance=provider_account.balance,
                masked_number=sanitize_masked_number(provider_account.masked_number),
            )
            db.add(account)
            await db.flush()
        else:
            account.name = provider_account.name
            account.type = provider_account.type
            account.balance = provider_account.balance
            account.balance_verified = True
            account.currency = provider_account.currency

        if delta is not None:
            # Plaid removals are Item-scoped. Apply changes once all account
            # rows exist, including accounts first seen in this update.
            continue
        existing_ids = {
            row
            for row in (
                await db.execute(
                    select(Transaction.external_id).where(Transaction.account_id == account.id)
                )
            ).scalars()
        }
        for txn in provider_account.transactions:
            if txn.external_id in existing_ids:
                continue
            existing_ids.add(txn.external_id)
            row = Transaction(
                account_id=account.id,
                external_id=txn.external_id,
                date=txn.date,
                raw_description=encrypt_field(txn.description) or "",
                amount=txn.amount,
                currency=txn.currency,
                balance_after=txn.balance,
            )
            db.add(row)
            new_transactions.append(row)

        if provider_account.holdings is not None:
            await _upsert_holdings(db, account, provider_account.holdings)
    # Some institutions stop returning a closed or unlinked account. Keep
    # its history; a connection-wide success must not renew the old value.
    if connection.provider in {"plaid", "snaptrade", "flinks"}:
        for returned in snapshot.accounts:
            existing_accounts.pop(returned.external_id, None)
        for missing in existing_accounts.values():
            missing.balance_verified = False
    await db.flush()
    if delta is not None:
        return await plaid_sync.apply_delta(db, connection, delta)
    return new_transactions


async def _upsert_holdings(
    db: AsyncSession,
    account: Account,
    holdings: list[ProviderHolding],
) -> None:
    existing = {
        h.external_id: h
        for h in (
            await db.execute(select(Holding).where(Holding.account_id == account.id))
        ).scalars()
    }
    seen: set[str] = set()
    now = datetime.now(UTC)
    for ph in holdings:
        seen.add(ph.external_id)
        row = existing.get(ph.external_id)
        if row is None:
            db.add(
                Holding(
                    account_id=account.id,
                    external_id=ph.external_id,
                    symbol=ph.symbol,
                    name=ph.name,
                    quantity=ph.quantity,
                    price=ph.price,
                    market_value=ph.market_value,
                    currency=ph.currency,
                    as_of=ph.as_of or now,
                    created_at=now,
                    updated_at=now,
                )
            )
        else:
            row.symbol = ph.symbol
            row.name = ph.name
            row.quantity = ph.quantity
            row.price = ph.price
            row.market_value = ph.market_value
            row.currency = ph.currency
            row.as_of = ph.as_of or now
            row.updated_at = now
    for ext_id, row in existing.items():
        if ext_id not in seen:
            await db.delete(row)


async def list_holdings_for_account(
    db: AsyncSession, account_id: uuid.UUID
) -> list[Holding]:
    result = await db.execute(
        select(Holding)
        .join(Account, Account.id == Holding.account_id)
        .where(Holding.account_id == account_id, Account.balance_verified.is_(True))
        .order_by(Holding.market_value.desc(), Holding.symbol)
    )
    return list(result.scalars().all())


async def list_holdings_for_household(
    db: AsyncSession, household_id: uuid.UUID
) -> list[Holding]:
    result = await db.execute(
        select(Holding)
        .join(Account, Account.id == Holding.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(
            BankConnection.household_id == household_id,
            Account.hidden.is_(False),
            Account.balance_verified.is_(True),
        )
        .order_by(Holding.market_value.desc(), Holding.symbol)
    )
    return list(result.scalars().all())


async def get_connection_for_user(
    db: AsyncSession, connection_id: uuid.UUID, user_id: uuid.UUID
) -> BankConnection | None:
    connection = await db.get(BankConnection, connection_id)
    if connection is None:
        return None
    if not await user_in_household(db, user_id, connection.household_id):
        return None
    return connection


async def get_transaction_for_user(
    db: AsyncSession, transaction_id: uuid.UUID, user_id: uuid.UUID
) -> tuple[Transaction, uuid.UUID] | None:
    """Returns (transaction, household_id) if the user can access it."""
    result = await db.execute(
        select(Transaction, BankConnection.household_id)
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(Transaction.id == transaction_id)
    )
    row = result.first()
    if row is None:
        return None
    transaction, household_id = row
    if not await user_in_household(db, user_id, household_id):
        return None
    return transaction, household_id


async def list_connections(db: AsyncSession, household_id: uuid.UUID) -> list[BankConnection]:
    result = await db.execute(
        select(BankConnection)
        .where(BankConnection.household_id == household_id)
        .order_by(BankConnection.created_at)
    )
    return list(result.scalars().all())


async def list_connections_for_user(
    db: AsyncSession, user_id: uuid.UUID
) -> list[BankConnection]:
    """Only owners may refresh a household's bank data."""
    result = await db.execute(
        select(BankConnection)
        .join(
            HouseholdMember,
            HouseholdMember.household_id == BankConnection.household_id,
        )
        .where(HouseholdMember.user_id == user_id, HouseholdMember.role == "owner")
        .order_by(BankConnection.created_at)
    )
    return list(result.scalars().unique().all())


async def sync_user_connections(
    db: AsyncSession, user_id: uuid.UUID, provider: BankProvider
) -> dict:
    """Pull-sync every non-CSV connection for the user's households."""
    connections = await list_connections_for_user(db, user_id)
    ok = fail = skipped = 0
    reauth_required: list[dict] = []
    for connection in connections:
        if get_settings().public_beta and connection.provider != "demo":
            skipped += 1
            continue
        if connection.provider == "csv" or connection.status == "disconnected":
            skipped += 1
            continue
        try:
            await sync_connection(db, connection, provider)
            if connection.status == "active":
                ok += 1
            else:
                skipped += 1
        except ProviderError as exc:
            fail += 1
            if exc.code in {"ITEM_LOGIN_REQUIRED", "FLINKS_LOGIN_REQUIRED"}:
                reauth_required.append(
                    {
                        "connection_id": connection.id,
                        "household_id": connection.household_id,
                        "institution_name": connection.institution_name,
                        "code": exc.code,
                    }
                )
        except Exception:
            fail += 1
    return {
        "synced": ok,
        "failed": fail,
        "skipped": skipped,
        "reauth_required": reauth_required,
    }


async def list_accounts(db: AsyncSession, household_id: uuid.UUID) -> list[Account]:
    result = await db.execute(
        select(Account)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(BankConnection.household_id == household_id)
        .order_by(Account.created_at)
    )
    return list(result.scalars().all())


async def list_transactions(
    db: AsyncSession,
    household_id: uuid.UUID,
    limit: int,
    offset: int,
    needs_review: bool | None = None,
    account_id: uuid.UUID | None = None,
    category_id: uuid.UUID | None = None,
    q: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    min_amount: Decimal | None = None,
    max_amount: Decimal | None = None,
) -> tuple[list[Transaction], int]:
    base = (
        select(Transaction)
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(BankConnection.household_id == household_id)
    )
    if account_id is not None:
        base = base.where(Transaction.account_id == account_id)
    if date_from is not None:
        base = base.where(Transaction.date >= date_from)
    if date_to is not None:
        base = base.where(Transaction.date <= date_to)
    if min_amount is not None:
        base = base.where(Transaction.amount >= min_amount)
    if max_amount is not None:
        base = base.where(Transaction.amount <= max_amount)
    if q:
        # Search merchant/category names — raw_description is encrypted at rest.
        from app.enrichment.models import Category, Merchant, TransactionEnrichment

        like = f"%{q.strip()}%"
        base = (
            base.outerjoin(
                TransactionEnrichment, TransactionEnrichment.transaction_id == Transaction.id
            )
            .outerjoin(Merchant, Merchant.id == TransactionEnrichment.merchant_id)
            .outerjoin(Category, Category.id == TransactionEnrichment.category_id)
            .where(
                (Merchant.name.ilike(like))
                | (Category.name.ilike(like))
            )
        )
    if needs_review is not None or category_id is not None:
        from app.enrichment.models import TransactionEnrichment

        if q is None:
            base = base.outerjoin(
                TransactionEnrichment, TransactionEnrichment.transaction_id == Transaction.id
            )
        if needs_review is not None:
            base = base.where(TransactionEnrichment.needs_review.is_(needs_review))
        if category_id is not None:
            base = base.where(TransactionEnrichment.category_id == category_id)
    total = (
        await db.execute(select(func.count()).select_from(base.subquery()))
    ).scalar_one()
    result = await db.execute(
        base.order_by(Transaction.date.desc(), Transaction.created_at.desc(), Transaction.id.desc())
        .limit(limit)
        .offset(offset)
    )
    return list(result.scalars().all()), total


async def get_account_for_user(
    db: AsyncSession, account_id: uuid.UUID, user_id: uuid.UUID
) -> Account | None:
    result = await db.execute(
        select(Account)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .join(HouseholdMember, HouseholdMember.household_id == BankConnection.household_id)
        .where(Account.id == account_id, HouseholdMember.user_id == user_id)
    )
    return result.scalar_one_or_none()


async def update_account(
    db: AsyncSession,
    account: Account,
    *,
    nickname: str | None = None,
    notes: str | None = None,
    hidden: bool | None = None,
) -> Account:
    if nickname is not None:
        account.nickname = nickname.strip() or None
    if notes is not None:
        account.notes = encrypt_field(notes.strip() or None)
    if hidden is not None:
        account.hidden = hidden
    await db.commit()
    await db.refresh(account)
    return account


def reported_balance(account: Account, bank: BankConnection) -> Decimal | None:
    if bank.provider == "csv" or bank.status == "disconnected":
        return None
    if not account.balance_verified and bank.provider != "demo":
        return None
    return account.balance


def account_to_response(account: Account, bank: BankConnection) -> dict:
    return {
        "id": account.id,
        "connection_id": account.connection_id,
        "name": account.name,
        "type": account.type,
        "currency": account.currency,
        "balance": reported_balance(account, bank),
        "last_synced_at": bank.last_synced_at,
        "sync_status": bank.status,
        "provider": bank.provider,
        "masked_number": account.masked_number,
        "nickname": account.nickname,
        "notes": account_plaintext_notes(account),
        "hidden": account.hidden,
        "display_name": account.nickname or account.name,
        "institution_name": bank.institution_name,
    }
