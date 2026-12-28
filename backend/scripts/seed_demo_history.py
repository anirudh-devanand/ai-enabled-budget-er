"""CLI: seed demo bank history for a user.

  cd backend
  set WONEY_DATABASE_URL=postgresql+asyncpg://...
  python -m scripts.seed_demo_history --email tester@example.test
"""

from __future__ import annotations

import argparse
import asyncio
import sys

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.config import get_settings
from app.core.database import create_database_engine
from app.ops.seed_demo import SeedDemoRequest, seed_demo_history


async def main(email: str, days: int) -> int:
    settings = get_settings()
    if settings.database_paused:
        raise RuntimeError("Woney is paused for database migration")
    engine = create_database_engine()
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as db:  # type: AsyncSession
        try:
            result = await seed_demo_history(
                db, SeedDemoRequest(email=email, days=days, replace_existing_demo=True)
            )
        except LookupError:
            print("The test account could not be found.", file=sys.stderr)
            return 1
        print(
            f"Seeded {result.institution_name}: "
            f"{result.accounts} accounts, {result.transactions} transactions"
        )
    await engine.dispose()
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--email", required=True)
    parser.add_argument("--days", type=int, default=180)
    args = parser.parse_args()
    raise SystemExit(asyncio.run(main(args.email, args.days)))
