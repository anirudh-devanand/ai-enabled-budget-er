"""A single, non-renewing allowance shared by every Woney chat and worker."""

from fastapi import HTTPException
from sqlalchemy import CheckConstraint, Integer, event, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base

# Standard gpt-6-luna, no tools or retries. 4 KiB maximum ASCII request, plus
# protocol overhead, and 384 output tokens cost under $0.005 even at 12,000
# input tokens at $0.125/M and $0.50/M output. Never refund ambiguous calls.
# Re-evaluate before changing provider, pricing, request limits or service tier.
LIMIT_MILLIDOLLARS = 25_000
RESERVE_MILLIDOLLARS = 5


class ChatAllowance(Base):
    __tablename__ = "chat_allowance"
    __table_args__ = (
        CheckConstraint("id = 1", name="one_chat_allowance"),
        CheckConstraint("reserved_millis BETWEEN 0 AND 25000", name="chat_allowance_range"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    reserved_millis: Mapped[int] = mapped_column(Integer, nullable=False)


@event.listens_for(ChatAllowance.__table__, "after_create")
def _initialize_fixture(table, connection, **kw):
    # Fresh create_all fixtures. Alembic seeds the live table at migration only.
    connection.execute(table.insert().values(id=1, reserved_millis=0))


async def reserve_chat_request(db: AsyncSession) -> None:
    """Call after read-only checks, before network I/O. Missing row fails closed."""
    if db.new or db.dirty or db.deleted:
        raise RuntimeError("Chat reservation requires a clean transaction")
    claimed = await db.scalar(
        update(ChatAllowance)
        .where(
            ChatAllowance.id == 1,
            ChatAllowance.reserved_millis <= LIMIT_MILLIDOLLARS - RESERVE_MILLIDOLLARS,
        )
        .values(reserved_millis=ChatAllowance.reserved_millis + RESERVE_MILLIDOLLARS)
        .returning(ChatAllowance.id)
    )
    if claimed is None:
        raise HTTPException(429, detail={"code": "AI_BUDGET_EXHAUSTED"})
    # A failed model call or a later conversation write cannot undo this debit.
    await db.commit()
