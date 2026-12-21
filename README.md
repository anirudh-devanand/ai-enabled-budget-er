# Woney

Woney is a Canadian personal finance app for the web, iOS and Android. Use the public sample to explore a household in CAD and USD. Sign in to review transactions, connect accounts, plan budgets, track goals and ask questions about your household.

**Release status** — Local beta candidate. A working production service, live provider connections and physical phone builds still require verification. See [beta checks](docs/beta.md), [hosting recovery](docs/hosting-rename.md) and [deployment](docs/deploy.md).

See [rollout costs and planning decisions](docs/woney-rollout.md) and [statement import limits](docs/statement-imports.md).

## How balances work

- Home lists each currency separately. Credit card debt reduces the total in its own currency. There is no exchange-rate assumption.
- A brokerage's reported account total takes precedence. An estimate from cash and all holdings requires a complete snapshot in one currency. Holdings shown beneath the account are already included.
- A missing balance makes that currency total unavailable. Imported statements contribute transactions only. Home indicates when provider data needs a refresh.
- Insights, budget proposals and plans use the selected currency. Brokerage trades are excluded from household cash flow.
- The assistant reads household summaries and can answer locally without external model access. Review [what can leave Woney](docs/assistant-privacy.md) before enabling the optional model.

## Run locally

Use Node 22.13 or newer on the Node 22 line, npm, Python 3.12 and PostgreSQL 17. Docker Compose can run the API and database together. Use a separate development project with disposable data for evaluation.

```sh
docker compose up --build
```

In a second terminal, from the repository root, run

```sh
npm ci
npm run dev --workspace apps/web
```

Open [the website](http://localhost:3000) and check [API readiness](http://localhost:8000/healthz). Sign up with a test identity. A development API with no email provider can display its verification code on the sign-in page. Use **Link accounts → Demo** in an empty household. This adds sample records to the household. For the mobile app, set `EXPO_PUBLIC_API_URL` and `EXPO_PUBLIC_WEB_URL` to development origins reachable from the device, then run `npm run start:mobile`. Mobile Connect opens the web app in the browser.

For a standalone API, install `backend/requirements.txt` in a Python virtual environment, set `WONEY_DATABASE_URL` to a disposable database and run `python -m alembic upgrade head` followed by `python -m uvicorn app.main:app` from `backend`. Existing installations require a backup before migration and a fresh provider sync after revision `0015_verified_balances`.

## Test

```sh
npm run typecheck
node --experimental-strip-types --test apps/mobile/tests/mobile.test.mjs
docker compose config -q
cd backend
python -m pytest -q
```

For browser tests, from the root set `NEXT_PUBLIC_API_URL=http://127.0.0.1:18127` in the build environment, run `npm run build:web`, install Chromium with `npx playwright install chromium`, then run `npx playwright test`. Playwright starts the site on loopback port 3197. The database test is opt-in and writes synthetic records. Run it only with the isolated development API in [the CI workflow](.github/workflows/ci.yml). The remaining tests use fixtures.

## Project guide

- [Architecture](docs/architecture.md) and [design decisions](docs/design.md)
- [Next.js web app](apps/web), [Expo mobile app](apps/mobile) and [shared API client](packages/api-client)
- [FastAPI backend](backend) and [PostgreSQL migrations](backend/alembic/versions)
