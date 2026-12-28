"""Private beta chat through the authenticated routes and a fake model transport."""

import json
from datetime import date, timedelta

import httpx
import pytest
from pydantic import ValidationError
from sqlalchemy import select, update

from app.assistant import generated
from app.core.ai_budget import ChatAllowance, LIMIT_MILLIDOLLARS, RESERVE_MILLIDOLLARS
from app.core.config import get_settings
from app.core.database import get_db
from app.main import app
from tests.test_assistant_integrations import _chat


SETTINGS = "/v1/assistant/settings"
OPT_IN = {"enabled": True, "provider": "openai", "generated_chat": True}


async def _setup(client, payload, monkeypatch, responses):
    headers, household, route = await _chat(client, payload)
    cfg = get_settings()
    monkeypatch.setattr(cfg, "openai_api_key", "fixture")
    monkeypatch.setattr(cfg, "llm_provider", "openai")
    # A previous opt-in described a different use of data.
    old = await client.patch(SETTINGS, headers=headers, json={"enabled": True, "provider": "openai"})
    assert old.status_code == 200
    monkeypatch.setattr(cfg, "beta_mode", True)
    captured = []

    def transport(request):
        assert str(request.url) == "https://api.openai.com/v1/chat/completions"
        assert len(request.content) <= 4096 and request.content.isascii()
        body = json.loads(request.content)
        captured.append(body)
        reply = responses.pop(0)
        if isinstance(reply, int):
            return httpx.Response(reply, json={"error": {"message": "PRIVATE"}})
        if isinstance(reply, Exception):
            raise reply
        message = {"content": json.dumps({"answer": reply})} if isinstance(reply, str) else reply
        return httpx.Response(200, json={
            "model": "gpt-6-luna", "choices": [{"message": message, "finish_reason": "stop"}],
        })

    real = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kw: real(**kw, transport=httpx.MockTransport(transport)),
    )
    return headers, household, route, captured


async def _reserved():
    async for db in app.dependency_overrides[get_db]():
        value = await db.scalar(select(ChatAllowance.reserved_millis))
    return value


async def test_beta_requires_fresh_consent_and_keeps_amounts_and_questions_local(client, register_payload, monkeypatch):
    responses = [
        "Your [SUBJECT] purchases came to [SPENT] over [PERIOD]. Review recurring orders.",
        "For [PERIOD], [SUBJECT] spending averaged [DAILY] a day, totaling [SPENT].",
    ]
    headers, household, endpoint, captured = await _setup(client, register_payload, monkeypatch, responses)
    settings = (await client.get(SETTINGS, headers=headers)).json()
    assert settings == {"enabled": False, "available": True, "provider": "openai", "generated_chat": True}
    question = {"message": "How much did I spend at Tim Hortons for Ada, ada@example.com in the last 30 days?"}
    denied = await client.post(endpoint, headers=headers, json=question)
    assert denied.status_code == 409 and denied.json()["detail"]["code"] == "AI_CONSENT_REQUIRED"
    stale = await client.patch(SETTINGS, headers=headers, json={"enabled": True, "provider": "openai"})
    assert stale.status_code == 409 and not captured and await _reserved() == 0
    enabled = await client.patch(SETTINGS, headers=headers, json=OPT_IN)
    assert enabled.json() == {**settings, "enabled": True}
    reply = await client.post(endpoint, headers=headers, json=question)
    assert reply.status_code == 200, reply.text
    assert reply.json()["tool_name"] == "ai_answer"
    assert "Tim Hortons purchases came to $12.00 CAD" in reply.json()["content"]
    assert "Review recurring orders." in reply.json()["content"]
    next_turn = await client.post(endpoint, headers=headers, json={"message": "What about the daily average?"})
    assert "Tim Hortons spending averaged $0.40 CAD a day" in next_turn.json()["content"]
    assert len(captured) == 2 and await _reserved() == 2 * RESERVE_MILLIDOLLARS
    for body in captured:
        assert body["model"] == "gpt-6-luna" and body["store"] is False
        assert body["reasoning_effort"] == "none" and body["service_tier"] == "default"
        assert body["max_completion_tokens"] == 384 and "tools" not in body
        assert body["response_format"]["json_schema"]["strict"]
        system, signals = body["messages"]
        assert system["role"] == "system" and signals["role"] == "user"
        packet = generated.Brief.model_validate_json(signals["content"])
        assert packet.topic == "spending" and "selected_merchant" in packet.observations
        for value in ("Tim Hortons", household, "ada@example.com", "12.00", "30 days", "How much", "0.40", date.today().isoformat()):
            assert value.lower() not in json.dumps(body).lower()
    disabled = await client.patch(SETTINGS, headers=headers, json={"enabled": False})
    assert not disabled.json()["enabled"]
    assert (await client.post(endpoint, headers=headers, json=question)).status_code == 409
    stored = (await client.get(endpoint, headers=headers)).json()
    assert len(stored) == 4 and "ada@example.com" not in stored[0]["content"]


