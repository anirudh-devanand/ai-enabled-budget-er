import uuid
from datetime import date
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.security_events import record_security_event
from app.connections import service, statements
from app.connections import snaptrade as snaptrade_mod
from app.connections.demo_seed import DemoSeedProvider
from app.connections.flinks import FlinksProvider
from app.connections.models import BankConnection
from app.connections.plaid import TEST_BANK_NAME, TEST_INSTITUTION, PlaidProvider, public_reason
from app.connections.plaid_sync import access_token_for
from app.connections.provider import BankProvider, ProviderError, ProviderSnapshot
from app.connections.schemas import (
    AccountDetailResponse,
    AccountResponse,
    AccountUpdateRequest,
    ConnectionCreateRequest,
    ConnectionResponse,
    CsvImportResponse,
    FlinksPortalRequest,
    FlinksPortalResponse,
    HoldingListResponse,
    HoldingResponse,
    PlaidExchangeRequest,
    PlaidLinkTokenRequest,
    PlaidLinkTokenResponse,
    PlaidSandboxRequest,
    SnapTradeCompleteRequest,
    SnapTradePortalRequest,
    SnapTradePortalResponse,
    SyncMineResponse,
    TransactionListResponse,
    TransactionResponse,
)
from app.connections.snaptrade import SnapTradeProvider
from app.connections.statement_upload import read_upload
from app.connections.sample_statement import SampleRequest, ConfirmSample, sample_statement
from app.core.config import get_settings
from app.core.database import get_db
from app.core.deps import get_current_user
from app.enrichment.normalize import prettify_descriptor
from app.enrichment.service import enrichment_maps
from app.users.models import User

async def _bank_access(request: Request):
    # Also protect clients installed before the beta, including deep links.
    if not get_settings().public_beta:
        return
    path = request.scope["route"].path
    if path.startswith(("/v1/connections/plaid/", "/v1/connections/flinks/", "/v1/connections/snaptrade/")) or path == "/v1/connections/plaid":
        if not path.endswith("/disconnect"):
            raise HTTPException(403, "Bank linking is paused in the private beta.")


router = APIRouter(prefix="/v1/connections", tags=["connections"], dependencies=[Depends(_bank_access)])

DbDep = Annotated[AsyncSession, Depends(get_db)]
CurrentUser = Annotated[User, Depends(get_current_user)]


class CompositeBankProvider:
    def __init__(self) -> None:
        self._flinks = FlinksProvider()
        self._demo = DemoSeedProvider()
        self._snaptrade = SnapTradeProvider()

    async def fetch_snapshot(self, login_id: str) -> ProviderSnapshot:
        if login_id.startswith("demo-seed:"):
            return await self._demo.fetch_snapshot(login_id)
        if login_id.startswith(("access-", "plaid:")):
            raise ProviderError("Plaid requires an Item sync.")
        if login_id.startswith("snaptrade:"):
            return await self._snaptrade.fetch_snapshot(login_id)
        if login_id.startswith("csv:"):
            raise ProviderError("CSV imports cannot be re-synced from the aggregator")
        return await self._flinks.fetch_snapshot(login_id)


def get_provider() -> BankProvider:
    return CompositeBankProvider()


ProviderDep = Annotated[BankProvider, Depends(get_provider)]


async def _require_membership(db: AsyncSession, user: User, household_id: uuid.UUID) -> None:
    if not await service.user_in_household(db, user.id, household_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Household not found")



async def _require_mfa_enabled(
    user: User, db: AsyncSession, request: Request | None = None
) -> None:
    """Bank connect/sync/import require MFA (stable detail for clients)."""
    if not user.mfa_enabled:
        await record_security_event(
            db,
            event_type="mfa_gate_denied",
            user_id=user.id,
            request=request,
            commit=True,
        )
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            detail="mfa_required",
        )


async def _require_owner(db: AsyncSession, user: User, household_id: uuid.UUID) -> None:
    if not await service.user_is_household_owner(db, user.id, household_id):
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            "Only household owners can link or sync banks",
        )


