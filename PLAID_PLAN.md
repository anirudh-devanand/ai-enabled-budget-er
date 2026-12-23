# Woney and Plaid Build Kit

## Goal

Rebuild the Plaid integration, deploy it, and connect one Canadian test bank in Sandbox. Verify what the household sees, including a second refresh.

## Scope

- Transactions supports ongoing account history and spending analysis. Request 365 days on initial linking, subject to the institution's available history. Keep Woney's existing merchant, categorization and correction rules.
- The hosted Next.js Connect page uses React Plaid Link. The mobile app opens that page. FastAPI owns the Plaid API calls and PostgreSQL owns each Item's sync state.
- Sandbox only for this release. The fixed Canadian fixture uses Tartan-Dominion Bank of Canada (ins_43). No account numbers, money movement, paid add-ons, real statements or real bank logins are required.

## Human tasks

| Task | Reason | Where | State |
| --- | --- | --- | --- |
| Confirm the Sandbox team and Transactions | Identify the intended environment | [Plaid Dashboard](https://dashboard.plaid.com/) | verified via the user and Build Kit |
| Set the Sandbox pair and CA on the API | Enable authenticated requests | [Render](https://dashboard.render.com/) | reported_done by the operator, presence verified via readiness. Credentials require a successful Link exchange to validate |
| Register an OAuth return address | Required for OAuth institutions | [Plaid Dashboard](https://dashboard.plaid.com/) | not_applicable for the selected non-OAuth test institution |
| Register a global webhook | Transaction updates use the per-Item URL sent at creation | [Plaid Dashboard](https://dashboard.plaid.com/) | not_applicable |

## Implementation checklist

- [x] Require MFA and household ownership for Link creation, exchange, reconnect, Sandbox setup and disconnect.
- [x] Keep credentials and the per-Item encrypted cursor on the server. Bind Items to an environment. Allow one connected Item per household, environment and institution.
- [x] Fetch all pages with /transactions/sync, retry a mutated set from the committed cursor, and apply posted additions, changes and removals atomically.
- [x] Verify signed webhooks on the original request bytes. Schedule a refresh only for an existing Item in the same environment. Serialize refreshes on the bank row.
- [x] Show incomplete history and repair options. Remove the upstream Item on disconnect, retain previous activity and exclude stale balances.

## Acceptance

Round 1 covers the local API, migration, simulated bank lifecycles and browser scenarios. The deployed connection and final Build Kit verdict require separate live checks. A configured health flag alone does not validate the key pair.

## Maintenance

Use Plaid MCP Build Kit guidance before changing the integration. Rerun its acceptance checklist on the exact release. Keep the workflow reference and operator evidence outside source control. Never include credentials or financial payloads in diagnostics. Webhook work runs in the API process. After a restart, use Sync to resume an interrupted refresh from the last committed cursor.

## How to test

### Sandbox Link

1. Run the API after applying Alembic migrations and deploy the web app against that API. Set WONEY_PLAID_ENV=sandbox, WONEY_PLAID_COUNTRY_CODES=CA and WONEY_PLAID_PRODUCTS=transactions. Use server-only Sandbox credentials. Render supplies the callback origin. For another host set WONEY_PLAID_WEBHOOK_URL to the public HTTPS endpoint ending in /v1/connections/plaid/webhook.
2. Sign into an MFA-enabled test household as owner. Open Connect and verify Test mode. Open Plaid Link and select Tartan-Dominion. Use the [official synthetic user](https://plaid.com/docs/sandbox/test-credentials/) only.
3. Alternatively select Add test bank once for an unlinked test household. This uses Plaid's Sandbox public token endpoint and the same exchange and sync code. Do not run both routes to create two copies of one bank.

### History and repair

1. Check Account for the institution. During import wait for the signed notification, then reopen Account or use Sync. Check the account's currency, transactions and spending in Activity and Insights.
2. Refresh twice. Posted rows should appear once. Reconnect repairs the existing Item when permissions expire.
3. In a disposable test household, confirm disconnect. The bank should stop syncing and old activity should remain. For the requested live test, leave the bank connected.

### Local regression checks

Run the backend tests against disposable storage with no external credentials. Run the browser suite including e2e/plaid.spec.ts against an isolated build. The synthetic cases include a CAD 19.95 cafe purchase and a CAD 850.50 payroll deposit in different households. Confirm the purchase is negative and the deposit positive.

## Decisions made

The owner requested Canadian Sandbox testing and retaining the temporary database. This implementation uses a hosted Link flow, a server-restricted sample shortcut and a one-bank-per-institution guard. The restriction avoids accidental duplicate imports but also prevents adding a second login to the same institution while the first link is active.

## Open questions

No production bank test is planned. A durable store, tested recovery and a separate production readiness review are needed before using real financial data.
