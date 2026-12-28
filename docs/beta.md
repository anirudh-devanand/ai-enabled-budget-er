# Woney beta checks

## Private deployment

See [free beta setup](free-beta-setup.md) for the staged database transfer and email verification instructions.

Production and Render use private beta safeguards. The public home page has an interactive sample. Only existing accounts can sign in. Use synthetic data with the temporary database.

1. Check `/healthz` for a healthy database, `private_beta=true`, `email_signup_available=false`, `statements_enabled=false` and disabled bank provider modes. Provider configuration alone cannot verify delivery.
2. Use the existing tester account. Restart any sign-in started before the migration. Verify the emailed code, add an authenticator and store the recovery codes privately. On later sign-ins, use a fresh authenticator or recovery code. The website renders enrollment QR codes locally. Expo Go uses the private setup key. Its social sign-in opens the Woney website and passes a single-use pairing code back through the tester.
3. Under Add activity, try the sample bank twice and check that only one copy appears. Preview the sample statement, select rows and import. Personal CSV and PDF uploads stay closed, including through older clients.
4. Enable AI assistance in Account. Ask about weekend versus weekday spending, then change the date range. Compare figures to Activity. Turn AI off and verify local reports still work. See [assistant limits](assistant-privacy.md).

## Before opening registration

- Keep `WONEY_BETA_SIGNUPS_ENABLED` and `WONEY_BETA_STATEMENTS_ENABLED` off pending explicit release approval. They are independent switches. No switch enables bank linking during this beta.
- Confirm delivery from a verified sending domain. The [Resend test sender](https://resend.com/docs/knowledge-base/403-error-resend-dev-domain) can send only to its owner. Test password reset and delivery with the authorized account.
- Check Google account eligibility and the Woney web origin. Apple requires its own [App ID, Services ID and registered redirect](https://developer.apple.com/help/account/capabilities/configure-sign-in-with-apple-for-the-web/). Test both web callbacks and the Expo Go handoff with authorized testers.
- Prepare a separate durable database. Run Alembic to head, rehearse backup and restore, verify encryption keys and preserve the used AI allowance before switching. Keep the previous database intact. Moving accounts and records needs separate approval.
- Review public hosting terms, abuse controls, provider retention and phone distribution. Test with a signed build before a mobile store release.

## Earlier development checks

**Beta testing only.** Use isolated accounts, generated transactions and simulated providers. Local checks require no production credentials, bank data or customer messages.

| Phase | Checked locally | Still needs live confirmation |
|---|---|---|
| 0 · Service and balances | PostgreSQL 17 upgrade from an empty database through revision 0014 to 0015. Readiness and failure handling. Separate currency totals, liabilities, unavailable balances, cash and holdings, provider totals and CSV exclusions. | Identify the existing Render service and database, confirm recoverability and keys, rehearse restore, confirm readiness on the intended host and reconcile refreshed provider data. |
| 1 · Sign-in and connections | Registration, development MFA, session rotation, simulated email and provider sign-in, Plaid sync and reconnect, brokerage fixtures, CSV import, mobile browser destinations. | Verify email receipt and reset links, each enabled sign-in provider, real Plaid and read-only SnapTrade connections for Wealthsimple and Interactive Brokers, and a browser handoff back to each physical phone. |
| 2 · Planning, assistant and design | Currency-specific goals, budgets and Insights. An imported USD transaction agrees across spending reports and the local assistant. Conversation reload and recovery after response loss. Website, dashboard, mobile screens and both Expo exports. | Check optional external model behavior and retention settings before enabling it. Test large text, screen readers, slow networks, interruptions and sign-out on physical devices. Obtain signed builds for distribution. |
| Additional release checks | Browser and shared client tests, mobile helper tests, Python suite, clean dependency install, Next.js production build and Compose configuration. Automated workflow updated. | Run the workflow on the intended repository and verify a deployed container, public web build and signed phone builds. |

## Decision checks

- The original database host stopped resolving. A fresh free database restored availability without recovering previous accounts. Use [Render recovery](hosting-rename.md) and keep real financial records out of this temporary deployment.
- Before rollout, validate [the deployment checklist](deploy.md). Confirm a restorable backup and the correct existing encryption key before any change to production data.
- A reporting fixture with CAD 100 cash and CAD 1,400 in holdings should show CAD 1,500 when no provider total is supplied. A provider-reported zero remains zero. USD remains separate. Missing prices or a partial mixed-currency snapshot must leave an unverified balance unavailable.
- After upgrading a linked household, refresh each connection before comparing the new totals. Activity-only statement accounts have no balance. Confirm debits reduce cash flow and a stock trade does not count as spending.
- For sign-in and import checks, use a disposable household. Ensure account switching clears the visible conversation. Check the [assistant disclosure](assistant-privacy.md) and keep external calls disabled until the chosen settings have been reviewed.
- Record the release identifier, pass or fail and time of each live check. Keep credentials, codes and personal financial information out of issue reports.

## Verify cash flow

- Choose **Explore cash flow** in the sample household, then switch between CAD and USD. These are fictional amounts.
- In a test household, open **Home → Sankey diagram** or **Insights → Cash flow → Sankey**. On mobile use **Activity → Cash flow**. Change the period and currency and check that old categories clear.
- Compare both sides with the period summary. Inflows plus any deficit equal outflows plus any surplus. Transfers count toward gross activity. Brokerage transactions are excluded. Expand grouped categories to check the smaller amounts.
