# Statement review and bank connections

## Uploads

Use **Link accounts → Upload documents** to review a statement. Choose the account type and currency. Set the date order for ambiguous dates and the spending sign for credit cards with a single amount column. Compare the dates and amounts against the source, especially any repeated payments or skipped entries. Only checked rows are imported.

- CSV accepts comma, semicolon, tab and pipe separators, UTF-8, UTF-16 with a byte order mark and Windows-1252. Use a transaction date, description and signed amount, separate debit and credit, or a net cash amount for trades. Headerless exports must follow date, description, debit, credit, balance. English and common French column labels are supported.
- PDF requires selectable text and one dated activity per line with a decimal amount. Separate withdrawal and deposit columns must align with their headings. Export a CSV for scans, protected files, complex layouts, ambiguous years or multi-line rows. Woney does not send files to an OCR service or guess holdings from positions tables.
- Amounts keep the transaction currency. Different currencies are never converted or added together. Running balances and printed opening and closing balances are checked where supported. A mismatch prevents confirmation. A match covers the full parsed statement, before any manual exclusions.
- Imported statements track activity only. They do not establish an account balance or current holdings. Investment activity stays out of spending, budgets and surplus calculations. Use consistent institution, account name, type and currency when adding more statements to an existing account.

Limits are 5,000,000 bytes, 40 PDF pages and 2,000 candidate transactions. Split large exports by date range. PDF text extraction runs in a separate time-limited process with an additional memory limit on Linux.

## API and privacy

All requests require authentication, MFA and household membership. Only household owners may confirm imports or link and sync banks. A signed-in member can request an assistant preview with `purpose=assistant`. That preview cannot be confirmed. Document bytes are processed in memory. Woney writes no original file, filename, extracted text cache or preview to disk. The application sends no document or description to an external model. Confirmed transaction descriptions use the normal encrypted database field. Household records retain the account labels and selected transaction dates, amounts, currencies and local category matches.

1. POST multipart to `/v1/connections/import/preview` with `household_id`, `file`, `account_name`, `institution_name`, `account_type` (chequing, savings, credit, investment) and fallback `currency`. Optional `date_order` accepts auto, dmy or mdy. Optional `sign_mode` accepts auto, signed or invert. Review `issues`, `skipped`, `reconciliation` and `can_import`. Totals include all displayed rows, including possible duplicates.
2. Keep repeated rows unchecked by default. Rows marked `already_imported` cannot be selected. POST the same file and settings to `/v1/connections/import/confirm` with `preview_id` and `selected_ids` as a JSON array encoded in a form field. The API re-parses the statement and checks the original selection against current household activity before committing. HTTP 409 means a fresh review is required.
3. The deprecated `/v1/connections/import` path supports legacy clients submitting a clean CSV in one request. It rejects PDFs, duplicates, skipped rows and unresolved mismatches. Use the two-step flow for new clients.

## Provider checks

`GET /healthz` exposes `plaid_mode`, `flinks_mode` and `snaptrade_mode`. A mode reports configuration only. Validate the actual account, institution, callback and data entitlement before offering live access. The API has no built-in brokerage sandbox toggle.

For Flinks, configure `WONEY_FLINKS_BASE_URL`, `WONEY_FLINKS_CUSTOMER_ID`, `WONEY_FLINKS_AUTH_KEY` and `WONEY_FLINKS_API_KEY` on the API. The toolbox instance is for test connections only. The web app needs the provider iframe permitted in its content security policy. Follow [Flinks authentication](https://docs.flinks.com/guides/connect/authentication-reference) and the [reconnect guide](https://docs.flinks.com/guides/connect/resume-and-reconnect) for the correct instance and permissions. The server obtains a new short-lived token for the iframe and another for authorization. The API key is used only for data requests. Never log iframe URLs, event payloads or bank identifiers.

### Test a Canadian Flinks connection

Use the [official Toolbox table](https://docs.flinks.com/guides/getting-started/testing-environments) for all four server settings. The Dashboard Sandbox is only a preview. Toolbox is a shared public environment. Use synthetic information only. Choose Days90 or Days365 for WONEY_FLINKS_DAYS_OF_TRANSACTIONS. The default requests up to a year.

1. Confirm the API reports Flinks test mode. As an MFA-enabled household owner, open Connect and select Flinks. On mobile, the bank flow opens in your browser.
2. Choose Flinks Capital and use a [published test user](https://docs.flinks.com/guides/connect/flinks-connect/test-users). Finish in the bank window. Woney reads the returned login reference from the widget message and keeps it encrypted with the issuing instance. The account request excludes identity fields and KYC.
3. In Account, review the bank status. A pending import can resume with Sync. The server reuses the job for up to 30 minutes, then requests a fresh cached session. If the provider needs a new sign-in, choose Reconnect. Toolbox allows one active Flinks test bank per household in Woney.
4. Filter Activity by one Flinks account. In Insights select the same account, dates and currency. Compare the posted rows and totals after two syncs. Sync reads the latest data aggregated by Flinks. It does not trigger a live bank login.
5. Disconnect stops Woney sync, forgets the login and removes current balances while keeping past activity. It does not delete provider records on the shared instance. Avoid importing the same history again under a new login after disconnecting.

A change of instance or customer requires a fresh link. Woney will not send a login saved under one instance to another. Old links without an issuing instance also require a fresh link. Before any production rollout, review private instance provisioning, retention and upstream consent revocation separately.

Use [the deployment checklist](deploy.md) for Plaid and SnapTrade. A provider mode or successful mock test alone cannot confirm a live connection.
