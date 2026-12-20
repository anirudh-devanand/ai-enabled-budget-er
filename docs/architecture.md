# Architecture

Woney is a personal-finance platform: iOS + Android apps, a full web app, and a
Python backend that syncs bank data, enriches transactions, and drives an AI assistant and budget
planner.

## Monorepo layout

```
ai-enabled-budget-er/
  apps/
    web/            Next.js public website and signed-in app
    mobile/         Expo React Native app (iOS + Android)
  packages/
    api-client/     shared TypeScript API client used by web and mobile
  backend/
    app/
      core/         config, database, security primitives, shared dependencies
      auth/         registration, login, tokens, MFA
      users/        user profile endpoints
      households/   household + membership endpoints
      connections/  Plaid, SnapTrade, demo, statement imports and legacy Flinks
      enrichment/   categorization cascade: normalizer, rules, corrections
    alembic/        migrations
    tests/
  docs/
    adr/            architecture decision records
    architecture.md
    deploy.md       production hosting runbook (Render/Fly + Vercel + EAS)
    market-research.md
  docker-compose.yml
  render.yaml       Render Blueprint (API + Postgres)
  fly.toml          Fly.io alternative for API
  vercel.json       Vercel install/build for web workspace
  .github/workflows/ci.yml
```

The backend is a modular monolith. Its domains include `auth`, `users`, `households`,
`connections`, `enrichment`, `budgets`, `metrics`, `planner`, `assistant`, `notifications`.
## Entity-relationship diagram

This diagram shows core relationships. See [migrations](../backend/alembic/versions/) for the current database schema, including brokerage holdings and balance verification.

```mermaid
erDiagram
    USERS ||--o{ AUTH_SESSIONS : has
    USERS ||--o{ HOUSEHOLD_MEMBERS : joins
    HOUSEHOLDS ||--o{ HOUSEHOLD_MEMBERS : contains
    HOUSEHOLDS ||--o{ BANK_CONNECTIONS : links
    BANK_CONNECTIONS ||--o{ ACCOUNTS : provides
    ACCOUNTS ||--o{ TRANSACTIONS : records
    TRANSACTIONS ||--|| TRANSACTION_ENRICHMENTS : "resolved by"
    TRANSACTION_ENRICHMENTS }o--|| MERCHANTS : identifies
    TRANSACTION_ENRICHMENTS }o--|| CATEGORIES : classifies
    CATEGORIES ||--o{ CATEGORY_RULES : "overridden by"
    MERCHANTS ||--o{ RECURRING_SERIES : generates
    HOUSEHOLDS ||--o{ BUDGETS : plans
    BUDGETS ||--o{ BUDGET_PERIODS : "cycles as"
    BUDGET_PERIODS ||--o{ BUDGET_CATEGORIES : allocates
    HOUSEHOLDS ||--o{ GOALS : targets
    GOALS ||--o{ PLANS : "planned by"
    PLANS ||--o{ PLAN_ITEMS : contains
    USERS ||--o{ CONVERSATIONS : chats
    CONVERSATIONS ||--o{ MESSAGES : contains
    USERS ||--o{ NOTIFICATIONS : receives
    USERS ||--o{ AUDIT_LOG : "acted in"

    USERS {
        uuid id PK
        string email UK
        string password_hash
        string mfa_secret "nullable, TOTP"
        bool mfa_enabled
        datetime created_at
    }
    AUTH_SESSIONS {
        uuid id PK
        uuid user_id FK
        string refresh_token_hash UK
        datetime expires_at
        datetime revoked_at "nullable"
        string user_agent "nullable"
        datetime created_at
    }
    HOUSEHOLDS {
        uuid id PK
        string name
        datetime created_at
    }
    HOUSEHOLD_MEMBERS {
        uuid id PK
        uuid household_id FK
        uuid user_id FK
        string role "owner | member"
        datetime created_at
    }
    BANK_CONNECTIONS {
        uuid id PK
        uuid household_id FK
        string provider "flinks"
        string login_id_encrypted
        string institution_name "nullable"
        string status "pending | active | error"
        datetime last_synced_at "nullable"
        datetime created_at
    }
    ACCOUNTS {
        uuid id PK
        uuid connection_id FK
        string external_id UK
        string name
        string type
        string currency
        decimal balance
        string masked_number "nullable, last 4"
    }
    TRANSACTIONS {
        uuid id PK
        uuid account_id FK
        string external_id UK
        date date
        string raw_description
        decimal amount "positive in, negative out"
        string currency
        decimal balance_after "nullable"
    }
```

Registering a user creates a personal household with an owner membership. Inviting existing users is supported by the API.

## Categorization

A correction creates a household rule for matching transactions. Built-in merchant rules, similarity matching and optional model enrichment cover additional descriptions. When a transaction needs review, the customer can correct the name or category in Activity. See [the original categorization design](adr/0006-enrichment-cascade.md).

## Connections

The mobile app opens the matching Connect tab in a web browser. Sign-in preserves the selected method. The user completes authorization in the browser, then returns to mobile to refresh.

1. **Banks** use Plaid Link. The API exchanges a public token and stores the provider credentials encrypted. A sync reads account balances and transaction pages. If the institution requires fresh consent the client offers reconnection.
2. **Brokerages** use the read-only SnapTrade portal. Woney verifies the return, records the connected accounts and refreshes positions. A verified provider total takes precedence. If absent, the fallback requires complete same-currency cash and positions.
3. **CSV** accepts signed amounts or debit and credit columns. A statement has a selected currency and no verified account balance. A demo connection creates synthetic history for testing. Flinks remains a legacy adapter.

Home groups visible balances by currency. The API returns a missing total if a required balance is absent. Cash-flow, budgeting and planning queries filter by currency and exclude SnapTrade activity. For details on the transition see [release instructions](deploy.md).

## Authentication

Email registration uses Argon2id password hashes. Configured OAuth providers use stable provider identities. An existing account requires its original sign-in method. Login can require an email code or enrolled authenticator. A successful challenge issues a short-lived access token and a rotating refresh session. Web refresh uses an HttpOnly cookie. Mobile uses device storage. Sign-out revokes the presented session.

## Further reading

The [decision records](adr/) describe earlier choices, including the original Flinks integration. Current behavior is reflected in the API, database migrations and [tests](../backend/tests). See [assistant data handling](assistant-privacy.md) for household scoping and external model use.
