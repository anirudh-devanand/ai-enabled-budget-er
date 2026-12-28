"""Preflight an imported private beta before Alembic can create empty tables.

The official transfer runs separately while all requests are paused. A check
writes only a receipt to the destination, never credentials or data digests.
Ordinary restarts on Neon must work after the original database expires.
"""

import re

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from app.core.config import Settings
from app.core.database import _is_neon, database_url, engine_for_url

_FAILURE = "The imported database is incomplete. Keep Woney paused and check the import."


async def _snapshot(conn: AsyncConnection, expected: set[str], *, source: bool) -> tuple[int, dict]:
    # PostgreSQL computes the fingerprints locally. No account values leave
    # either database. Set the same canonical formatting on both connections.
    access = "READ ONLY" if source else "READ WRITE"
    await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, " + access))
    await conn.execute(text("SET LOCAL TIME ZONE 'UTC'"))
    await conn.execute(text("SET LOCAL DateStyle = 'ISO, YMD'"))
    await conn.execute(text("SET LOCAL statement_timeout = '25s'"))
    tables = set((await conn.execute(text(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
    ))).scalars())
    if not (expected | {"alembic_version", "chat_allowance", "users"}) <= tables:
        raise RuntimeError(_FAILURE)
    # Only fixed application identifiers are used to build SQL.
    if any(not re.fullmatch("[a-z_][a-z_0-9]*", table) for table in tables):
        raise RuntimeError(_FAILURE)
    if not source:
        # Block concurrent destination writes until we commit the receipt.
        await conn.execute(text("SET LOCAL lock_timeout = '5s'"))
        for name in sorted(tables):
            await conn.execute(text(f'LOCK TABLE public."{name}" IN SHARE MODE'))
    if not await conn.scalar(text("SELECT EXISTS (SELECT 1 FROM public.users)")):
        raise RuntimeError(_FAILURE)
    used = await conn.scalar(text("SELECT reserved_millis FROM public.chat_allowance WHERE id=1"))
    if used is None or not 0 <= used <= 25_000:
        raise RuntimeError(_FAILURE)
    # Include duplicate rows, all encrypted fields, migration version and all
    # household data. Ordering by hash is independent of physical import order.
    results = {}
    for table in sorted(tables):
        result = await conn.execute(text(
            "SELECT count(*), sha256(string_agg(h, ''::bytea ORDER BY h)) FROM "
            "(SELECT sha256(convert_to(to_jsonb(t)::text, 'UTF8')) AS h "
            f'FROM public."{table}" AS t) AS rows_to_compare'
        ))
        results[table] = tuple(result.one())
    return used, results


async def check_import(target: AsyncConnection, settings: Settings, expected: set[str]) -> None:
    """Run only on the direct target, before a migration can initialize it."""
    if settings.database_mode == "neon":
        async with target.begin():
            if not await target.scalar(text(
                "SELECT to_regclass('woney_ops.verified_import') IS NOT NULL"
            )):
                raise RuntimeError(_FAILURE)
            accepted = await target.scalar(text(
                "SELECT EXISTS (SELECT 1 FROM woney_ops.verified_import v "
                "JOIN public.chat_allowance a ON a.id = 1 WHERE v.valid AND a.reserved_millis >= v.used)"
            ))
            if not accepted:
                raise RuntimeError(_FAILURE)
        return
    if settings.database_mode != "verify":
        raise RuntimeError("Pause traffic and verify the imported branch first")
    if _is_neon(database_url(settings.database_url)):
        raise RuntimeError("Verification requires the original Render source")
    source = engine_for_url(settings.database_url)
    try:
        # Invalidate stale verification, keeping the highest verified spend.
        async with target.begin():
            await target.execute(text("CREATE SCHEMA IF NOT EXISTS woney_ops"))
            await target.execute(text(
                "CREATE TABLE IF NOT EXISTS woney_ops.verified_import ("
                "id smallint PRIMARY KEY CHECK (id=1), used integer NOT NULL, valid boolean NOT NULL)"
            ))
            await target.execute(text("UPDATE woney_ops.verified_import SET valid = false"))
        async with source.begin() as original, target.begin():
            before = await _snapshot(original, expected, source=True)
            after = await _snapshot(target, expected, source=False)
            if before != after:
                raise RuntimeError(_FAILURE)
            accepted = await target.scalar(text(
                "INSERT INTO woney_ops.verified_import VALUES (1, :used, true) "
                "ON CONFLICT (id) DO UPDATE SET used=excluded.used, valid=true "
                "WHERE verified_import.used <= excluded.used RETURNING valid"
            ), {"used": before[0]})
            if not accepted:
                raise RuntimeError(_FAILURE)
    finally:
        await source.dispose()
