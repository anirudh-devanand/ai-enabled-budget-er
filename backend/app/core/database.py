import asyncio
import logging
import ssl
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


def _is_neon(url: URL) -> bool:
    return bool(url.host and url.host.lower().endswith(".neon.tech"))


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
    if _is_neon(url):
        # Neon adds a libpq-only option. Use its recommended certificate
        # and hostname verification for clients without channel binding.
        query.pop("channel_binding", None)
        query["ssl"] = "verify-full"
    elif url.host not in {None, "localhost", "127.0.0.1", "::1", "postgres"}:
        query.setdefault("ssl", "require")
    return url.set(drivername="postgresql+asyncpg", query=query)


def create_database_engine() -> AsyncEngine:
    settings = get_settings()
    if settings.database_mode in {"verify", "neon"}:
        require_direct_neon(settings.active_database_url)
    return engine_for_url(settings.active_database_url)


def require_direct_neon(raw: str) -> None:
    try:
        url = database_url(raw)
        valid = (
            url.drivername == "postgresql+asyncpg" and _is_neon(url)
            and "-pooler." not in url.host.lower()
            and url.username and url.password and url.database
            and url.port in {None, 5432} and set(url.query) <= {"ssl"}
        )
    except Exception:
        raise ValueError("Invalid direct Neon connection") from None
    if not valid:
        raise ValueError("Use a direct Neon PostgreSQL endpoint with pooling disabled")


def engine_for_url(raw: str) -> AsyncEngine:
    url = database_url(raw)
    if url.drivername == "postgresql+asyncpg":
        connect_args: dict[str, object] = {"timeout": 8}
        if _is_neon(url):
            # A mode string alone makes asyncpg 0.30 look for ~/.postgresql/root.crt.
            # Override that argument with a verifying context using the OS trust store.
            connect_args["ssl"] = ssl.create_default_context()
        return create_async_engine(
            url, pool_pre_ping=True, pool_timeout=10, connect_args=connect_args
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
