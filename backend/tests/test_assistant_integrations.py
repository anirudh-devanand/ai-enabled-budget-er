"""Through the router, local model transport, and real household reporting tools."""

import json

import httpx

from app.assistant.offline import format_offline_reply, offline_request
from app.assistant.privacy import sanitize_tool_result_json
from app.core.config import get_settings
from app.core.llm import LlmResponse, propose_merchant_category
from tests.test_budgets_goals_assistant import _setup


async def _chat(client, payload):
    headers, hid = await _setup(client, payload)
    created = await client.post(
        "/v1/assistant/conversations", headers=headers, json={"household_id": hid}
    )
    assert created.status_code == 201
    return headers, hid, f"/v1/assistant/conversations/{created.json()['id']}/messages"


async def test_aggregate_tools_http_contract_and_followup(client, register_payload, monkeypatch):
    headers, hid, endpoint = await _chat(client, register_payload)
    monkeypatch.setattr(get_settings(), "llm_api_key", "test-only")
    requests = []

    def respond(request):
        assert request.url.host == "api.anthropic.com"
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            blocks = [
                {"id": "sum", "type": "tool_use", "name": "get_net_worth", "input": {}},
                {
                    "id": "cat", "type": "tool_use", "name": "get_spending_summary",
                    "input": {"currency": "CAD", "days": 30},
                },
            ]
        else:
            blocks = [{"type": "text", "text": "The total balance is $2,500.00 CAD."}]
        return httpx.Response(200, json={"content": blocks})

    client_class = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient",
        lambda **kw: client_class(**kw, transport=httpx.MockTransport(respond)),
    )
    question = {"message": "Show balance and spending for test@example.com."}
    reply = await client.post(endpoint, headers=headers, json=question)
    assert reply.status_code == 200
    assert reply.json()["content"] == "The total balance is $2,500.00 CAD."
    assert len(requests) == 2
    assert requests[0]["model"] == "claude-sonnet-4-6"
    assert hid not in json.dumps(requests)
    assert "test@example.com" not in json.dumps(requests)
    messages = requests[1]["messages"]
    assert [m["role"] for m in messages] == ["user", "assistant", "user"]
    calls = messages[1]["content"]
    assert [b["id"] for b in calls if b["type"] == "tool_use"] == ["sum", "cat"]
    results = messages[2]["content"]
    assert [b["tool_use_id"] for b in results] == ["sum", "cat"]
    assert json.loads(results[0]["content"])["totals"] == {"CAD": "2500.00"}
    assert json.loads(results[1]["content"])[0]["currency"] == "CAD"
    followup = await client.post(endpoint, headers=headers, json={"message": "And my goals?"})
    assert followup.status_code == 200
    assert [m["role"] for m in requests[-1]["messages"]] == ["user", "assistant", "user"]
    transcript = (await client.get(endpoint, headers=headers)).json()
    assert [m["role"] for m in transcript] == ["user", "assistant", "user", "assistant"]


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


async def test_malformed_enrichment_response_leaves_merchant_for_review():
    class InvalidProposal:
        async def complete(self, *args, **kwargs):
            return LlmResponse(
                content='{"merchant_name":"Cafe","category_slug":"dining","confidence":"high"}',
                tool_calls=[],
            )

    assert await propose_merchant_category(InvalidProposal(), "Cafe", "12", ["dining"]) is None
