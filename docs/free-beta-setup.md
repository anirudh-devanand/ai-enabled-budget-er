# Woney private beta setup

Keep registration, personal uploads and bank links closed. Verify the Woney account, workspace and plan at each provider. Keep passwords, URLs containing credentials and codes out of files, terminal history, chat and screenshots.

## Verification email

1. In [Brevo](https://onboarding.brevo.com/account/register), select Free and use a mailbox dedicated to Woney. Under **Settings → Senders, Domains, IPs → Senders**, add Woney and verify the sender in its mailbox. Confirm transactional sending is active. An unauthenticated domain may lead to [a rewritten sender address](https://help.brevo.com/hc/en-us/articles/14925263522578-Comply-with-Gmail-Yahoo-and-Microsoft-s-requirements-for-email-senders).
2. Under **Settings → Transactional emails → Retention rules**, select **Never store previews**. Avoid click tracking for password resets. Under **Settings → SMTP & API → API Keys & MCP**, create a [restricted key](https://help.brevo.com/hc/en-us/articles/209467485-Create-and-manage-your-API-keys) for transactional email sending.
3. In the Render service **woney-api → Environment**, add `WONEY_BREVO_API_KEY` privately and set `WONEY_BREVO_EMAIL_FROM` to the verified mailbox address. The display name defaults to Woney. Keep the Resend key and sender unchanged. These values belong only on the server.
4. When ready to test, set `WONEY_EMAIL_PROVIDER=brevo` and deploy. Check `/healthz` for `email_provider=brevo`, `email_configured=true` and `email_signup_available=false`. Configuration does not prove delivery.
5. Use the approved existing email-MFA account at [sign-in](https://woneyai.vercel.app/login). Confirm delivery in the inbox and provider log. Enter the code privately in Woney. A user already enrolled in an authenticator must use it. Keep MFA enabled.
6. If verification fails, set `WONEY_EMAIL_PROVIDER=resend` and deploy to return to the original test sender. The application never retries a message using a second provider.

## PostgreSQL move

Use the [Neon Import Data Assistant](https://neon.com/docs/import/import-data-assistant) in the authorized **Woney Free** organization. This procedure uses the original Render database for read-only comparison. Keep the original service, database, encryption key, JWT and operations secrets intact. Keep the original `WONEY_DATABASE_URL` managed by the Render Blueprint. Deploy each mode separately and wait for the live version to match before the next step.

1. Confirm that the current deployment is healthy, the account is on Free, the source is PostgreSQL 18 in Oregon, and the destination can take the import without paid features. Use **Import** from Projects. Do not create an empty project in advance. Enter the original Render database's External Database URL only into the trusted Neon import form. Review compatibility checks and stop on failure. Use an unpooled connection.
2. When the import is ready, schedule a short pause. Set `WONEY_DATABASE_MODE=freeze` on woney-api and deploy. Wait for prior instances and in-flight work to drain. Verify `database_paused=true`, `database_mode=freeze` and HTTP 503 for application routes. Pause any other writers. The status endpoints remain available.
3. Choose a new Woney project, **PostgreSQL 18**, **AWS US West (Oregon)**, and complete the import. Select the **import** branch and the database containing the Woney tables. The default branch starts empty. Keep both branches.
4. In Neon's **Connect** panel turn pooling off. In one Render environment change add the direct connection string as `WONEY_NEON_DATABASE_URL` and set `WONEY_DATABASE_MODE=verify`. Deploy. Woney checks table names, counts, contents, migration version and the shared AI allowance before Alembic can seed an empty branch. A successful check records a receipt on the imported branch. The live API must report `database_mode=verify`, `database_paused=true` and `database=up`. A green health check from the previous release is insufficient.
5. Set only `WONEY_DATABASE_MODE=neon` and deploy. Verify `database_mode=neon`, `database_paused=false`, continued private access and correct tester sign-in, MFA, accounts, budgets and activity. Subsequent starts do not query Render Postgres.
6. If the import fails **before the destination accepts traffic**, leave the app paused while correcting it. To resume on the untouched original, remove the staged Neon URL and restore `WONEY_DATABASE_MODE=primary` together. Discard any stale verification before retrying from a new snapshot.
7. **After the new branch accepts writes**, keep mode set to `neon`. Never switch back to the old snapshot or restore a backup without reconciling newer writes and AI spend. The receipt protects the allowance at import time. It cannot recover spend incurred after an old backup. Disable AI first and keep it disabled if the latest amount used is unknown.

[Neon Free limits](https://neon.com/docs/introduction/plans) apply. Avoid uptime pingers. Review usage and recovery options before handling real financial documents. Review the Blueprint separately before resyncing after retirement of the original database.