def _tx_responses(items, enrichments, merchants, categories) -> list[TransactionResponse]:
    responses: list[TransactionResponse] = []
    for t in items:
        enrichment = enrichments.get(t.id)
        merchant = merchants.get(enrichment.merchant_id) if enrichment else None
        category = categories.get(enrichment.category_id) if enrichment else None
        plain = service.transaction_plaintext_description(t)
        responses.append(
            TransactionResponse(
                id=t.id,
                account_id=t.account_id,
                date=t.date,
                raw_description=plain,
                amount=t.amount,
                currency=t.currency,
                display_name=merchant.name if merchant else prettify_descriptor(plain),
                merchant_name=merchant.name if merchant else None,
                category_id=category.id if category else None,
                category_name=category.name if category else None,
                needs_review=enrichment.needs_review if enrichment else True,
            )
        )
    return responses


@router.post("/plaid/link-token", response_model=PlaidLinkTokenResponse)
async def create_plaid_link_token(
    body: PlaidLinkTokenRequest, user: CurrentUser, db: DbDep, request: Request, response: Response
):
    response.headers["Cache-Control"] = "private, no-store"
    await _require_mfa_enabled(user, db, request)
    await _require_membership(db, user, body.household_id)
    await _require_owner(db, user, body.household_id)
    access_token: str | None = None
    update_mode = False
    if body.connection_id is not None:
        connection = await service.get_connection_for_user(db, body.connection_id, user.id)
        if connection is None or connection.household_id != body.household_id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Connection not found")
        if connection.provider != "plaid":
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                "Only Plaid connections can be reconnected with Link update mode",
            )
        try:
            access_token = access_token_for(connection)
        except ProviderError:
            raise HTTPException(409, "plaid_incompatible") from None
        update_mode = True
    try:
        token = await PlaidProvider().create_link_token(
            client_user_id=str(user.id),
            access_token=access_token,
        )
    except ProviderError as exc:
        raise HTTPException(503, public_reason(exc)) from None
    await record_security_event(
        db,
        event_type="plaid_link_token",
        user_id=user.id,
        request=request,
        meta={
            "household_id": str(body.household_id),
            "update_mode": update_mode,
            "connection_id": str(body.connection_id) if body.connection_id else None,
        },
        commit=True,
    )
    return PlaidLinkTokenResponse(link_token=token, update_mode=update_mode)


@router.post("/plaid/{connection_id}/reauth-complete", response_model=ConnectionResponse)
async def complete_plaid_reauth(
    connection_id: uuid.UUID,
    user: CurrentUser,
    db: DbDep,
    provider: ProviderDep,
    request: Request,
):
    """After Plaid Link update mode succeeds, pull a fresh snapshot."""
    await _require_mfa_enabled(user, db, request)
    connection = await service.get_connection_for_user(db, connection_id, user.id)
    if connection is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Connection not found")
    await _require_owner(db, user, connection.household_id)
    if connection.provider != "plaid" or connection.status == "disconnected":
        raise HTTPException(409, "plaid_incompatible")
    try:
        connection = await service.sync_connection(db, connection, provider)
    except ProviderError as exc:
        code = getattr(exc, "code", None)
        if code == "ITEM_LOGIN_REQUIRED":
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                detail={
                    "code": "ITEM_LOGIN_REQUIRED",
                    "message": (
                        "Bank login is still required. Finish Plaid Link update mode and try again."
                    ),
                    "connection_id": str(connection.id),
                    "household_id": str(connection.household_id),
                    "institution_name": connection.institution_name,
                },
            ) from exc
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"Bank sync failed: {exc}") from exc
    await record_security_event(
        db,
        event_type="plaid_reauth_complete",
        user_id=user.id,
        request=request,
        meta={"connection_id": str(connection_id)},
        commit=True,
    )
    return connection


async def _existing_item(db: AsyncSession, item_id: str) -> BankConnection | None:
    return await db.scalar(select(BankConnection).where(BankConnection.plaid_item_id == item_id))


async def _bank_already_linked(db: AsyncSession, household_id: uuid.UUID, institution: str) -> bool:
    return await db.scalar(select(BankConnection.id).where(
        BankConnection.household_id == household_id,
        BankConnection.plaid_env == get_settings().plaid_env,
        BankConnection.plaid_institution_id == institution,
        BankConnection.status != "disconnected",
    )) is not None


