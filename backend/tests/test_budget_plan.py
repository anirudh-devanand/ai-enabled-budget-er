"""Monthly budget branches, shared targets and stale draft protection."""

from datetime import date, timedelta
from decimal import Decimal
from uuid import uuid4

from fastapi import HTTPException

from app.budgets import service
from tests.test_budgets_goals_assistant import _setup


PLAN = "/v1/budgets/plan"


def branch(category, label, amount):
    return {"category_id": category, "label": label, "amount": amount}


async def fixture_plan(client, payload):
    headers, hid = await _setup(client, payload)
    rows = (await client.get("/v1/categories/", headers=headers)).json()
    ids = {row["slug"]: row["id"] for row in rows}
    return headers, ids, {
        "household_id": hid,
        "currency": "CAD",
        "budget_id": None,
        "revision": None,
        "planned_amount": "150.00",
        "allocations": [
            branch(ids["dining"], "Coffee", "3.33"),
            branch(ids["dining"], "Lunch", "11.68"),
            branch(ids["groceries"], "Market", "100.00"),
        ],
    }


def edit(plan, detail):
    return {**plan, "budget_id": detail["id"], "revision": detail["revision"]}


async def save(client, headers, plan):
    response = await client.post(PLAN, headers=headers, json=plan)
    assert response.status_code == 200, response.text
    return response.json()


async def test_split_plan_round_trip_actuals_and_replacement(client, register_payload):
    headers, ids, plan = await fixture_plan(client, register_payload)
    result = await save(client, headers, plan)
    url = "/v1/budgets/" + result["id"]
    assert (await client.get(url, headers=headers)).json() == result
    assert result["planned_amount"] == "150.00"
    assert result["allocations"] == plan["allocations"]
    assert result["revision"]
    rows = {r["category_id"]: r for r in result["categories"]}
    assert set(rows) == {ids["dining"], ids["groceries"]}
    dining = rows[ids["dining"]]
    assert dining["target"] == "15.01"
    assert Decimal(dining["actual"]) == 12
    assert Decimal(dining["remaining"]) == Decimal("3.01")

    draft = edit(plan, result)
    draft["allocations"] = [branch(ids["dining"], "  Weekend  ", "1E+2")]
    changed = await save(client, headers, draft)
    assert changed["id"] == result["id"]
    assert changed["revision"] != result["revision"]
    assert changed["allocations"] == [branch(ids["dining"], "Weekend", "100.00")]
    assert len(changed["categories"]) == 1
    assert changed["categories"][0]["target"] == "100.00"
    assert Decimal(changed["categories"][0]["actual"]) == 12
    assert (await client.post(PLAN, headers=headers, json=draft)).status_code == 409
    assert (await client.get(url, headers=headers)).json() == changed


async def test_regular_target_updates_respect_branches_and_rollover(client, register_payload):
    headers, ids, plan = await fixture_plan(client, register_payload)
    res = await client.post(
        "/v1/budgets/", headers=headers, json={"household_id": plan["household_id"]}
    )
    url = "/v1/budgets/" + res.json()["id"]
    original = (await client.get(url, headers=headers)).json()
    assert original["allocations"] is None and original["planned_amount"] is None

    async def target(slug, amount):
        res = await client.put(
            url + "/categories", headers=headers,
            json={"category_id": ids[slug], "target": amount, "rollover": False},
        )
        return res.status_code

    assert await target("dining", "22.00") == 200
    stale = edit(plan, original)
    assert (await client.post(PLAN, headers=headers, json=stale)).status_code == 409
    current = (await client.get(url, headers=headers)).json()
    split = await save(client, headers, edit(plan, current))
    dining = next(c for c in split["categories"] if c["category_id"] == ids["dining"])
    assert not dining["rollover"]
    assert await target("dining", "58") == 409
    assert await target("groceries", "0") == 409
    assert (await client.get(url, headers=headers)).json() == split
    assert await target("groceries", "200") == 200
    assert await target("other", "0.01") == 200
    changed = (await client.get(url, headers=headers)).json()
    assert changed["allocations"] == [
        *plan["allocations"][:2],
        branch(ids["groceries"], "Market", "200.00"),
        branch(ids["other"], "Other", "0.01"),
    ]
    assert changed["planned_amount"] == "215.02"
    assert changed["revision"] != split["revision"]


