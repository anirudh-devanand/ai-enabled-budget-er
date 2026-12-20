"""Deterministic replies from household tools, including short follow-up questions."""

from __future__ import annotations

import json
import re
from datetime import date
from decimal import Decimal
from typing import Any

from app.core.money import format_money

_CATEGORIES = {
    "dining": ("dining", "takeout", "coffee", "food", "restaurant"),
    "groceries": ("grocer", "supermarket"),
    "transport": ("transport", "transit", "gas", "uber", "lyft", "parking"),
    "travel": ("travel", "flight", "hotel", "airbnb"),
    "shopping": ("shop", "amazon", "retail"),
    "subscriptions": ("subscription", "netflix", "spotify"),
    "utilities": ("utilit", "bill", "hydro", "internet", "phone"),
    "housing": ("housing", "rent", "mortgage"),
    "health": ("health", "pharmacy"),
    "entertainment": ("entertainment", "cinema"),
}


def _money(amount: Any, currency: str) -> str:
    if amount is None or currency == "XXX":
        return "unavailable"
    if currency in {"CAD", "USD", "AUD", "NZD", "HKD"}:
        return format_money(amount, currency=currency)
    return f"{Decimal(str(amount)):,.2f} {currency}"


def _intent(question: str) -> str:
    if re.search(r"\b(budgets?|over budget|under budget)\b", question):
        return "budget"
    if re.search(r"\b(goals?|targets?|on track)\b", question):
        return "goals"
    for label, words in _CATEGORIES.items():
        if any(re.search(r"\b" + word, question) for word in words):
            return label
    if re.search(r"\b(net ?worth|balances?|how much.*(have|worth)|accounts?)\b", question):
        return "net_worth"
    if re.search(r"\b(spend|spent|spending|where.*(money|go)|breakdown)\b", question):
        return "spending"
    if re.search(r"\b(doing|overview|summary|finances)\b", question):
        return "overview"
    return "help"


def offline_request(question: str, previous: str = "") -> tuple[str, dict, list[str]]:
    q = question.strip().lower()
    intent = _intent(q)
    if previous and re.match(r"^(what about|how about|and|in |same |now |instead)", q):
        if intent == "help":
            intent = _intent(previous.lower())
        q = f"{q} {previous.lower()}"
    currency = re.search(r"\b(cad|usd|eur|gbp|jpy|inr|cny|aud|nzd|chf|hkd)\b", q)
    period = re.search(r"\b(this month|today|(?:last|past) (?:week|(\d{1,3}) days?))\b", q)
    days = 30
    if period:
        days = (
            date.today().day if period[0] == "this month" else 1 if period[0] == "today"
            else int(period[2] or 7)
        )
    arguments = {
        "currency": currency[0].upper() if currency else "CAD",
        "days": max(1, min(days, 365)),
    }
    if intent in _CATEGORIES or intent == "spending":
        tools = ["get_spending_summary"]
    else:
        tools = {
            "budget": ["get_budget_status"],
            "goals": ["get_goal_progress"],
            "net_worth": ["get_net_worth"],
            "overview": ["get_net_worth", "get_spending_summary"],
        }.get(intent, [])
    return intent, arguments, tools


def _balances(net: dict, details: bool) -> list[str]:
    accounts = net.get("accounts") or []
    totals = net.get("totals") or {}
    if not accounts:
        return ["Link an account to see your net worth."]
    if not totals:
        return ["Net worth is unavailable. Imported statements may not include balances."]
    parts = [
        _money(total, code) if total is not None else f"{code} unavailable"
        for code, total in totals.items() if code != "XXX"
    ]
    if "XXX" in totals:
        parts.append("unknown currency unavailable")
    lines = ["Net worth by currency", *parts]
    if any(value is None for value in totals.values()):
        lines.append("Sync your accounts to refresh missing balances.")
    if details:
        lines.append("")
        for account in accounts:
            balance = _money(account["balance"], account["currency"])
            label = account["display_name"]
            if account.get("statement_only") and account["balance"] is None:
                balance = "statement only, excluded from totals"
            lines.append(f"{label}   {balance}")
    return lines


def format_offline_reply(intent: str, args: dict, results: dict[str, str]) -> str:
    data = {name: json.loads(raw) for name, raw in results.items()}
    currency, days = args["currency"], args["days"]
    period = f"the last {days} days" if days > 1 else "today"
    if intent == "help":
        return (
            "I can check balances, spending by category, this month’s budget and goal progress. "
            "Try “How much did I spend on groceries in the last 7 days?”"
        )

    if intent == "goals":
        goals = data["get_goal_progress"]
        if not goals:
            return "Create a goal in Goals to track your progress here."
        return "\n".join(
            f"{g['name']}   {_money(g['current'], g['currency'])} of {_money(g['target'], g['currency'])}"
            for g in goals
        )

    if intent == "budget":
        rows = data["get_budget_status"]["categories"]
        if not rows:
            return f"No {currency} targets for this month. Add a category target in Budgets."
        lines = ["This month’s budget"]
        for row in rows:
            left = Decimal(row["remaining"])
            label = "left" if left >= 0 else "over"
            lines.append(
                f"{row['name']}   {_money(abs(left), currency)} {label} "
                f"of {_money(row['target'], currency)}"
            )
        return "\n".join(lines)

    lines: list[str] = []
    if "get_net_worth" in data:
        lines = _balances(data["get_net_worth"], intent == "net_worth")
    if "get_spending_summary" in data:
        rows = [r for r in data["get_spending_summary"] if r["currency"] == currency]
        if intent in _CATEGORIES:
            rows = [
                r for r in rows
                if any(word in r["name"].lower() for word in _CATEGORIES[intent])
            ]
        label = intent if intent in _CATEGORIES else "categorized"
        if lines:
            lines.append("")
        if not rows:
            lines.append(f"No {label} spending recorded in {currency} for {period}.")
        else:
            amount = sum(Decimal(row["amount"]) for row in rows)
            lines.append(f"{label.capitalize()} spending for {period} was {_money(amount, currency)}.")
            if intent not in _CATEGORIES:
                for row in sorted(rows, key=lambda r: Decimal(r["amount"]), reverse=True)[:5]:
                    lines.append(f"{row['name']}   {_money(row['amount'], currency)}")
    return "\n".join(lines)
