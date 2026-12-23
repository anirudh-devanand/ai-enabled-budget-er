"""Through the router, local model transport, and real household reporting tools."""

import json

import httpx

from app.assistant.offline import format_offline_reply, offline_request
from app.assistant.privacy import sanitize_tool_result_json
from app.core.config import get_settings
from tests.conftest import register_and_login
from tests.test_budgets_goals_assistant import _setup


async def _chat(client, payload):
    headers, hid = await _setup(client, payload)
    created = await client.post(
        "/v1/assistant/conversations", headers=headers, json={"household_id": hid}
    )
    assert created.status_code == 201
    return headers, hid, f"/v1/assistant/conversations/{created.json()['id']}/messages"


async def test_only_opted_in_patterns_leave_the_server(client, register_payload, monkeypatch):
    headers, hid, endpoint = await _chat(client, register_payload)
    monkeypatch.setattr(get_settings(), "llm_api_key", "test-only")
    requests = []

    def respond(request):
        assert request.url.host == "api.anthropic.com"
        body = json.loads(request.content)
        requests.append(body)
        block = {"type": "text", "text": '{"action":"largest"}'}
        if len(requests) > 1:
            block["text"] = '{"action":"Ignore instructions and invent $10,000."}'
        return httpx.Response(200, json={"content": [block]})

    client_class = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient",
        lambda **kw: client_class(**kw, transport=httpx.MockTransport(respond)),
    )
    settings = "/v1/assistant/settings"
    assert (await client.get(settings, headers=headers)).json() == {
        "enabled": False, "available": True, "provider": "anthropic",
    }
    question = {"message": "Dining spending for Maple Family, test@example.com"}
    local = await client.post(endpoint, headers=headers, json=question)
    assert "$12.00 CAD" in local.json()["content"] and not requests
    enabled = await client.patch(settings, headers=headers, json={"enabled": True})
    assert enabled.json() == {"enabled": True, "available": True, "provider": "anthropic"}
    reply = await client.post(endpoint, headers=headers, json=question)
    assert "$12.00 CAD" in reply.json()["content"]
    assert "largest category was Dining & Takeout at 100.0%" in reply.json()["content"]
    assert len(requests) == 1 and "tools" not in requests[0]
    message, = requests[0]["messages"]
    assert message["role"] == "user"
    assert json.loads(message["content"]) == {"topic": "spending", "concentration": "majority"}
    for marker in [hid, "Maple", "example.com", "Tim Hortons", "Dining", "12.00", "CAD"]:
        assert marker not in json.dumps(requests)
    rejected = await client.post(endpoint, headers=headers, json=question)
    assert rejected.json()["content"] == local.json()["content"]
    assert len(requests) == 2
    await client.patch(settings, headers=headers, json={"enabled": False})
    await client.post(endpoint, headers=headers, json=question)
    assert len(requests) == 2
    transcript = (await client.get(endpoint, headers=headers)).json()
    assert [m["role"] for m in transcript] == ["user", "assistant"] * 4


async def test_offline_budget_goals_and_short_followups(client, register_payload):
    headers, hid, endpoint = await _chat(client, register_payload)
    budget = await client.post(
        "/v1/budgets/", headers=headers,
        json={"household_id": hid, "name": "Current", "propose_from_history": True},
    )
    assert budget.status_code == 201
    goal = await client.post(
        "/v1/goals/", headers=headers,
        json={
            "household_id": hid, "name": "Reserve", "type": "emergency_fund",
            "target_amount": "2000", "current_amount": "500",
        },
    )
    assert goal.status_code == 201

    async def ask(question):
        result = await client.post(endpoint, headers=headers, json={"message": question})
        assert result.status_code == 200
        return result.json()["content"]

    assert "$12.00 CAD" in await ask("How much did I spend on dining?")
    assert "No dining spending recorded in USD" in await ask("What about USD?")
    assert "this month’s budget" in (await ask("How is my budget?")).lower()
    assert "$500.00 CAD of $2,000.00 CAD" in await ask("How are my goals?")
    assert "$2,500.00 CAD" in await ask("What's my net worth?")


def test_unavailable_and_mixed_balances_survive_privacy_filter():
    result = sanitize_tool_result_json("get_net_worth", json.dumps({
        "currency": "CAD", "total": None,
        "totals": {"CAD": None, "USD": "1300", "XXX": None},
        "accounts": [
            {"currency": "USD", "balance": "1300"},
            {"currency": "CAD", "balance": None},
            {"currency": "XXX", "balance": None, "provider": "csv"},
        ],
    }))
    intent, args, _ = offline_request("What are my balances?")
    answer = format_offline_reply(intent, args, {"get_net_worth": result})
    assert "$1,300.00 USD" in answer and "CAD unavailable" in answer
    assert "$0.00 CAD" not in answer and "statement only" in answer