async def test_comparison_scenario_and_ledger_math(client, register_payload, monkeypatch):
    responses = [
        "You spent [SPENT] in [PERIOD] and [EARLIER_SPENT] in [EARLIER_PERIOD], a difference of [DIFFERENCE].",
        "In [PERIOD], reducing [SUBJECT] spending of [SPENT] by [REDUCTION] frees [FREED], leaving [REVISED_SPEND].",
        "For [PERIOD], [SUBJECT] took [SPENT] while [OTHER_SUBJECT] took [OTHER_SPENT], a gap of [DIFFERENCE].",
        "For [PERIOD], [INCOME] in and [SPENT] out left [NET] net.",
    ]
    headers, _, endpoint, captured = await _setup(client, register_payload, monkeypatch, responses)
    await client.patch(SETTINGS, headers=headers, json=OPT_IN)
    async def ask(question):
        response = await client.post(endpoint, headers=headers, json={"message": question})
        assert response.status_code == 200, response.text
        return response.json()["content"]

    comparison = await ask("Compare last month to this month")
    previous_end = date.today().replace(day=1) - timedelta(days=1)
    assert "spent $12.00 CAD" in comparison and "and $0.00 CAD" in comparison
    assert previous_end.isoformat() in comparison
    scenario = await ask("How much could I save if I cut dining by 25%?")
    assert "25% frees $3.00 CAD" in scenario and "leaving $9.00 CAD" in scenario
    pair = await ask("Compare Tim Hortons and dining")
    assert "Tim Hortons took $12.00 CAD" in pair and "other dining took $0.00 CAD" in pair
    cash = await ask("What is my cash flow this month?")
    assert "$3,000.00 CAD in" in cash and "$2,988.00 CAD net" in cash
    assert "25%" not in json.dumps(captured) and "Tim Hortons" not in json.dumps(captured)


async def test_private_beta_no_canned_fallback_or_retries(client, register_payload, monkeypatch):
    responses = [
        "The total was $10,000 for [PERIOD], actually [SPENT].",
        {"refusal": "Private refusal"}, {"content": "not JSON"},
        "You spent [SPENT] on [UNKNOWN] for [PERIOD].", "A made up greeting.",
        429, 503, httpx.ReadTimeout("private"),
    ]
    headers, _, endpoint, captured = await _setup(client, register_payload, monkeypatch, responses)
    await client.patch(SETTINGS, headers=headers, json=OPT_IN)
    for query, code in [("Tell me a joke", "AI_NEEDS_DETAIL"), ("Gym groceries in USD", "AI_NO_DATA")]:
        result = await client.post(endpoint, headers=headers, json={"message": query})
        assert result.status_code == 422 and result.json()["detail"]["code"] == code
    assert not captured and await _reserved() == 0
    for status in (503, 503, 503, 503, 503, 429, 503, 503, 429):
        result = await client.post(endpoint, headers=headers, json={"message": "Spending this month"})
        assert result.status_code == status
        assert result.json() == {"detail": {"code": "AI_LIMIT_REACHED" if status == 429 else "AI_UNAVAILABLE"}}
    assert len(captured) == 8 and await _reserved() == 8 * RESERVE_MILLIDOLLARS
    assert (await client.get(endpoint, headers=headers)).json() == []


