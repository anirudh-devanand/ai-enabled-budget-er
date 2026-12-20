#!/bin/sh
set -eu

# Alembic and Uvicorn share the same URL normalization, including legacy
# LEDGER_* aliases. Do not expose the listener until migration succeeds.
echo "Checking Woney database migrations"
python -m alembic upgrade head
echo "Starting Woney API"
exec python -m uvicorn app.main:app --host 0.0.0.0 --port "${PORT:-8000}"