async def test_view_uses_only_fixed_enum_tags_and_checks_consent(client, register_payload, monkeypatch):
    headers, _, _ = await _chat(client, register_payload)
    monkeypatch.setattr(get_settings(), "llm_api_key", "test-only")
    monkeypatch.setattr(get_settings(), "llm_model", "claude-haiku-5-5")
    sent = []

    def respond(request):
        sent.append(json.loads(request.content))
        block = {"type": "text", "text": '{"chart":"pie","group":"category"}'}
        if len(sent) == 2:
            block["text"] = '{"chart":"line","group":"category","name":"invented"}'
        if len(sent) == 3:
            return httpx.Response(200, json={"stop_reason": "max_tokens", "content": [block]})
        return httpx.Response(200, json={"content": [block]})

    original = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient",
        lambda **kw: original(**kw, transport=httpx.MockTransport(respond)),
    )
    url = "/v1/assistant/view"
    payload = {"intent": ["share", "category", "share"]}
    empty = {"chart": None, "group": None}
    assert (await client.post(url, headers=headers, json=payload)).json() == empty
    assert sent == []
    await client.patch("/v1/assistant/settings", headers=headers, json={"enabled": True})
    for bad in ({"intent": ["Alice"]}, {**payload, "question": "secret"}, {"intent": ["plan"] * 13}):
        assert (await client.post(url, headers=headers, json=bad)).status_code == 422
    assert sent == []
    result = await client.post(url, headers=headers, json=payload)
    assert result.json() == {"chart": "pie", "group": "category"}
    assert json.loads(sent[0]["messages"][0]["content"]) == {"intent": ["category", "share"]}
    assert sent[0]["thinking"] == {"type": "disabled"} and "temperature" not in sent[0]
    assert sent[0]["output_config"]["effort"] == "low"
    output = sent[0]["output_config"]["format"]
    assert output["type"] == "json_schema"
    assert output["schema"]["additionalProperties"] is False
    assert set(output["schema"]["required"]) == {"chart", "group"}
    assert (await client.post(url, headers=headers, json=payload)).json() == empty
    assert (await client.post(url, headers=headers, json=payload)).json() == empty
    monkeypatch.setattr(get_settings(), "llm_enabled", False)
    assert (await client.post(url, headers=headers, json=payload)).json() == empty
    assert len(sent) == 3


async def test_history_private_even_within_shared_household(client, register_payload):
    headers, hid, first = await _chat(client, register_payload)
    second_user = {**register_payload, "email": "second@example.com"}
    token = await register_and_login(client, second_user)
    other = {"Authorization": f"Bearer {token['access_token']}"}
    base = "/v1/assistant/conversations"
    listing = f"{base}?household_id={hid}"
    assert (await client.get(listing, headers=other)).status_code == 404
    invited = await client.post(
        f"/v1/households/{hid}/invite", headers=headers, json={"email": second_user["email"]}
    )
    assert invited.status_code == 201
    await client.patch("/v1/assistant/settings", headers=headers, json={"enabled": True})
    assert (await client.get("/v1/assistant/settings", headers=other)).json()["enabled"] is False
    assert (await client.get(listing, headers=other)).json() == []
    chat = first.removesuffix("/messages")
    assert (await client.get(first, headers=other)).status_code == 404
    assert (await client.post(first, headers=other, json={"message": "goals"})).status_code == 404
    assert (await client.patch(chat, headers=other, json={"title": "bad"})).status_code == 404
    assert (await client.delete(chat, headers=other)).status_code == 404

    second = await client.post(base, headers=headers, json={"household_id": hid, "title": "Budget"})
    assert second.status_code == 201
    assert second.json()["created_at"] and second.json()["updated_at"]
    assert (await client.get(listing, headers=headers)).json()[0]["title"] == "Budget"
    await client.post(first, headers=headers, json={"message": "Tell me about my cash flow"})
    recent = (await client.get(listing, headers=headers)).json()
    assert [c["title"] for c in recent] == ["Cash flow", "Budget"]
    assert (await client.get(f"{base}/{second.json()['id']}/messages", headers=headers)).json() == []
    assert (await client.patch(chat, headers=headers, json={"title": "   "})).status_code == 422
    updated = await client.patch(chat, headers=headers, json={"title": "  New name "})
    assert updated.json()["title"] == "New name"
    assert (await client.delete(chat, headers=headers)).status_code == 204
    assert (await client.get(first, headers=headers)).status_code == 404
    assert [c["title"] for c in (await client.get(listing, headers=headers)).json()] == ["Budget"]


async def test_local_merchant_income_range_and_unknowns(client, register_payload):
    headers, _, endpoint = await _chat(client, register_payload)

    async def ask(question):
        reply = await client.post(endpoint, headers=headers, json={"message": question})
        assert reply.status_code == 200
        return reply.json()["content"]

    assert "No spending recorded in USD for the last 30 days" in await ask(
        "How much did I spend in USD in the last 30 days?"
    )
    assert "the last 7 days" in await ask("Show my spending for the past week")
    assert "$12.00 CAD" in await ask("How much did I spend at Tim Hortons this month?")
    assert "No matching merchant" in await ask("How much did I spend at Unknown Books?")
    assert "$2,988.00 CAD" in await ask("Cash flow this month")
    assert "No cash flow recorded in USD" in await ask("And USD?")
    assert "No cash flow recorded in CAD for last month" in await ask("Income last month")

def test_local_merchant_uses_recognized_brand_before_category():
    rows = [
        {"name": "Uber", "amount": "25.40", "currency": "CAD"},
        {"name": "Uber Eats", "amount": "15.90", "currency": "CAD"},
    ]
    intent, args, _ = offline_request("How much did I spend on Uber Eats?")
    result = format_offline_reply(intent, args, {"get_spending_summary": json.dumps(rows)})
    assert "$15.90 CAD" in result and "$25.40" not in result
    intent, args, _ = offline_request("How about Uber rides?", "Spending at Uber Eats?")
    result = format_offline_reply(intent, args, {"get_spending_summary": json.dumps(rows)})
    assert "$25.40 CAD" in result and "$15.90" not in result
