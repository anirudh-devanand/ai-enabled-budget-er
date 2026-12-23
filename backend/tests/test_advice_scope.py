"""Chat suggestions must describe only the local answer the user actually sees."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.assistant import service
from app.assistant.offline import OfflineReply
from app.core.config import get_settings
from app.core.llm import AdviceChoice, AdviceSignal
from tests.test_assistant_integrations import _chat


async def test_merchant_scope_and_persisted_tip_source(client, register_payload, monkeypatch):
    monkeypatch.setattr(get_settings(), "llm_api_key", "fixture-only")
    headers, _, endpoint = await _chat(client, register_payload)
    rows = [
        {"name": "Uber Eats", "currency": "CAD", "amount": "10"},
        {"name": "Uber", "currency": "CAD", "amount": "20"},
        {"name": "Amazon", "currency": "CAD", "amount": "30"},
        {"name": "Amazon", "currency": "USD", "amount": "900"},
    ]
    monkeypatch.setattr(service, "run_tool", AsyncMock(return_value=json.dumps(rows)))
    advice = AsyncMock(return_value=AdviceChoice(action="largest"))
    monkeypatch.setattr(service, "get_llm_client", lambda: SimpleNamespace(advice=advice))

    async def ask(question):
        response = await client.post(endpoint, headers=headers, json={"message": question})
        assert response.status_code == 200
        return response.json()

    question = "How much did I spend at Uber Eats?"
    local = await ask(question)
    assert local["tool_name"] is None
    advice.assert_not_awaited()
    enabled = await client.patch("/v1/assistant/settings", headers=headers, json={"enabled": True})
    assert enabled.status_code == 200

    for prompt in (
        "How much did I spend at Missing Books?", "How much did I spend on Missing Books?",
        "Spending at Starbucks?", "Dining?",
    ):
        empty = await ask(prompt)
        assert empty["content"].startswith("No ") and empty["tool_name"] is None
    advice.assert_not_awaited()

    selected = await ask(question)
    assert selected["content"] == local["content"]
    assert "$10.00 CAD" in selected["content"] and selected["tool_name"] is None
    advice.assert_awaited_once_with(AdviceSignal(topic="spending", concentration="majority"))
    advice.return_value = AdviceChoice(action="compare")
    compared = await ask(question)
    assert compared["content"].startswith(local["content"] + "\n\nCompare")
    assert compared["tool_name"] == "ai_suggestion"

    advice.return_value = AdviceChoice(action="largest")
    all_merchants = await ask("Show my merchants this month")
    assert "$60.00 CAD" in all_merchants["content"]
    assert "largest merchant was Amazon at 50.0%" in all_merchants["content"]
    assert all_merchants["tool_name"] == "ai_suggestion"
    advice.assert_awaited_with(AdviceSignal(topic="spending", concentration="distributed"))

    advice.side_effect = TimeoutError
    failed = await ask(question)
    assert failed["tool_name"] is None and failed["content"] == local["content"]
    history = (await client.get(endpoint, headers=headers)).json()
    tagged = [row["id"] for row in history if row["tool_name"]]
    assert tagged == [compared["id"], all_merchants["id"]]


async def test_multiple_matching_categories_share_only_their_total(client, register_payload, monkeypatch):
    monkeypatch.setattr(get_settings(), "llm_api_key", "fixture-only")
    headers, _, endpoint = await _chat(client, register_payload)
    await client.patch("/v1/assistant/settings", headers=headers, json={"enabled": True})
    rows = [
        {"name": "Dining", "currency": "CAD", "amount": "12"},
        {"name": "Coffee", "currency": "CAD", "amount": "8"},
        {"name": "Housing", "currency": "CAD", "amount": "2000"},
    ]
    monkeypatch.setattr(service, "run_tool", AsyncMock(return_value=json.dumps(rows)))
    advice = AsyncMock(return_value=AdviceChoice(action="largest"))
    monkeypatch.setattr(service, "get_llm_client", lambda: SimpleNamespace(advice=advice))
    result = await client.post(endpoint, headers=headers, json={"message": "How much on dining?"})
    answer = result.json()
    assert "$20.00 CAD" in answer["content"] and "Housing" not in answer["content"]
    assert "Dining at 60.0% of matching spending" in answer["content"]
    assert answer["tool_name"] == "ai_suggestion"


@pytest.mark.parametrize(("pattern", "action", "expected"), [
    (AdviceSignal(topic="cashflow", cash_flow="surplus"), "reserve", "surplus"),
    (AdviceSignal(topic="cashflow", cash_flow="deficit"), "reserve", None),
    (AdviceSignal(topic="cashflow", cash_flow="even"), "largest", None),
    (AdviceSignal(topic="balances", balances="partial"), "refresh", "sync"),
    (AdviceSignal(topic="balances", balances="complete"), "refresh", None),
    (AdviceSignal(topic="budget", target="over"), "review", "category"),
    (AdviceSignal(topic="budget", target="within"), "goal", None),
    (AdviceSignal(topic="goals", target="reached"), "goal", "reached"),
    (AdviceSignal(topic="goals", target="incomplete"), "goal", "remaining"),
    (AdviceSignal(topic="goals", target="incomplete"), "compare", None),
])
def test_actions_fit_the_answer(pattern, action, expected):
    reply = OfflineReply("", {}, False)
    tip = service._next_step(action, pattern, reply, by_merchant=False)
    if expected:
        assert expected in tip
    else:
        assert not tip