async def test_plan_ownership_private_categories_and_currency(client, register_payload):
    headers, ids, plan = await fixture_plan(client, register_payload)
    other, _, foreign = await fixture_plan(client, {**register_payload, "email": "other@example.com"})
    created = await client.post(
        "/v1/categories/", headers=other,
        json={"household_id": foreign["household_id"], "name": "Backpacking"},
    )
    custom = branch(created.json()["id"], "Trip", "5")
    assert (await save(client, other, {**foreign, "allocations": [custom]}))["allocations"]
    result = await save(client, headers, plan)
    draft = edit(plan, result)
    url = "/v1/budgets/" + result["id"]
    for auth, body, expected in [
        (other, plan, 404),
        (other, draft, 404),
        (other, edit(foreign, result), 404),
        (headers, edit(foreign, result), 404),
        (headers, {**draft, "currency": "USD"}, 400),
        (headers, {**draft, "allocations": [custom]}, 400),
        (headers, {**plan, "allocations": [custom]}, 400),
        (headers, {**draft, "allocations": [branch(str(uuid4()), "Unknown", "1")]}, 400),
    ]:
        assert (await client.post(PLAN, headers=auth, json=body)).status_code == expected
    assert (await client.get(url, headers=other)).status_code == 404
    assert (await client.get(url, headers=headers)).json() == result
    listing = await client.get(
        "/v1/budgets/", headers=headers, params={"household_id": plan["household_id"]}
    )
    assert len(listing.json()) == 1


async def test_plan_allocation_limits_and_exact_cents(client, register_payload):
    headers, ids, plan = await fixture_plan(client, register_payload)
    first = plan["allocations"][0]
    many = [branch(ids["other"], str(i), "0.01") for i in range(61)]
    cases = [
        {"budget_id": str(uuid4())},
        {"revision": "stale"},
        {"planned_amount": "115.00"},
        {"planned_amount": "1000000000000.00"},
        {"planned_amount": "150.001"},
        {"allocations": []},
        {"allocations": many},
        {"allocations": [first, branch(ids["other"], " COFFEE ", "1")]},
        *[{"allocations": [{**first, "label": name}]} for name in ("   ", "a" * 61, "A\x00B")],
        *[{"allocations": [{**first, "amount": value}]}
          for value in ("0", "-1", ".001", "0.011", "NaN", "Infinity", "1e-1000000000")],
    ]
    for case in cases:
        res = await client.post(PLAN, headers=headers, json={**plan, **case})
        assert res.status_code == 422, case
    exact = await save(client, headers, {**plan, "allocations": many[:60], "planned_amount": "0.60"})
    assert exact["categories"][0]["target"] == "0.60"
    assert exact["allocations"] == many[:60]


async def test_switching_month_invalidates_old_revision_without_erasing_history(
    client, register_payload, monkeypatch
):
    headers, ids, plan = await fixture_plan(client, register_payload)
    original = await save(client, headers, plan)
    url = "/v1/budgets/" + original["id"]
    next_month = date.fromisoformat(original["period_end"]) + timedelta(days=1)

    class NextMonth(date):
        @classmethod
        def today(cls):
            return next_month

    with monkeypatch.context() as patch:
        patch.setattr(service, "date", NextMonth)
        blank = (await client.get(url, headers=headers)).json()
        assert blank["revision"] != original["revision"]
        assert blank["categories"] == [] and blank["allocations"] is None
        stale = await client.post(PLAN, headers=headers, json=edit(plan, original))
        assert stale.status_code == 409
        draft = edit(plan, blank)
        draft["allocations"] = [branch(ids["other"], "New month", "15")]
        result = await save(client, headers, draft)
        assert result["period_start"] == next_month.isoformat()
        assert result["revision"] != blank["revision"]
    assert (await client.get(url, headers=headers)).json() == original


async def test_failed_response_rolls_back_whole_plan(client, register_payload, monkeypatch):
    headers, ids, plan = await fixture_plan(client, register_payload)
    original = await save(client, headers, plan)
    draft = edit(plan, original)
    draft["allocations"] = [branch(ids["other"], "Replacement", "22")]

    async def fail(*args):
        raise HTTPException(503, "Simulated failure after flushing")

    with monkeypatch.context() as patch:
        patch.setattr(service, "budget_detail", fail)
        for request in (draft, plan):
            assert (await client.post(PLAN, headers=headers, json=request)).status_code == 503
    url = "/v1/budgets/" + original["id"]
    assert (await client.get(url, headers=headers)).json() == original
    listing = await client.get(
        "/v1/budgets/", headers=headers, params={"household_id": plan["household_id"]}
    )
    assert len(listing.json()) == 1