async def _link_plaid(
    db: AsyncSession, user: User, household_id: uuid.UUID, request: Request,
    *, public_token: str | None = None, link_session_id: str | None = None,
) -> BankConnection:
    await _require_mfa_enabled(user, db, request)
    await _require_membership(db, user, household_id)
    await _require_owner(db, user, household_id)
    settings = get_settings()
    sample = public_token is None
    if sample:
        if settings.plaid_mode != "test":
            raise HTTPException(404, "plaid_incompatible")
        if await _bank_already_linked(db, household_id, TEST_INSTITUTION):
            raise HTTPException(409, "plaid_duplicate")

    plaid = PlaidProvider()
    try:
        item = await plaid.exchange_public_token(
            public_token or await plaid.create_canadian_sample()
        )
    except ProviderError as exc:
        raise HTTPException(502, public_reason(exc)) from None

    existing = await _existing_item(db, item.item_id)
    if existing:
        if existing.household_id == household_id and existing.status != "disconnected":
            return existing
        raise HTTPException(409, "plaid_duplicate")

    try:
        info = await plaid.get_item(item.access_token)
        institution = info.get("institution_id")
        if (
            info.get("item_id") != item.item_id or not isinstance(institution, str)
            or not institution or (sample and institution != TEST_INSTITUTION)
        ):
            raise HTTPException(409, "plaid_incompatible")
        if await _bank_already_linked(db, household_id, institution):
            raise HTTPException(409, "plaid_duplicate")
        name = (TEST_BANK_NAME if institution == TEST_INSTITUTION
                else await plaid.get_institution_name(institution))
        connection = await service.create_connection(
            db, household_id, item.access_token, provider="plaid", institution_name=name,
            plaid_item_id=item.item_id, plaid_env=settings.plaid_env,
            plaid_institution_id=institution,
        )
    except (ProviderError, HTTPException, IntegrityError) as exc:
        # A concurrent exchange might already own this exact Item. Revoke
        # only the redundant upstream Item, never the committed connection.
        await db.rollback()
        if not await _existing_item(db, item.item_id):
            try:
                await plaid.remove_item(item.access_token)
            except ProviderError:
                raise HTTPException(502, "plaid_unavailable") from None
        if isinstance(exc, HTTPException):
            raise
        if isinstance(exc, IntegrityError):
            raise HTTPException(409, "plaid_duplicate") from None
        raise HTTPException(502, public_reason(exc)) from None

    # Link succeeded. If history is delayed, surface the saved connection and
    # let a webhook or Refresh resume the import without creating another Item.
    try:
        connection = await service.sync_connection(db, connection, plaid)
    except ProviderError:
        await db.refresh(connection)
    # Non-secret Plaid support reference, never a Link token or arbitrary metadata.
    meta = {"connection_id": str(connection.id), "provider": "plaid", "sample": sample}
    if link_session_id:
        try:
            meta["link_session_id"] = str(uuid.UUID(link_session_id))
        except ValueError:
            pass
    await record_security_event(
        db, event_type="plaid_connection_created", user_id=user.id, request=request,
        meta=meta,
        commit=True,
    )
    return connection


@router.post("/plaid", response_model=ConnectionResponse, status_code=201)
async def create_plaid_connection(
    body: PlaidExchangeRequest, user: CurrentUser, db: DbDep, request: Request,
):
    return await _link_plaid(
        db, user, body.household_id, request,
        public_token=body.public_token, link_session_id=body.link_session_id,
    )


@router.post("/plaid/sandbox", response_model=ConnectionResponse, status_code=201)
async def create_canadian_sample(
    body: PlaidSandboxRequest, user: CurrentUser, db: DbDep, request: Request,
):
    return await _link_plaid(db, user, body.household_id, request)


@router.post("/plaid/{connection_id}/disconnect", response_model=ConnectionResponse)
async def disconnect_plaid(
    connection_id: uuid.UUID, user: CurrentUser, db: DbDep, request: Request,
):
    await _require_mfa_enabled(user, db, request)
    connection = await service.get_connection_for_user(db, connection_id, user.id)
    if connection is None or connection.provider != "plaid":
        raise HTTPException(404, "Connection not found")
    await _require_owner(db, user, connection.household_id)
    await db.refresh(connection, with_for_update=True)
    if connection.status == "disconnected":
        return connection
    try:
        token = access_token_for(connection)
    except ProviderError:
        raise HTTPException(409, "plaid_incompatible") from None
    try:
        await PlaidProvider().remove_item(token)
    except ProviderError as exc:
        raise HTTPException(502, public_reason(exc)) from None
    connection = await service.mark_plaid_disconnected(db, connection)
    await record_security_event(
        db, event_type="plaid_disconnected", user_id=user.id, request=request,
        meta={"connection_id": str(connection_id)}, commit=True,
    )
    return connection


