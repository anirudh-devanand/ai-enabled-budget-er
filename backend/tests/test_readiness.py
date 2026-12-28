"""Local readiness probes, using fake connections only."""

import asyncio
import inspect
import ssl
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import asyncpg
import pytest
from sqlalchemy.dialects.postgresql.asyncpg import PGDialect_asyncpg

from app import main
from app.core import database
from app.core.config import Settings, get_settings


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


@pytest.mark.parametrize("suffix", ["", "-pooler"])
def test_neon_console_url_becomes_verified_asyncpg_connection(monkeypatch, suffix):
    host = f"ep-qa-example{suffix}.us-east-2.aws.neon.tech"
    raw = f"postgresql://app@{host}/fixture?sslmode=require&channel_binding=require"
    monkeypatch.setattr(database, "get_settings", lambda: SimpleNamespace(active_database_url=raw, database_mode="primary"))
    create = Mock()
    monkeypatch.setattr(database, "create_async_engine", create)
    database.create_database_engine()
    url = create.call_args.args[0]
    assert url.host == host and url.query == {"ssl": "verify-full"}
    positional, kwargs = PGDialect_asyncpg().create_connect_args(url)
    kwargs.update(create.call_args.kwargs["connect_args"])
    # Check all driver keywords without opening a socket.
    inspect.signature(asyncpg.connect).bind(*positional, **kwargs)
    context = kwargs["ssl"]
    assert isinstance(context, ssl.SSLContext)
    assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
    assert kwargs["timeout"] == 8


def test_neon_policy_is_scoped_to_the_host_suffix():
    raw = "postgresql://app@ep-test.neon.tech.example.test/fixture?sslmode=require&channel_binding=require"
    assert database.database_url(raw).query == {"ssl": "require", "channel_binding": "require"}
    secure = "postgresql://app@ep-qa-example.us-east-2.aws.neon.tech/fixture?sslmode=disable"
    assert database.database_url(secure).query == {"ssl": "verify-full"}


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


@pytest.mark.parametrize("mode", ["freeze", "verify"])
async def test_paused_cutover_rejects_api_calls_including_anonymous_and_reads(client, monkeypatch, mode):
    monkeypatch.setattr(get_settings(), "database_mode", mode)
    for path, method in [("/v1/auth/oauth/providers", client.get), ("/v1/auth/login", client.post),
                         ("/v1/users/me", client.get), ("/v1/assistant/settings", client.patch)]:
        response = await method(path)
        assert response.status_code == 503
        assert response.headers["Retry-After"] == "120"
        assert response.headers["Cache-Control"] == "no-store"
    assert (await client.get("/livez")).status_code == 200


def test_neon_cutover_never_falls_back_to_primary_or_a_pooler():
    settings = Settings(_env_file=None, database_mode="primary", database_url="sqlite+aiosqlite://")
    assert settings.active_database_url == settings.database_url
    settings.database_mode = "neon"
    with pytest.raises(RuntimeError, match="missing"):
        _ = settings.active_database_url
    settings.neon_database_url = "postgresql://fixture:placeholder@ep-test.us-west-2.aws.neon.tech/example"
    database.require_direct_neon(settings.active_database_url)
    for bad in [
        settings.neon_database_url.replace("ep-test.", "ep-test-pooler."),
        settings.neon_database_url.replace("neon.tech", "neon.tech.example.org"),
        settings.neon_database_url + "?host=unrelated.invalid",
        "sqlite+aiosqlite://",
    ]:
        with pytest.raises(ValueError) as exc:
            database.require_direct_neon(bad)
        assert "placeholder" not in str(exc.value)
    settings.database_mode = "verify"
    assert settings.active_database_url == settings.neon_database_url
    settings.database_mode = "primary"
    with pytest.raises(RuntimeError, match="explicit"):
        _ = settings.active_database_url
