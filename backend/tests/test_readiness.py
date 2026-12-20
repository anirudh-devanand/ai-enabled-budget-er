"""Local readiness probes, using fake connections only."""

import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from sqlalchemy.dialects.postgresql.asyncpg import PGDialect_asyncpg

from app import main
from app.core import database


@pytest.mark.parametrize("prefix", ["postgres", "postgresql", "postgresql+asyncpg"])
def test_database_urls_share_driver_and_ssl_policy(prefix):
    raw = f"{prefix}://app@db.example.test/app?sslmode=verify-full"
    url = database.database_url(raw)
    assert url.drivername == "postgresql+asyncpg"
    _, args = PGDialect_asyncpg().create_connect_args(url)
    assert args["ssl"] == "verify-full" and "sslmode" not in args
    assert database.database_url(f"{prefix}://app@db.example.test/app").query["ssl"] == "require"
    for host in ("localhost", "127.0.0.1", "postgres", "[::1]"):
        assert "ssl" not in database.database_url(f"{prefix}://{host}/app").query
    assert database.database_url("sqlite+aiosqlite://").query == {}


async def test_transient_connection_is_retried_but_bad_config_fails_once(monkeypatch):
    sleep = AsyncMock()
    monkeypatch.setattr(database.asyncio, "sleep", sleep)
    ready = object()
    engine = Mock(connect=AsyncMock(side_effect=[TimeoutError(), ConnectionRefusedError(), ready]))
    assert await database.migration_connection(engine) is ready
    assert engine.connect.await_count == 3 and sleep.await_count == 2
    engine.connect = AsyncMock(side_effect=ValueError("internal error"))
    with pytest.raises(RuntimeError, match="ValueError") as caught:
        await database.migration_connection(engine)
    assert engine.connect.await_count == 1
    assert "internal error" not in str(caught.value)
    engine.connect = AsyncMock(side_effect=TimeoutError())
    with pytest.raises(RuntimeError, match="TimeoutError"):
        await database.migration_connection(engine)
    assert engine.connect.await_count == 3


@pytest.mark.parametrize("state", ["ok", "busy", "slow", "missing_schema"])
async def test_database_readiness_does_not_block_liveness(client, monkeypatch, state):
    @asynccontextmanager
    async def connect():
        if state == "busy":
            await asyncio.sleep(30)

        async def execute(stmt):
            assert "LIMIT 0" in str(stmt)
            if state == "slow":
                await asyncio.sleep(30)
            if state == "missing_schema":
                raise RuntimeError("private database details")

        yield SimpleNamespace(dialect=SimpleNamespace(name="postgresql"), execute=execute)

    monkeypatch.setattr(main, "get_engine", lambda: SimpleNamespace(connect=connect))
    monkeypatch.setattr(main, "READINESS_TIMEOUT_SECONDS", 0.05)
    live = await client.get("/livez")
    assert live.status_code == 200 and live.json() == {"status": "ok"}
    result = await asyncio.wait_for(client.get("/healthz"), timeout=2)
    assert result.status_code == (200 if state == "ok" else 503)
    assert "private database details" not in result.text
    payload = result.json() if state == "ok" else result.json()["detail"]
    assert payload["database"] == ("up" if state == "ok" else "down")
    assert "plaid_configured" in payload and "snaptrade_configured" in payload
    if state == "ok":
        assert (await client.head("/healthz")).status_code == 200
