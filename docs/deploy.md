# Deploy Woney

This is a release checklist. Production availability, data recovery and provider access still need verification. For an existing or unreachable service, start with [Render recovery and host changes](hosting-rename.md) before applying the Blueprint.

## 1. Prepare the API and database

- Verify the hosting account, workspace, resource IDs, branch and intended release commit. Rehearse the migration and rollback with an isolated PostgreSQL database. Confirm a restorable backup and access to the original encryption key for existing data.
- [`render.yaml`](../render.yaml) describes `woney-api` and `woney-db` with the PostgreSQL database and role `ledger`. Review the proposed plans, retention, backup coverage and cost before provisioning. The template specifies free plans. Confirm the real database can retain user data for the required lifetime.
- Build [the Docker image](../backend/Dockerfile) with `backend` as its context. Render supplies `PORT`. If using [Fly](../fly.toml), use the same image, settings and readiness path on port 8000 and configure PostgreSQL separately.

### API settings

Keep secrets in the hosting environment. For an existing database preserve the original keys. A nonblank `WONEY_` variable takes precedence over its legacy `LEDGER_` equivalent.

| Purpose | Settings |
|---|---|
| Runtime | `WONEY_ENV=production`, `WONEY_DEBUG=false`, `WONEY_DATABASE_URL` pointing to the verified PostgreSQL instance. The API and Alembic normalize PostgreSQL URLs and TLS options together. |
| Secrets | `WONEY_JWT_SECRET` and `WONEY_OPS_TOKEN` must be independent random secrets. The Blueprint requests generated values on creation. Supply `WONEY_DATA_ENCRYPTION_KEY` separately, using a unique Fernet key for a new installation. |
| Web origin | `WONEY_CORS_ORIGINS` lists approved origins separated by commas. Production rejects `*` and uses only the listed origins, defaulting to `https://woneyai.vercel.app` if omitted. Set `WONEY_PUBLIC_APP_URL` to the canonical HTTPS web origin and `WONEY_OAUTH_REDIRECT_URI` to that origin plus `/login/oauth/callback`. |
| Transactional email | Set `WONEY_RESEND_API_KEY` and `WONEY_EMAIL_FROM` with a verified sender. Test delivery for login MFA, password reset and deletion confirmation. If delivery fails, a user without an enrolled authenticator may be unable to sign in. |

### Optional providers

Configure each integration on the API. Register the exact web callback for each enabled sign-in provider. Woney prefers the requesting origin when allowed. Keep the same browser tab through OAuth and MFA.

| Integration | Settings and checks |
|---|---|
| Google | `WONEY_GOOGLE_OAUTH_CLIENT_ID` and `WONEY_GOOGLE_OAUTH_CLIENT_SECRET`. Use a web client with verified email available. |
| Microsoft | `WONEY_MICROSOFT_OAUTH_CLIENT_ID` and `WONEY_MICROSOFT_OAUTH_CLIENT_SECRET`. Check the app supports the intended accounts through `/common` and delegated `User.Read`. |
| Apple | `WONEY_APPLE_OAUTH_CLIENT_ID` (Services ID), `WONEY_APPLE_OAUTH_TEAM_ID`, `WONEY_APPLE_OAUTH_KEY_ID` and `WONEY_APPLE_OAUTH_PRIVATE_KEY` (PEM). The public HTTPS callback must accept Apple's form POST through the Next.js middleware. |
| Plaid | `WONEY_PLAID_CLIENT_ID`, `WONEY_PLAID_SECRET` and matching `WONEY_PLAID_ENV`. Start with `sandbox`. Defaults are `CA` and `transactions`. Verify Link, sync and reconnect with test data before enabling approved live access. |
| Flinks | Configure the API instance, customer ID, auth key and API key in the [statement and bank guide](statement-imports.md). |
| SnapTrade | `WONEY_SNAPTRADE_CLIENT_ID` and `WONEY_SNAPTRADE_CONSUMER_KEY`. Confirm read-only broker access and the portal return to `/connect?household=<id>&snaptrade=return` on the approved web origin. Verify holdings, cash and account totals against a test fixture. |
| Assistant | Use `WONEY_LLM_PROVIDER=presets` for saved suggestions or `WONEY_LLM_ENABLED=false` for local tools alone. Before enabling external calls review [assistant privacy](assistant-privacy.md) and obtain each user’s opt-in in Account. |

## 2. Check startup and refresh balances

[Container startup](../backend/docker-entrypoint.sh) runs `python -m alembic upgrade head` before opening the listener. Confirm migration success in the deploy logs and compare `python -m alembic current` with `python -m alembic heads` in the release environment. This release includes MFA challenges (`0013`), brokerage holdings (`0014`) and [verified balances](../backend/alembic/versions/0015_verified_balances.py) (`0015`).

Use `GET /healthz` for readiness. Require HTTP 200, `status=ok` and `database=up`. The configuration flags indicate which settings are present. Verify provider behavior separately.

After migration, existing linked accounts need a fresh sync. Balances and holding values can be unavailable. Check sync status, timestamps and per-currency totals. Missing live balances leave that currency's total unavailable. PDF and CSV imports contribute transactions only. Never fill missing amounts with zero. For scheduled refreshes, an authorized server-side job can call `POST /v1/ops/sync-all` with `X-Ops-Token` from secret storage. Check the `synced` and `failed` counts.

## 3. Build and verify clients

1. Build Vercel from the repository root with [`vercel.json`](../vercel.json). Set `NEXT_PUBLIC_API_URL` to the verified HTTPS API origin without a trailing slash. Rebuild after URL changes so the browser client and content security policy agree.
2. In [EAS profiles](../apps/mobile/eas.json), verify both `EXPO_PUBLIC_API_URL` and `EXPO_PUBLIC_WEB_URL` before building. For Expo Go use origins reachable from the device. Localhost on a phone refers to the phone.
3. Use isolated test accounts. Check registration, email delivery, MFA resend, authenticator recovery and a single-use reset link. Check `GET /v1/auth/oauth/providers` from the web origin and complete each enabled flow. An existing account must use its original sign-in method.
4. As a household owner with MFA, test bank linking, brokerage linking and PDF and CSV review and confirmation. Open each from mobile, finish in the browser with the same account and return to the app. Confirm balances, investments and separate CAD and USD totals after refresh.

### Expo Go preview

The Expo project is `@woneyai/woney`. Verify it with `eas project:info` in `apps/mobile`. Use the preview origins from `eas.json` when bundling. Publish test updates to the separate `expo-go` branch. Open the update’s QR code with a client compatible with the app’s Expo SDK. Check the release on a phone and test sign-in, Activity and sign-out. Review runtime compatibility before shipping any changes to native dependencies.

Keep real financial records out of the temporary free database. Confirm durable storage, recovery and provider access before a public launch.