async def test_beta_cap_and_non_chat_actions_do_not_trigger_any_model(client, register_payload, monkeypatch):
    headers, _, endpoint, captured = await _setup(client, register_payload, monkeypatch, [])
    await client.patch(SETTINGS, headers=headers, json=OPT_IN)
    async for db in app.dependency_overrides[get_db]():
        await db.execute(update(ChatAllowance).values(reserved_millis=LIMIT_MILLIDOLLARS))
        await db.commit()
    result = await client.post(endpoint, headers=headers, json={"message": "This month’s cash flow"})
    assert result.status_code == 429 and result.json()["detail"]["code"] == "AI_BUDGET_EXHAUSTED"
    view = await client.post("/v1/assistant/view", headers=headers, json={"intent": ["income"]})
    assert view.status_code == 200 and view.json()["chart"] is None
    assert not captured
    monkeypatch.setattr(get_settings(), "llm_enabled", False)
    result = await client.post(endpoint, headers=headers, json={"message": "Budget update"})
    assert result.status_code == 503 and result.json()["detail"]["code"] == "AI_UNAVAILABLE"


def test_invalid_brief_cannot_smuggle_private_labels():
    with pytest.raises(ValidationError):
        generated.Brief(topic="spending", aim="summarize", observations=("private merchant",),
                        required=("SPENT",), optional=())
    with pytest.raises(ValidationError):
        generated.Brief(topic="spending", aim="summarize", observations=(),
                        required=("SPENT",), optional=(), question="raw question")


async def test_education_weekend_split_and_percentage_facts_stay_local(client, register_payload, monkeypatch):
    responses = [
        "Start a separate emergency fund for unplanned expenses. Consider an automatic transfer after payday.",
        "Over [PERIOD], your [SUBJECT] spending was [SPENT] and [OTHER_SUBJECT] was [OTHER_SPENT], a [DIFFERENCE] gap.",
        "You spent [SPENT] of [INCOME] over [PERIOD], or [SPENDING_RATE], leaving net cash flow of [NET].",
    ]
    headers, _, endpoint, captured = await _setup(client, register_payload, monkeypatch, responses)

    async def ask(query):
        answer = await client.post(endpoint, headers=headers, json={"message": query})
        assert answer.status_code == 200, answer.text
        return answer.json()["content"]

    await client.patch(SETTINGS, headers=headers, json=OPT_IN)
    learn = await ask("How can I build an emergency fund?")
    assert "automatic transfer after payday" in learn
    days = await ask("Compare spending on weekends vs weekdays")
    weekend = date.today().replace(day=min(15, date.today().day)).weekday() >= 5
    assert ("weekends spending was $12.00 CAD" if weekend else "weekdays was $12.00 CAD") in days
    percentage = await ask("What percentage of income did I spend?")
    assert "0.4%" in percentage
    assert "0.4%" not in json.dumps(captured)
    mixed = await client.post(endpoint, headers=headers, json={"message": "Compare CAD vs USD spending"})
    assert mixed.status_code == 422
    assert len(captured) == 3


async def test_budget_goal_and_balance_answers_resolve_locally(client, register_payload, monkeypatch):
    responses = [
        "Your [SUBJECT] plan leaves [REMAINING] after spending [SPENT] against [TARGET].",
        "The goal amounts and remaining gaps are [GOALS].",
        "Your current totals by currency are [BALANCES].",
    ]
    headers, household, endpoint, captured = await _setup(client, register_payload, monkeypatch, responses)
    await client.patch(SETTINGS, headers=headers, json=OPT_IN)
    categories = await client.get("/v1/categories/", headers=headers)
    dining = next(c for c in categories.json() if c["slug"] == "dining")
    plan = await client.post("/v1/budgets/plan", headers=headers, json={
        "household_id": household, "currency": "CAD", "planned_amount": "85.00",
        "allocations": [{"category_id": dining["id"], "label": "Dinner with Sam", "amount": "80.50"}],
    })
    assert plan.status_code == 200
    goal = await client.post("/v1/goals/", headers=headers, json={
        "household_id": household, "name": "River Holiday", "type": "save",
        "target_amount": "730.00", "current_amount": "40.00",
        "target_date": (date.today() + timedelta(days=90)).isoformat(),
    })
    assert goal.status_code == 201
    for query, expected in (
        ("How much is left in my dining budget?", "$68.50 CAD"),
        ("How is my River Holiday goal progressing?", "$690.00 CAD"),
        ("What is my net worth?", "$2,500.00 CAD"),
    ):
        reply = await client.post(endpoint, headers=headers, json={"message": query})
        assert reply.status_code == 200, reply.text
        assert expected in reply.json()["content"]
    for value in ("River Holiday", "Dinner with Sam", "68.50", "690.00", "2500", household):
        assert value not in json.dumps(captured)