@router.post("/snaptrade/portal", response_model=SnapTradePortalResponse)
async def create_snaptrade_portal(
    body: SnapTradePortalRequest, user: CurrentUser, db: DbDep, request: Request
):
    await _require_mfa_enabled(user, db, request)
    await _require_membership(db, user, body.household_id)
    await _require_owner(db, user, body.household_id)

    settings = get_settings()
    if not settings.snaptrade_configured:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Brokerage linking is not configured yet",
        )
    suffix = f"/connect?household={body.household_id}&snaptrade=return"
    origin = settings.resolved_public_app_url()
    redirect = body.custom_redirect or f"{origin}{suffix}"
    destinations = [origin, *settings.cors_origin_list()]
    if redirect not in {f"{site.rstrip('/')}{suffix}" for site in destinations}:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Use this household's Connect page")
    try:
        st_user_id, st_secret = await snaptrade_mod.ensure_snaptrade_user(db, user)
        portal_url = await snaptrade_mod.create_portal_url(
            user_id=st_user_id,
            user_secret=st_secret,
            custom_redirect=redirect,
            broker=body.broker,
            reconnect=body.reconnect,
        )
    except ProviderError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc
    await record_security_event(
        db,
        event_type="snaptrade_portal",
        user_id=user.id,
        request=request,
        meta={
            "household_id": str(body.household_id),
            "broker": body.broker,
            "reconnect": body.reconnect,
        },
        commit=True,
    )
    return SnapTradePortalResponse(portal_url=portal_url, configured=True)


@router.post(
    "/snaptrade/complete",
    response_model=ConnectionResponse,
    status_code=status.HTTP_201_CREATED,
)
async def complete_snaptrade_connection(
    body: SnapTradeCompleteRequest,
    user: CurrentUser,
    db: DbDep,
    provider: ProviderDep,
    request: Request,
):
    await _require_mfa_enabled(user, db, request)
    await _require_membership(db, user, body.household_id)
    await _require_owner(db, user, body.household_id)

    if not get_settings().snaptrade_configured:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Brokerage linking is not configured yet",
        )
    try:
        st_user_id, st_secret = await snaptrade_mod.ensure_snaptrade_user(db, user)
        auths = await snaptrade_mod.list_authorizations(
            user_id=st_user_id, user_secret=st_secret
        )
    except ProviderError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc

    auth = next((a for a in auths if str(a.get("id")) == body.authorization_id), None)
    if auth is None or auth.get("disabled"):
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "Brokerage connection is not ready. Check your brokerage and try again.",
        )

    # Avoid duplicate connections for same authorization in this household.
    existing = await service.list_connections(db, body.household_id)
    for conn in existing:
        if conn.provider != "snaptrade":
            continue
        from app.core.security import decrypt_secret

        try:
            plain = decrypt_secret(conn.login_id_encrypted)
            auth_id, _, _ = snaptrade_mod.parse_login_id(plain)
        except Exception:  # noqa: BLE001
            continue
        if auth_id == body.authorization_id:
            try:
                conn = await service.sync_connection(db, conn, provider)
            except ProviderError as exc:
                raise HTTPException(
                    status.HTTP_502_BAD_GATEWAY, f"Brokerage sync failed: {exc}"
                ) from exc
            return conn

    institution = None
    brokerage = auth.get("brokerage") if isinstance(auth, dict) else None
    if isinstance(brokerage, dict):
        institution = brokerage.get("name") or brokerage.get("slug")
    login_id = snaptrade_mod.encode_login_id(
        body.authorization_id, st_user_id, st_secret
    )
    connection = await service.create_connection(
        db,
        body.household_id,
        login_id,
        provider="snaptrade",
        institution_name=institution,
    )
    try:
        connection = await service.sync_connection(db, connection, provider)
    except ProviderError as exc:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY, f"Brokerage sync failed: {exc}"
        ) from exc
    await record_security_event(
        db,
        event_type="snaptrade_connection_created",
        user_id=user.id,
        request=request,
        meta={
            "connection_id": str(connection.id),
            "authorization_id": body.authorization_id,
        },
        commit=True,
    )
    return connection


