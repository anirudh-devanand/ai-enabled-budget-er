"""Household category visibility, correction rules, and local-only enrichment."""

import json
from contextlib import aclosing

import httpx
from sqlalchemy import select

from app.core.config import get_settings
from app.core.database import get_db
from app.enrichment.models import DescriptorEmbedding
from app.main import app
from tests.test_enrichment_flow import _setup_with_snapshot, _snapshot, _transactions, _txn


async def test_private_category_corrections_and_budget_ownership(client, register_payload):
    snapshot = _snapshot([_txn("t1", "ZZQ HOLDINGS 8866777", "-12.00", 1)])
    owner, hid, _ = await _setup_with_snapshot(client, register_payload, snapshot)
    other, oid, _ = await _setup_with_snapshot(
        client, {**register_payload, "email": "other@example.com"}, snapshot
    )
    url = "/v1/categories/"
    params = {"household_id": hid}
    created = await client.post(url, headers=owner, json={**params, "name": "  Pet   care "})
    assert created.status_code == 201
    cat = created.json()
    assert cat["is_custom"] and cat["name"] == "Pet care"
    assert "Pet care" in (await client.get(url, headers=owner, params=params)).text
    assert "Pet care" not in (await client.get(url, headers=owner)).text
    assert "Pet care" not in (await client.get(url, headers=other, params={"household_id": oid})).text
    assert (await client.get(url, headers=other, params=params)).status_code == 404
    assert (await client.post(url, headers=other, json={**params, "name": "Other"})).status_code == 404
    for name in ("pet care", "Dining & Takeout"):
        conflict = await client.post(url, headers=owner, json={**params, "name": name})
        assert conflict.status_code == 409
    for headers, household, expected in [(other, oid, 400), (owner, hid, 200)]:
        txn = (await _transactions(client, headers, household))["items"][0]
        correct = await client.patch(
            f"/v1/transactions/{txn['id']}/category", headers=headers,
            json={"category_id": cat["id"], "merchant_name": "Local store"},
        )
        assert correct.status_code == expected
        budget = await client.post("/v1/budgets/", headers=headers, json={"household_id": household})
        target = await client.put(
            f"/v1/budgets/{budget.json()['id']}/categories", headers=headers,
            json={"category_id": cat["id"], "target": "100"},
        )
        assert target.status_code == expected
    edited = (await _transactions(client, owner, hid))["items"][0]
    assert edited["category_name"] == "Pet care"
    assert (await _transactions(client, other, oid))["items"][0]["needs_review"]


async def test_unknown_descriptors_never_reach_provider_or_global_index(client, register_payload, monkeypatch):
    monkeypatch.setattr(get_settings(), "llm_api_key", "fixture-only")
    outbound = []

    def intercepted(*args, **kwargs):
        outbound.append(True)
        raise AssertionError("Enrichment must stay on the Woney server")

    monkeypatch.setattr(httpx, "AsyncClient", intercepted)
    snapshot = _snapshot([
        _txn("local", "SQ *UBER *EATS 97663", "-7.20", 1),
        _txn("unknown", "PRIVATE RECORD BOOKSTORE", "-73.31", 2),
    ])
    headers, hid, _ = await _setup_with_snapshot(client, register_payload, snapshot)
    rows = (await _transactions(client, headers, hid))["items"]
    assert any(row["merchant_name"] == "Uber Eats" for row in rows)
    assert any(row["needs_review"] for row in rows)
    assert not outbound
    async with aclosing(app.dependency_overrides[get_db]()) as sessions:
        db = await anext(sessions)
        indexes = (await db.scalars(select(DescriptorEmbedding))).all()
        assert all(str(index.household_id) == hid for index in indexes)

async def test_category_suggestion_is_private_optional_and_read_only(client, register_payload, monkeypatch):
    snapshot = _snapshot([
        _txn("digital", "PRIVATE SHOP DIGITAL SERVICE 88270", "-28.15", 1),
        _txn("unknown", "MYSTERY PAYMENT 22870", "-31.43", 2),
        _txn("ride", "UBER *TRIP VAN", "-8.15", 3),
        _txn("delivery", "UBER CANADA EATS VAN", "-48.50", 4),
    ])
    owner, hid, _ = await _setup_with_snapshot(client, register_payload, snapshot)
    other, _, _ = await _setup_with_snapshot(
        client, {**register_payload, "email": "second@example.com"}, snapshot
    )
    before = await _transactions(client, owner, hid)
    items = sorted(before["items"], key=lambda row: row["date"])
    digital, unknown, ride, delivery = [row["id"] for row in items]
    categories = {
        c["slug"]: c["id"] for c in (await client.get("/v1/categories/", headers=owner)).json()
    }
    monkeypatch.setattr(get_settings(), "llm_api_key", "fixture-only")
    captured = []
    proposal = {"category": "subscriptions"}

    def respond(request):
        packet = json.loads(request.content)
        captured.append(packet)
        block = {"type": "text", "text": json.dumps(proposal)}
        return httpx.Response(200, json={"content": [block]})

    original = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kw: original(**kw, transport=httpx.MockTransport(respond))
    )
    url = "/v1/assistant/suggest-category"
    settings = "/v1/assistant/settings"

    async def ask(txn):
        response = await client.post(url, headers=owner, json={"transaction_id": txn})
        assert response.status_code == 200
        return response.json()

    assert (await client.post(url, headers=other, json={"transaction_id": digital})).status_code == 404
    invalid = await client.post(url, headers=owner, json={"transaction_id": digital, "text": "raw"})
    assert invalid.status_code == 422
    fallback = {"source": "local", "category_id": categories["shopping"]}
    assert await ask(digital) == fallback
    assert await ask(ride) == {"source": "local", "category_id": categories["transport"]}
    assert await ask(delivery) == {"source": "local", "category_id": categories["dining"]}
    await client.patch(settings, headers=owner, json={"enabled": True})
    assert await ask(unknown) == {"source": "local", "category_id": None}
    assert captured == []

    assert await ask(digital) == {"source": "model", "category_id": categories["subscriptions"]}
    assert len(captured) == 1
    message, = captured[0]["messages"]
    assert json.loads(message["content"]) == {"kind": "digital", "recurring": False}
    for marker in (hid, digital, "PRIVATE SHOP", "28.15", "88270", "CAD", "2026-07"):
        assert marker not in json.dumps(captured)
    assert (await _transactions(client, owner, hid)) == before
    proposal["category"] = "dining"  # valid category but not a match for a digital purchase
    assert await ask(digital) == fallback
    proposal["category"] = "send this raw string"
    assert await ask(digital) == fallback
    await client.patch(settings, headers=owner, json={"enabled": False})
    assert await ask(digital) == fallback
    assert len(captured) == 3

    private = (await client.post(
        "/v1/categories/", headers=owner, json={"household_id": hid, "name": "Private supplies"}
    )).json()
    await client.patch(
        f"/v1/transactions/{digital}/category", headers=owner, json={"category_id": private["id"]}
    )
    await client.patch(settings, headers=owner, json={"enabled": True})
    assert await ask(digital) == {"source": "rule", "category_id": private["id"]}
    assert len(captured) == 3
