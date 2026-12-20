import asyncio
import logging
from collections.abc import AsyncIterator

from sqlalchemy.engine import URL, make_url
from sqlalchemy.ext.asyncio import (
    AsyncConnection,
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase

from app.core.config import get_settings


class Base(DeclarativeBase):
    pass


_engine = None
_session_factory: async_sessionmaker[AsyncSession] | None = None


def database_url(raw: str) -> URL:
    """Use identical PostgreSQL transport settings for migrations and the API."""
    url = make_url(raw.strip())
    if url.drivername not in {"postgres", "postgresql", "postgresql+asyncpg"}:
        return url
    query = dict(url.query)
    # SQLAlchemy passes query fields to asyncpg.connect as keyword arguments.
    # asyncpg accepts 'sslmode' inside a DSN, but the keyword is 'ssl'.
    if "sslmode" in query:
        mode = query.pop("sslmode")
        if "ssl" in query and query["ssl"] != mode:
            raise ValueError("Use one PostgreSQL SSL setting")
        query["ssl"] = mode
    if url.host not in {None, "localhost", "127.0.0.1", "::1", "postgres"}:
        query.setdefault("ssl", "require")
    return url.set(drivername="postgresql+asyncpg", query=query)


def create_database_engine() -> AsyncEngine:
    url = database_url(get_settings().database_url)
    if url.drivername == "postgresql+asyncpg":
        return create_async_engine(
            url, pool_pre_ping=True, pool_timeout=10, connect_args={"timeout": 8}
        )
    return create_async_engine(url, pool_pre_ping=True)


async def migration_connection(engine: AsyncEngine) -> AsyncConnection:
    """Retry transient startup failures before handing control to Alembic."""
    attempt = 1
    while True:
        try:
            return await engine.connect()
        except Exception as exc:
            # PostgreSQL 57P03 means the server is starting up. Authentication,
            # certificate and configuration errors should fail immediately.
            cause = getattr(exc, "orig", exc)
            retry = isinstance(cause, (ConnectionError, TimeoutError)) or (
                getattr(cause, "sqlstate", None) == "57P03"
            )
            if not retry or attempt == 3:
                raise RuntimeError(
                    f"Database connection failed ({type(cause).__name__}). "
                    "Check the database service and WONEY_DATABASE_URL before restarting."
                ) from None
            logging.getLogger("alembic").warning(
                "Database is not ready. Retrying connection in %s seconds.", attempt
            )
            await asyncio.sleep(attempt)
            attempt += 1


def get_engine():
    global _engine
    if _engine is None:
        _engine = create_database_engine()
    return _engine


def get_session_factory() -> async_sessionmaker[AsyncSession]:
    global _session_factory
    if _session_factory is None:
        _session_factory = async_sessionmaker(get_engine(), expire_on_commit=False)
    return _session_factory


async def get_db() -> AsyncIterator[AsyncSession]:
    async with get_session_factory()() as session:
        yield session
