import uuid
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant import service
from app.assistant.categories import Suggestion, suggest_category
from app.assistant.models import Conversation, Message
from app.assistant.privacy import redact_user_text
from app.connections.service import get_transaction_for_user, user_in_household
from app.core.config import get_settings
from app.core.database import get_db
from app.core.deps import get_current_user
from app.core.llm import ViewChoice, ViewRequest
from app.users.models import User, utcnow

router = APIRouter(prefix="/v1/assistant", tags=["assistant"])
DbDep = Annotated[AsyncSession, Depends(get_db)]
CurrentUser = Annotated[User, Depends(get_current_user)]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]


Provider = Literal["anthropic", "openai", "presets"]


class SettingsUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool
    provider: Provider | None = None
    generated_chat: StrictBool = False


class AssistantSettings(BaseModel):
    enabled: bool
    available: bool
    provider: Provider | None
    generated_chat: bool | None = None


@router.get("/settings", response_model_exclude_unset=True)
async def settings(user: CurrentUser) -> AssistantSettings:
    config = get_settings()
    provider = config.suggestion_provider
    if config.public_beta:
        available = provider == "openai" and bool(config.openai_api_key)
        return AssistantSettings(
            enabled=bool(available and user.ai_chat_consent and user.ai_enabled and user.ai_provider == provider),
            available=available, provider=provider if available else None, generated_chat=True,
        )
    return AssistantSettings(
        enabled=bool(provider and user.ai_enabled and user.ai_provider == provider),
        available=provider is not None, provider=provider,
    )


@router.patch("/settings", response_model_exclude_unset=True)
async def update_settings(body: SettingsUpdate, user: CurrentUser, db: DbDep) -> AssistantSettings:
    provider = get_settings().suggestion_provider
    if body.enabled and (
        body.generated_chat != get_settings().public_beta
        or (body.generated_chat and (provider != "openai" or not get_settings().openai_api_key))
    ):
        raise HTTPException(409, "Chat settings changed. Reload and review the provider.")
    # Older clients describe Anthropic only. Fail closed on stale or missing disclosures.
    if body.enabled and (not provider or (body.provider or "anthropic") != provider):
        raise HTTPException(409, "Suggestion settings changed. Reload and review the provider.")
    user.ai_provider = provider if body.enabled else None
    user.ai_enabled = body.enabled
    user.ai_chat_consent = body.enabled and body.generated_chat
    await db.commit()
    return await settings(user)


class PresetView(ViewChoice):
    source: Literal["preset"]


@router.post("/view")
async def select_view(body: ViewRequest, user: CurrentUser, db: DbDep) -> PresetView | ViewChoice:
    choice = await service.choose_view(db, user.id, body)
    if get_settings().suggestion_provider == "presets" and (choice.chart or choice.group):
        return PresetView(**choice.model_dump(), source="preset")
    return choice


class SuggestCategoryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    transaction_id: uuid.UUID


@router.post("/suggest-category")
async def category_suggestion(body: SuggestCategoryRequest, user: CurrentUser, db: DbDep) -> Suggestion:
    found = await get_transaction_for_user(db, body.transaction_id, user.id)
    if found is None:
        raise HTTPException(404, "Transaction not found")
    transaction, household_id = found
    return await suggest_category(db, user.id, household_id, transaction)


class ConversationCreateRequest(BaseModel):
    household_id: uuid.UUID
    title: Title | None = None


class RenameRequest(BaseModel):
    title: Title


class ConversationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    household_id: uuid.UUID
    title: str
    created_at: datetime
    updated_at: datetime


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=4000)


class MessageResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    role: str
    content: str
    tool_name: str | None
    created_at: datetime


async def _conversation(conversation_id: uuid.UUID, user: CurrentUser, db: DbDep) -> Conversation:
    convo = await service.get_conversation_for_user(db, conversation_id, user.id)
    if convo is None:
        raise HTTPException(404, "Conversation not found")
    return convo


OwnedConversation = Annotated[Conversation, Depends(_conversation)]


@router.get("/conversations", response_model=list[ConversationResponse])
async def conversations(household_id: uuid.UUID, user: CurrentUser, db: DbDep):
    if not await user_in_household(db, user.id, household_id):
        raise HTTPException(404, "Household not found")
    rows = await db.scalars(
        select(Conversation).where(
            Conversation.user_id == user.id, Conversation.household_id == household_id
        ).order_by(Conversation.updated_at.desc(), Conversation.id.desc())
    )
    return list(rows)


@router.post("/conversations", response_model=ConversationResponse, status_code=201)
async def create_conversation(body: ConversationCreateRequest, user: CurrentUser, db: DbDep):
    if not await user_in_household(db, user.id, body.household_id):
        raise HTTPException(404, "Household not found")
    convo = Conversation(
        user_id=user.id, household_id=body.household_id,
        title=redact_user_text(body.title or "Chat")[:120],
    )
    db.add(convo)
    await db.commit()
    await db.refresh(convo)
    return convo


@router.patch("/conversations/{conversation_id}", response_model=ConversationResponse)
async def rename_conversation(body: RenameRequest, convo: OwnedConversation, db: DbDep):
    convo.title = redact_user_text(body.title)[:120]
    convo.updated_at = utcnow()
    await db.commit()
    await db.refresh(convo)
    return convo


@router.delete("/conversations/{conversation_id}", status_code=204)
async def delete_conversation(convo: OwnedConversation, db: DbDep):
    # Include legacy tool results even in test databases without foreign-key cascades.
    await db.execute(delete(Message).where(Message.conversation_id == convo.id))
    await db.delete(convo)
    await db.commit()


@router.post("/conversations/{conversation_id}/messages", response_model=MessageResponse)
async def send_message(body: ChatRequest, convo: OwnedConversation, db: DbDep):
    if not body.message.strip():
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Enter a question.")
    try:
        return await service.chat(db, convo, body.message.strip())
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The assistant could not reply. Try again.",
        ) from exc


@router.get("/conversations/{conversation_id}/messages", response_model=list[MessageResponse])
async def get_messages(convo: OwnedConversation, db: DbDep):
    return await service.list_messages(db, convo.id)
