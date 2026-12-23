"""Exercise the same authenticated household routes in stored and cloud modes."""

import json
from typing import get_args

import httpx
import pytest

from app.assistant.presets import SavedSuggestions
from app.core.config import Settings, get_settings
from app.core.llm import CategorySignal, ViewRequest
from tests.test_assistant_integrations import _chat
from tests.test_enrichment_flow import _transactions

SETTINGS = "/v1/assistant/settings"
VIEW = "/v1/assistant/view"
CATEGORY = "/v1/assistant/suggest-category"
EMPTY = {"chart": None, "group": None}


async def test_saved_recommendations_never_use_network_or_mutate_purchases(client, register_payload, monkeypatch):
    headers, hid, endpoint = await _chat(client, register_payload)
    before = await _transactions(client, headers, hid)
    txn = next(r for r in before["items"] if float(r["amount"]) < 0)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: pytest.fail("No outbound calls"))
    prefs = (await client.get(SETTINGS, headers=headers)).json()
    assert prefs == {"enabled": False, "provider": "presets", "available": True}
    assert (await client.patch(SETTINGS, headers=headers, json={"enabled": True})).status_code == 409
    opt_in = {"enabled": True, "provider": "presets"}
    assert (await client.patch(SETTINGS, headers=headers, json=opt_in)).json()["enabled"]
    for tags, chart, group in [
        (["share", "merchant"], "pie", "merchant"),
        (["category", "comparison"], "bar", "category"),
        (["trend"], "line", "month"),
        (["cashflow"], "sankey", "category"),
        (["detail"], "list", "merchant"),
    ]:
        chosen = await client.post(VIEW, headers=headers, json={"intent": tags})
        assert chosen.json() == {"chart": chart, "group": group, "source": "preset"}

    suggestion = await client.post(CATEGORY, headers=headers, json={"transaction_id": txn["id"]})
    assert suggestion.json() == {"category_id": txn["category_id"], "source": "preset"}
    assert await _transactions(client, headers, hid) == before
    for question in ["Cash flow this month", "Spending this month", "Net worth"]:
        reply = (await client.post(endpoint, headers=headers, json={"message": question})).json()
        assert reply["tool_name"] == "preset_suggestion"
    await client.patch(SETTINGS, headers=headers, json={"enabled": False})
    assert (await client.post(VIEW, headers=headers, json={"intent": ["share"]})).json() == EMPTY
    answer = (await client.post(endpoint, headers=headers, json={"message": "Cash flow this month"})).json()
    assert "$2,988.00 CAD" in answer["content"] and not answer["tool_name"]


