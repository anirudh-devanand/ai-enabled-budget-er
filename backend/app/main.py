import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import text

from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.responses import JSONResponse
from app.account.email import email_configured, public_email_available
from app.core import ai_budget as _ai_budget  # noqa: F401  (register allowance table)
from app.account.router import router as account_router
from app.assistant.router import router as assistant_router
from app.auth.router import router as auth_router
from app.budgets.router import router as budgets_router
from app.connections.plaid_webhooks import router as plaid_webhook_router
from app.connections.router import router as connections_router
from app.core.config import get_settings
from app.core.database import get_engine
from app.core.security_headers import SecurityHeadersMiddleware
from app.enrichment.router import categories_router, transactions_router
from app.households.router import router as households_router
from app.metrics.router import router as metrics_router
from app.notifications.router import ops_router, router as notifications_router
from app.planner.router import router as goals_router
from app.users.router import router as users_router

settings = get_settings()
READINESS_TIMEOUT_SECONDS = 3.0


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Fail fast on boot if production secrets are missing.
    get_settings().assert_production_safe()
    yield


app = FastAPI(
    title="Woney API",
    version="0.2.0",
    debug=settings.debug,
    lifespan=lifespan,
)


@app.middleware("http")
async def maintenance(request: Request, call_next):
    # Even reads may rotate sessions or sync a bank. Drain all application
    # traffic before taking the snapshot. Keep liveness and readiness usable.
    if get_settings().database_paused and request.url.path not in {"/healthz", "/livez"}:
        return JSONResponse(
            status_code=503,
            content={"detail": "Woney is moving its database. Please try again shortly."},
            headers={"Retry-After": "120", "Cache-Control": "no-store"},
        )
    return await call_next(request)


origins = settings.cors_origin_list()
# Last added = outermost. Security headers should wrap CORS responses.
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins if origins else ["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(SecurityHeadersMiddleware)

app.include_router(auth_router)
app.include_router(users_router)
app.include_router(account_router)
app.include_router(households_router)
app.include_router(plaid_webhook_router)
app.include_router(connections_router)
app.include_router(categories_router)
app.include_router(transactions_router)
app.include_router(budgets_router)
app.include_router(metrics_router)
app.include_router(goals_router)
app.include_router(assistant_router)
app.include_router(notifications_router)
app.include_router(ops_router)


@app.get("/livez", tags=["ops"])
async def livez() -> dict:
    """Process liveness only. Hosting readiness should continue using /healthz."""
    return {"status": "ok"}


@app.exception_handler(RequestValidationError)
async def safe_validation_error(request, exc: RequestValidationError):
    # FastAPI's default validation detail can echo sensitive request fields.
    if request.url.path.startswith(("/v1/auth/", "/v1/account/", "/v1/assistant/")):
        return JSONResponse(
            status_code=422, content={"detail": "Check the submitted fields and try again."},
            headers={"Cache-Control": "no-store"},
        )
    return await request_validation_exception_handler(request, exc)


@app.head("/healthz", include_in_schema=False)
@app.get("/healthz", tags=["ops"])
async def healthz() -> dict:
    """Bounded readiness probe, including database connectivity."""
    s = get_settings()
    flags = {
        "database_paused": s.database_paused,
        "database_mode": s.database_mode,
        "private_beta": s.public_beta,
        "statements_enabled": s.statements_enabled,
        "plaid_configured": s.plaid_configured,
        "plaid_env": s.plaid_env,
        "plaid_mode": s.plaid_mode,
        "flinks_configured": s.flinks_mode != "disabled",
        "flinks_mode": s.flinks_mode,
        "flinks_connect_url": s.flinks_connect_url,
        "snaptrade_mode": "live" if s.snaptrade_configured else "disabled",
        "snaptrade_configured": s.snaptrade_configured,
        "google_oauth_configured": bool(s.google_identity_client_id),
        "apple_oauth_configured": s.apple_oauth_configured,
        "microsoft_oauth_configured": s.microsoft_oauth_configured,
        "llm_configured": s.llm_outbound_enabled,
        "llm_provider": s.suggestion_provider,
        "llm_enabled": bool(s.llm_enabled),
        "llm_privacy_strict": s.llm_privacy_strict,
        "email_provider": s.email_provider,
        "email_configured": email_configured(),
        "email_signup_available": public_email_available() and (not s.public_beta or s.beta_signups_enabled),
    }
    try:
        # Render must receive a response within five seconds. Bound the
        # connection pool wait as well as the query. No account data is read.
        async with asyncio.timeout(READINESS_TIMEOUT_SECONDS):
            async with get_engine().connect() as conn:
                if conn.dialect.name == "postgresql":
                    await conn.execute(text(
                        "SELECT a.balance_verified, u.ai_enabled, u.ai_provider, u.ai_chat_consent, "
                        "c.household_id, m.updated_at, b.plaid_cursor "
                        "FROM accounts a, users u, categories c, conversations m, bank_connections b LIMIT 0"
                    ))
                else:
                    await conn.execute(text("SELECT 1"))
        return {"status": "ok", "database": "up", **flags}
    except Exception as exc:
        raise HTTPException(
            status_code=503, detail={"status": "degraded", "database": "down", **flags}
        ) from exc
