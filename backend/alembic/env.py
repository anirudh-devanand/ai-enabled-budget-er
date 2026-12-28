import asyncio
from logging.config import fileConfig

from alembic import context

from app.core import ai_budget as _ai_budget  # noqa: F401  (register allowance table)
from app.core.config import get_settings
from app.core.database import Base, create_database_engine, database_url, migration_connection

# Import models so they register on Base.metadata.
from app.account import models as _account_models  # noqa: F401
from app.auth import models as _auth_models  # noqa: F401
from app.assistant import models as _assistant_models  # noqa: F401
from app.enrichment import prefs as _prefs_models  # noqa: F401
from app.budgets import models as _budget_models  # noqa: F401
from app.connections import models as _connection_models  # noqa: F401
from app.enrichment import models as _enrichment_models  # noqa: F401
from app.households import models as _household_models  # noqa: F401
from app.notifications import models as _notification_models  # noqa: F401
from app.planner import models as _planner_models  # noqa: F401
from app.users import models as _user_models  # noqa: F401

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    context.configure(
        url=database_url(get_settings().active_database_url),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def _run_migrations(connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata)
    with context.begin_transaction():
        context.run_migrations()


async def run_migrations_online() -> None:
    engine = create_database_engine()
    try:
        connection = await migration_connection(engine)
        try:
            if get_settings().database_mode in {"verify", "neon"}:
                # Never seed an empty branch with a fresh AI allowance.
                from app.core.cutover import check_import
                try:
                    await check_import(connection, get_settings(), set(target_metadata.tables))
                except Exception as exc:
                    raise RuntimeError(
                        f"Database import verification failed ({type(exc).__name__}). "
                        "Keep traffic paused and check the source and imported branch."
                    ) from None
            # Never retry DDL; errors should abort startup.
            await connection.run_sync(_run_migrations)
        finally:
            await connection.close()
    finally:
        await engine.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    asyncio.run(run_migrations_online())