async def test_openai_closed_payloads_consent_switch_and_history(client, register_payload, monkeypatch):
    headers, hid, endpoint = await _chat(client, register_payload)
    before = await _transactions(client, headers, hid)
    txn = next(r for r in before["items"] if float(r["amount"]) < 0)
    settings = get_settings()
    await client.patch(SETTINGS, headers=headers, json={"enabled": True, "provider": "presets"})
    monkeypatch.setattr(settings, "llm_provider", "openai")
    monkeypatch.setattr(settings, "llm_api_key", "unrelated-fixture")
    assert settings.suggestion_provider is None
    monkeypatch.setattr(settings, "openai_api_key", "openai-fixture")
    sent = []

    def respond(request):
        assert request.url == "https://api.openai.com/v1/chat/completions"
        assert request.headers["authorization"] == "Bearer openai-fixture"
        packet = json.loads(request.content)
        assert packet["model"] == "gpt-4.1-mini" and packet["store"] is False
        assert packet["max_completion_tokens"] == 64
        assert "tools" not in packet and "user" not in packet and "metadata" not in packet
        fmt = packet["response_format"]["json_schema"]
        assert fmt["strict"] is True and fmt["schema"]["additionalProperties"] is False
        assert set(fmt["schema"]["required"]) == set(fmt["schema"]["properties"])
        system, signal = packet["messages"]
        assert system["role"] == "system" and signal["role"] == "user"
        sent.append(json.loads(signal["content"]))
        for marker in (hid, txn["id"], "Tim Hortons", "Maple", "example.com", "CAD", "12.00"):
            assert marker not in request.content.decode()
        result = {
            "ViewChoice": {"chart": "pie", "group": "category"},
            "AdviceChoice": {"action": "reserve"},
            "CategoryChoice": {"category": "dining"},
        }[fmt["name"]]
        message = {"role": "assistant", "content": json.dumps(result)}
        return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": message}]})

    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: original(**kw, transport=httpx.MockTransport(respond)))
    assert (await client.get(SETTINGS, headers=headers)).json() == {
        "enabled": False, "available": True, "provider": "openai",
    }
    for stale in ({"enabled": True}, {"enabled": True, "provider": "presets"}):
        assert (await client.patch(SETTINGS, headers=headers, json=stale)).status_code == 409
    payload = {"intent": ["share", "category", "share"]}
    assert (await client.post(VIEW, headers=headers, json=payload)).json() == EMPTY
    assert not sent
    await client.patch(SETTINGS, headers=headers, json={"enabled": True, "provider": "openai"})
    assert (await client.post(VIEW, headers=headers, json=payload)).json() == {"chart": "pie", "group": "category"}
    reply = await client.post(endpoint, headers=headers, json={"message": "Cash flow in CAD this month for Maple, test@example.com"})
    assert reply.json()["tool_name"] == "ai_suggestion" and "$2,988.00 CAD" in reply.json()["content"]
    assert (await client.get(endpoint, headers=headers)).json()[-1] == reply.json()
    suggestion = await client.post(CATEGORY, headers=headers, json={"transaction_id": txn["id"]})
    assert suggestion.json() == {"source": "model", "category_id": txn["category_id"]}
    assert await _transactions(client, headers, hid) == before
    assert sent == [
        {"intent": ["category", "share"]}, {"topic": "cashflow", "cash_flow": "surplus"},
        {"kind": "restaurant", "recurring": False},
    ]
    monkeypatch.setattr(settings, "llm_provider", "anthropic")
    assert not (await client.get(SETTINGS, headers=headers)).json()["enabled"]
    assert (await client.post(VIEW, headers=headers, json=payload)).json() == EMPTY
    assert len(sent) == 3


@pytest.mark.parametrize("failure", ["refusal", "length", "extra", "malformed", "timeout", "rate", "multiple"])
async def test_openai_falls_back_without_false_attribution(client, register_payload, monkeypatch, failure):
    headers, _, endpoint = await _chat(client, register_payload)
    monkeypatch.setattr(get_settings(), "llm_provider", "openai")
    monkeypatch.setattr(get_settings(), "openai_api_key", "fixture-only")
    await client.patch(SETTINGS, headers=headers, json={"enabled": True, "provider": "openai"})
    calls = []

    def respond(request):
        calls.append(1)
        if failure == "timeout":
            raise httpx.ReadTimeout("fixture")
        if failure == "rate":
            return httpx.Response(429)
        content = '{"action":"reserve"}'
        if failure == "extra":
            content = '{"action":"reserve","other":"invented"}'
        if failure == "malformed":
            content = "not JSON"
        msg = {"content": content, "refusal": "No" if failure == "refusal" else None}
        choice = {"message": msg, "finish_reason": "length" if failure == "length" else "stop"}
        return httpx.Response(200, json={"choices": [choice] * (2 if failure == "multiple" else 1)})

    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: original(**kw, transport=httpx.MockTransport(respond)))
    reply = (await client.post(endpoint, headers=headers, json={"message": "Cash flow this month"})).json()
    assert "$2,988.00 CAD" in reply["content"] and reply["tool_name"] is None
    assert "invented" not in reply["content"] and "upcoming bills" not in reply["content"]
    assert len(calls) == 1


async def test_saved_category_and_intent_coverage():
    presets = SavedSuggestions()
    for kind in get_args(CategorySignal.model_fields["kind"].annotation):
        for recurring in [False, True]:
            choice = await presets.category(CategorySignal(kind=kind, recurring=recurring))
            if kind == "unknown":
                assert choice.category is None
    assert await presets.view(ViewRequest(intent=[])) is None
    assert not Settings(_env_file=None, llm_enabled=False, llm_provider="presets").suggestion_provider
    assert not Settings(_env_file=None, llm_provider="unrecognized", llm_api_key="fixture").suggestion_provider