@router.get("/accounts/{account_id}/holdings", response_model=HoldingListResponse)
async def list_account_holdings(
    account_id: uuid.UUID, user: CurrentUser, db: DbDep
):
    account = await service.get_account_for_user(db, account_id, user.id)
    if account is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Account not found")
    rows = await service.list_holdings_for_account(db, account.id)
    return HoldingListResponse(
        items=[HoldingResponse.model_validate(r) for r in rows]
    )


@router.get("/holdings", response_model=HoldingListResponse)
async def list_household_holdings(
    user: CurrentUser,
    db: DbDep,
    household_id: Annotated[uuid.UUID, Query()],
):
    await _require_membership(db, user, household_id)
    rows = await service.list_holdings_for_household(db, household_id)
    return HoldingListResponse(
        items=[HoldingResponse.model_validate(r) for r in rows]
    )


async def _statement_upload(user: User, db: AsyncSession, request: Request, *, confirmation=False):
    await _require_mfa_enabled(user, db, request)
    if not get_settings().statements_enabled:
        raise HTTPException(403, "Personal statement uploads are paused. Use the sample statement.")
    upload = await read_upload(request, confirmation=confirmation)
    opts = upload.options
    await _require_membership(db, user, opts.household_id)
    if opts.purpose != "assistant" or confirmation:
        await _require_owner(db, user, opts.household_id)
    return upload


@router.post("/import/sample/preview", response_model=statements.Preview)
async def preview_sample(body: SampleRequest, user: CurrentUser, db: DbDep, request: Request, response: Response):
    await _require_mfa_enabled(user, db, request)
    await _require_membership(db, user, body.household_id)
    if body.purpose == "import":
        await _require_owner(db, user, body.household_id)
    response.headers["Cache-Control"] = "private, no-store"
    preview, *_ = await statements.review(db, user.id, sample_statement(body))
    return preview


@router.post("/import/sample/confirm", response_model=CsvImportResponse, status_code=201)
async def confirm_sample(body: ConfirmSample, user: CurrentUser, db: DbDep, request: Request):
    await _require_mfa_enabled(user, db, request)
    await _require_owner(db, user, body.household_id)
    return await statements.save(db, user.id, request, sample_statement(body))


@router.post("/import/preview", response_model=statements.Preview)
async def preview_statement(user: CurrentUser, db: DbDep, request: Request, response: Response):
    upload = await _statement_upload(user, db, request)
    response.headers["Cache-Control"] = "private, no-store"
    preview, *_ = await statements.review(db, user.id, upload)
    return preview


@router.post("/import/confirm", response_model=CsvImportResponse, status_code=201)
async def confirm_statement(user: CurrentUser, db: DbDep, request: Request):
    upload = await _statement_upload(user, db, request, confirmation=True)
    return await statements.save(db, user.id, request, upload)


@router.post("/import", response_model=CsvImportResponse, status_code=201, deprecated=True)
async def import_csv_statement(user: CurrentUser, db: DbDep, request: Request):
    """Legacy clients may save a clean, unambiguous CSV in one request."""
    upload = await _statement_upload(user, db, request)
    return await statements.save(db, user.id, request, upload, legacy=True)


@router.post("/flinks/portal", response_model=FlinksPortalResponse)
async def flinks_portal(
    body: FlinksPortalRequest, user: CurrentUser, db: DbDep, request: Request, response: Response
):
    from app.core.security import decrypt_secret

    await _require_mfa_enabled(user, db, request)
    await _require_membership(db, user, body.household_id)
    await _require_owner(db, user, body.household_id)
    login_id = None
    if body.connection_id:
        connection = await service.get_connection_for_user(db, body.connection_id, user.id)
        if not connection or connection.household_id != body.household_id or connection.provider != "flinks":
            raise HTTPException(404, "Flinks connection not found")
        if connection.status == "disconnected":
            raise HTTPException(409, "This bank is disconnected.")
        try:
            login_id = FlinksProvider().decode(decrypt_secret(connection.login_id_encrypted)).login_id
        except ProviderError:
            raise HTTPException(409, "This connection uses a different Flinks instance.") from None
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return FlinksPortalResponse(portal_url=await FlinksProvider().portal(login_id))
    except ProviderError as exc:
        raise HTTPException(503, str(exc)) from None


