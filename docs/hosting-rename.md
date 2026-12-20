# Recover the Render API and change Woney hosts

Recover the existing service and verify its data before changing names or routing traffic. The [Render Blueprint](../render.yaml) describes desired resources. It cannot establish which resources exist, whether a database is recoverable, or which hostname serves the current build.

## Locate the deployment

1. Verify the Render account, workspace, service ID, database ID, linked repository, branch and deployed commit. Compare the service's database reference with the original instance. Keep connection strings, keys, login codes and user data out of tickets and logs.
2. Check the service events, deploy logs, database status, plan, expiration and available backups. The Blueprint names are `woney-api` and `woney-db`. The original PostgreSQL database and role are both `ledger`. A display rename does not require changing either.
3. Check the exact HTTPS address assigned to the service. The mobile preview and production profiles currently reference `https://ledger-api-ayer.onrender.com` and `https://woneyai.vercel.app`. Treat both as configuration to verify before a build.

## Diagnose without changing data

| Observation | Next check |
|---|---|
| Timeout or no listener | Confirm the service is running and inspect startup logs. The container waits for migrations before starting the web server. Check for a failed build, missing settings, database availability or migration errors. A timeout alone cannot establish the cause. |
| `GET /livez` works, `GET /healthz` returns 503 | The process is running. Readiness checks the database within three seconds and, on PostgreSQL, queries the `accounts.balance_verified` column. Check the database binding, connectivity, TLS settings, pool capacity and Alembic revision. |
| 404 on a probe | Verify the deployed version and hostname. Older releases may lack `/livez`. Keep the platform readiness check on `/healthz`. |
| Readiness passes, clients fail | Verify the deployed API URL, CORS, web build, email delivery and provider registration using [the deployment checklist](deploy.md). |

## Restore service safely

- **Existing database available.** Confirm a restorable backup before changing schema or service bindings. Preserve the original `WONEY_DATA_ENCRYPTION_KEY` for encrypted records, MFA and connection credentials. Preserve the JWT and operations secrets. Compare old `LEDGER_` names with the new settings in the secret manager before switching prefixes.
- **Suspended, expired or missing database.** Check recovery options and deadlines with Render immediately. Obtain authorization for any plan change or paid recovery. Restore an available backup into a separate isolated instance, validate the revision, expected record counts and ability to read encrypted fields, then review the cutover. If no usable backup or original key is available, pause and document the impact. Never substitute an empty database for recovered data.
- **Blueprint mismatch.** Compare resource IDs and review proposed changes before syncing. Stop on any unexpected creation, replacement, deletion, key regeneration or database rebind. Matching names alone cannot confirm a safe relink.
- **Migration failure.** Reproduce on an isolated restore. Fix the cause before restarting the approved release. Do not stamp over an error, reset volumes or force a downgrade. Revision `0015_verified_balances` permits missing balances and holding values. An older build that expects numbers may be incompatible. Prefer a compatible forward fix. For rollback, pause writes and reconcile changes since the backup before switching to a tested restore.

## Change hosts after recovery

Keep the working hostname during cutover. Verify domain ownership and HTTPS first. On the API, list only controlled web origins in `WONEY_CORS_ORIGINS`. Production falls back to `https://woneyai.vercel.app` if omitted. Update `WONEY_PUBLIC_APP_URL`, `WONEY_OAUTH_REDIRECT_URI`, provider callbacks and the SnapTrade portal return together.

Rebuild Vercel with `NEXT_PUBLIC_API_URL` and mobile with `EXPO_PUBLIC_API_URL` and `EXPO_PUBLIC_WEB_URL`. Verify MFA, recovery links, mobile Connect and a fresh sync before switching traffic. Keep the previous route available for rollback and older mobile builds. Retire old origins and callbacks once clients have migrated.
