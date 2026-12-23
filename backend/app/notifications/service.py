import uuid

from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.connections.models import BankConnection
from app.connections.provider import BankProvider
from app.connections.service import sync_connection
from app.households.models import HouseholdMember
from app.notifications.models import Notification


async def create_notification(
    db: AsyncSession, user_id: uuid.UUID, kind: str, title: str, body: str
) -> Notification:
    note = Notification(user_id=user_id, kind=kind, title=title, body=body)
    db.add(note)
    await db.commit()
    await db.refresh(note)
    return note


async def list_notifications(
    db: AsyncSession, user_id: uuid.UUID, unread_only: bool = False
) -> list[Notification]:
    q = select(Notification).where(Notification.user_id == user_id)
    if unread_only:
        q = q.where(Notification.read.is_(False))
    result = await db.execute(q.order_by(Notification.created_at.desc()).limit(100))
    return list(result.scalars().all())


async def mark_read(db: AsyncSession, user_id: uuid.UUID, note_id: uuid.UUID) -> bool:
    note = await db.get(Notification, note_id)
    if note is None or note.user_id != user_id:
        return False
    note.read = True
    await db.commit()
    return True


async def sync_all_connections(
    db: AsyncSession, provider: BankProvider
) -> dict[str, int]:
    """Pull-based nightly sync for every active bank connection."""
    # Rollback expires every loaded ORM object. Iterate scalar IDs and reload
    # each connection so a failure can't poison subsequent syncs.
    ids = await db.scalars(
        select(BankConnection.id)
        .where(
            or_(
                BankConnection.status.in_(["active", "error"]),
                and_(BankConnection.provider.in_(["plaid", "flinks"]), BankConnection.status == "pending"),
            ),
            BankConnection.provider != "csv",
        )
        .order_by(BankConnection.created_at)
    )
    ok = fail = 0
    for connection_id in ids.all():
        connection = await db.get(BankConnection, connection_id)
        if connection is None:
            continue
        try:
            await sync_connection(db, connection, provider)
            if connection.status != "active":
                # No completion notification for a partial import or a bank
                # awaiting renewed permission.
                continue
            members = (
                await db.execute(
                    select(HouseholdMember).where(
                        HouseholdMember.household_id == connection.household_id
                    )
                )
            ).scalars().all()
            for m in members:
                db.add(
                    Notification(
                        user_id=m.user_id,
                        kind="sync_complete",
                        title="Accounts synced",
                        body=f"{connection.institution_name or 'Bank'} updated successfully.",
                    )
                )
            await db.commit()
            ok += 1
        except Exception:
            fail += 1
            await db.rollback()
            connection = await db.get(BankConnection, connection_id)
            if connection and connection.status not in {"reauth", "disconnected"}:
                connection.status = "error"
                await db.commit()
    return {"synced": ok, "failed": fail}