@router.post("/flinks/{connection_id}/disconnect", response_model=ConnectionResponse)
async def disconnect_flinks(
    connection_id: uuid.UUID, user: CurrentUser, db: DbDep, request: Request,
):
    """Stop Woney sync without deleting anything from a shared Toolbox instance."""
    await _require_mfa_enabled(user, db, request)
    connection = await service.get_connection_for_user(db, connection_id, user.id)
    if connection is None or connection.provider != "flinks":
        raise HTTPException(404, "Flinks connection not found")
    await _require_owner(db, user, connection.household_id)
    if connection.status == "disconnected":
        return connection
    connection = await service.disconnect_bank(db, connection, expected="flinks")
    await record_security_event(
        db, event_type="flinks_disconnected", user_id=user.id, request=request,
        meta={"connection_id": str(connection_id)}, commit=True,
    )
    return connection


@router.post("/", response_model=ConnectionResponse, status_code=status.HTTP_201_CREATED)
async def create_connection(
    body: ConnectionCreateRequest,
    user: CurrentUser,
    db: DbDep,
    provider: ProviderDep,
    request: Request,
):
    await _require_mfa_enabled(user, db, request)
    await _require_membership(db, user, body.household_id)
    await _require_owner(db, user, body.household_id)
    is_demo = body.login_id.startswith("demo-seed:")
    if get_settings().public_beta and not is_demo:
        raise HTTPException(403, "Bank linking is paused.")
    if is_demo and get_settings().public_beta:
        # Repeated taps or concurrent devices must not double the household's history.
        if body.login_id != "demo-seed:scotia:180":
            raise HTTPException(400, "Choose the sample bank.")
        from app.households.models import Household
        await db.scalar(select(Household.id).where(Household.id == body.household_id).with_for_update())
        existing = await db.scalar(select(BankConnection).where(
            BankConnection.household_id == body.household_id, BankConnection.provider == "demo",
        ))
        if existing:
            if existing.status != "active":
                await service.sync_connection(db, existing, provider)
            return existing
    is_flinks_link = not is_demo and isinstance(provider, CompositeBankProvider)
    if is_flinks_link:
        if not get_settings().flinks_connect_url:
            raise HTTPException(503, "Flinks is unavailable. Import a statement instead.")
        try:
            login = FlinksProvider().bind(body.login_id)
        except ValueError:
            raise HTTPException(400, "Finish connecting with Flinks and try again.") from None
        connection = await service.link_flinks(
            db, body.household_id, login, toolbox=get_settings().flinks_mode == "test"
        )
        if connection is None:
            raise HTTPException(409, "flinks_duplicate")
    else:
        connection = await service.create_connection(
            db, body.household_id, body.login_id, provider="demo" if is_demo else "flinks",
            # Hold the household lock until all sample rows have been saved.
            commit=not (is_demo and get_settings().public_beta),
        )
    try:
        connection = await service.sync_connection(db, connection, provider)
    except ProviderError as exc:
        if not is_flinks_link:
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"Bank sync failed: {exc}") from exc
        # Connect has already completed. Offer Sync or Reconnect on the saved
        # connection instead of starting another round of bank authentication.
        await db.refresh(connection)
    if not is_demo:
        await record_security_event(
            db,
            event_type="flinks_connection_created",
            user_id=user.id,
            request=request,
            meta={"connection_id": str(connection.id), "provider": "flinks"},
            commit=True,
        )
    else:
        await record_security_event(
            db,
            event_type="demo_connection_created",
            user_id=user.id,
            request=request,
            meta={"connection_id": str(connection.id)},
            commit=True,
        )
    return connection


@router.post("/sync-mine", response_model=SyncMineResponse)
async def sync_mine(user: CurrentUser, db: DbDep, provider: ProviderDep, request: Request):
    """Sync all non-CSV bank connections for the current user's households."""
    await _require_mfa_enabled(user, db, request)
    result = await service.sync_user_connections(db, user.id, provider)
    await record_security_event(
        db,
        event_type="sync_mine",
        user_id=user.id,
        request=request,
        meta={
            "synced": result["synced"],
            "failed": result["failed"],
            "skipped": result["skipped"],
        },
        commit=True,
    )
    return result


@router.post("/{connection_id}/sync", response_model=ConnectionResponse)
async def resync_connection(
    connection_id: uuid.UUID,
    user: CurrentUser,
    db: DbDep,
    provider: ProviderDep,
    request: Request,
):
    await _require_mfa_enabled(user, db, request)
    connection = await service.get_connection_for_user(db, connection_id, user.id)
    if connection is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Connection not found")
    await _require_owner(db, user, connection.household_id)
    if connection.status == "disconnected":
        raise HTTPException(409, "plaid_incompatible" if connection.provider == "plaid"
                            else "This bank is disconnected.")
    if get_settings().public_beta and connection.provider != "demo":
        raise HTTPException(403, "Bank synchronization is paused in the private beta.")
    if connection.provider == "csv":
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "CSV imports cannot be re-synced — upload a new statement instead",
        )
    try:
        return await service.sync_connection(db, connection, provider)
    except ProviderError as exc:
        await record_security_event(
            db,
            event_type="sync_failed",
            user_id=user.id,
            request=request,
            meta={"connection_id": str(connection_id)},
            commit=True,
        )
        if exc.code in {"ITEM_LOGIN_REQUIRED", "FLINKS_LOGIN_REQUIRED"}:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                detail={
                    "code": exc.code,
                    "message": (
                        "Your bank needs you to sign in again before sync can continue. "
                        "Reconnect restores the existing link — it won’t create a duplicate."
                    ),
                    "connection_id": str(connection.id),
                    "household_id": str(connection.household_id),
                    "institution_name": connection.institution_name,
                },
            ) from exc
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"Bank sync failed: {exc}") from exc


@router.patch("/accounts/{account_id}", response_model=AccountResponse)
async def patch_account(
    account_id: uuid.UUID, body: AccountUpdateRequest, user: CurrentUser, db: DbDep
):
    account = await service.get_account_for_user(db, account_id, user.id)
    if account is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Account not found")
    bank = await db.get(BankConnection, account.connection_id)
    if bank is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Account not found")
    await _require_owner(db, user, bank.household_id)
    account = await service.update_account(
        db,
        account,
        nickname=body.nickname,
        notes=body.notes,
        hidden=body.hidden,
    )
    return AccountResponse(
        **service.account_to_response(account, bank)
    )


@router.get("/", response_model=list[ConnectionResponse])
async def list_connections(household_id: uuid.UUID, user: CurrentUser, db: DbDep):
    await _require_membership(db, user, household_id)
    return await service.list_connections(db, household_id)


@router.get("/accounts", response_model=list[AccountResponse])
async def list_accounts(
    household_id: uuid.UUID,
    user: CurrentUser,
    db: DbDep,
    include_hidden: bool = False,
):
    await _require_membership(db, user, household_id)
    accounts = await service.list_accounts(db, household_id)
    connections = {c.id: c for c in await service.list_connections(db, household_id)}
    out: list[AccountResponse] = []
    for a in accounts:
        if a.hidden and not include_hidden:
            continue
        conn = connections[a.connection_id]
        out.append(
            AccountResponse(
                **service.account_to_response(a, conn)
            )
        )
    return out


@router.get("/accounts/{account_id}", response_model=AccountDetailResponse)
async def get_account(account_id: uuid.UUID, user: CurrentUser, db: DbDep):
    account = await service.get_account_for_user(db, account_id, user.id)
    if account is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Account not found")
    bank = await db.get(BankConnection, account.connection_id)
    if bank is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Account not found")
    items, _ = await service.list_transactions(
        db, bank.household_id, 30, 0, account_id=account_id
    )
    enrichments, merchants, categories = await enrichment_maps(db, [t.id for t in items])
    base = service.account_to_response(account, bank)
    return AccountDetailResponse(
        **base,
        recent_transactions=_tx_responses(items, enrichments, merchants, categories),
    )


@router.get("/transactions", response_model=TransactionListResponse)
async def list_transactions(
    household_id: uuid.UUID,
    user: CurrentUser,
    db: DbDep,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
    needs_review: bool | None = None,
    account_id: uuid.UUID | None = None,
    category_id: uuid.UUID | None = None,
    q: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    min_amount: Decimal | None = None,
    max_amount: Decimal | None = None,
):
    await _require_membership(db, user, household_id)
    items, total = await service.list_transactions(
        db,
        household_id,
        limit,
        offset,
        needs_review,
        account_id=account_id,
        category_id=category_id,
        q=q,
        date_from=date_from,
        date_to=date_to,
        min_amount=min_amount,
        max_amount=max_amount,
    )
    enrichments, merchants, categories = await enrichment_maps(db, [t.id for t in items])
    return TransactionListResponse(
        items=_tx_responses(items, enrichments, merchants, categories), total=total
    )
