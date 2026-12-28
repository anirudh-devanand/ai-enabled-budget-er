"""Deterministic replies from household tools, including short follow-up questions."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

from app.core.money import format_money
from app.enrichment.normalize import normalize_descriptor
from app.enrichment.rules import match_global_rule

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
    "fees": ("fee", "charge"),
    "uncategorized": ("uncategorized", "unassigned"),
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
    if re.search(r"\b(merchants?|vendors?|stores?|(?:spent|spend|spending|paid).*?\bat\b)\b", question):
        return "merchants"
    if re.search(r"\b(cash ?flow|income|paychecks?|paycheques?|earn(?:ed|ings)?|surplus|deficit|saved|left over)\b", question):
        return "cash_flow"
    if re.search(r"\b(balance|balances|net worth)\b", question) and re.search(r"\bspen[dt]", question):
        return "overview"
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
    subject = q
    if previous and re.match(r"^(what about|how about|and|in |same |now |instead)", q):
        if intent == "help":
            subject = previous.lower()
            intent = _intent(subject)
        q = f"{q} {previous.lower()}"
    merchant = None
    if intent in _CATEGORIES or intent in {"spending", "merchants", "help"}:
        rule = match_global_rule(normalize_descriptor(subject))
        if rule and rule.merchant:
            merchant = rule.merchant
            intent = "merchants"
    # Labels shown by Activity can come from the bank rather than a merchant rule.
    # Ask for merchant rows for a specific purchase subject, even if it is unfamiliar.
    search_labels = bool(re.search(r"\b(?:spend(?:ing)?|spent|paid)\b.*?\b(?:on|at)\s+\S", subject))
    if intent == "spending" and search_labels:
        intent = "merchants"
    currency = re.search(r"\b(cad|usd|eur|gbp|jpy|inr|cny|aud|nzd|chf|hkd)\b", q)
    period = re.search(
        r"\b(?:today|yesterday|this (?:month|week|year)|last (?:month|week|year)|"
        r"(?:last|past) (?:week|month|(?P<days>\d{1,3}) days?))\b", q,
    )
    end = date.today()
    label = period[0] if period else ""
    days = 30
    if label in ("today", "yesterday"):
        days = 1
        if label == "yesterday":
            end -= timedelta(days=1)
    elif label in ("this month", "last month"):
        if label == "last month":
            end = end.replace(day=1) - timedelta(days=1)
        days = end.day
    elif label in ("this week", "last week"):
        if label == "last week":
            end -= timedelta(days=end.weekday() + 1)
        days = end.weekday() + 1
    elif label in ("this year", "last year"):
        if label == "last year":
            end = end.replace(month=1, day=1) - timedelta(days=1)
        days = end.timetuple().tm_yday
    elif period:
        days = min(365, max(1, int(period["days"] or (7 if label == "past week" else 30))))
        label = ""
    arguments = {
        "currency": currency[0].upper() if currency else "CAD",
        "days": days, "end": end, "period": label,
        "by_merchant": intent == "merchants",
        "search_labels": search_labels and not merchant,
        "question": subject, "merchant": merchant,
    }
    if intent in _CATEGORIES or intent in {"spending", "merchants"}:
        tools = ["get_spending_summary"]
    else:
        tools = {
            "budget": ["get_budget_status"],
            "goals": ["get_goal_progress"],
            "cash_flow": ["get_cash_summary"],
            "net_worth": ["get_net_worth"],
            "overview": ["get_net_worth", "get_cash_summary", "get_spending_summary"],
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


@dataclass(frozen=True)
class OfflineReply:
    text: str
    data: dict[str, Any]
    narrowed: bool


def prepare_reply(intent: str, args: dict, results: dict[str, str]) -> OfflineReply:
    """Keep the local answer and any optional suggestion on the same selection."""
    data = {name: json.loads(raw) for name, raw in results.items()}
    label, narrowed = select_spending(intent, args, data)
    return OfflineReply(_format_reply(intent, args, data, label), data, narrowed)


def select_spending(intent: str, args: dict, data: dict[str, Any]) -> tuple[str, bool]:
    """Apply a merchant or category selection without generating any text."""
    label = ""
    narrowed = False
    if "get_spending_summary" in data:
        rows = [r for r in data["get_spending_summary"] if r["currency"] == args["currency"]]
        count = len(rows)
        if intent in _CATEGORIES:
            label = intent
            rows = [
                r for r in rows
                if any(word in r["name"].lower() for word in _CATEGORIES[intent])
            ]
        elif intent in {"merchants", "spending"}:
            question = args.get("question", "")
            match = args.get("merchant") or max(
                (r["name"] for r in rows if re.search(
                    r"(?<!\w)" + re.escape(r["name"].lower()) + r"(?!\w)", question
                )), key=len, default=None,
            )
            if match:
                label = match
                # Insights groups Prime with Amazon. Keep the narrower Prime query available.
                names = {"Amazon", "Amazon Prime"} if match == "Amazon" else {match}
                rows = [r for r in rows if r["name"] in names]
                if match == "Amazon" and len(rows) > 1:
                    rows = [{"name": match, "currency": args["currency"],
                             "amount": str(sum(Decimal(r["amount"]) for r in rows))}]
            elif args.get("search_labels") or (intent == "merchants" and re.search(r"\bat\b", question)):
                label = "matching merchant"
                rows = []
        data["get_spending_summary"] = rows
        narrowed = len(rows) < count
    return label, narrowed


def format_offline_reply(intent: str, args: dict, results: dict[str, str]) -> str:
    return prepare_reply(intent, args, results).text


def _format_reply(intent: str, args: dict, data: dict[str, Any], spending_label: str) -> str:
    currency, days = args["currency"], args["days"]
    period = args.get("period") or (f"the last {days} days" if days > 1 else "today")
    if intent == "help":
        return (
            "I can check balances, income, cash flow, spending by merchant or category, this month’s budget and goal progress. "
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
    if "get_cash_summary" in data:
        income = Decimal(data["get_cash_summary"]["income"])
        expenses = Decimal(data["get_cash_summary"]["spending"])
        if lines:
            lines.append("")
        if not income and not expenses:
            lines.append(f"No cash flow recorded in {currency} for {period}.")
        else:
            net = income - expenses
            lines.extend([
                f"Cash flow for {period}",
                f"Income   {_money(income, currency)}",
                f"Spending   {_money(expenses, currency)}",
                f"Net   {_money(net, currency)}",
            ])
            if income:
                lines.append(f"Net cash flow was {net / income:.1%} of income.")
    if "get_spending_summary" in data:
        rows = data["get_spending_summary"]
        subject = f"{spending_label} spending" if spending_label else "spending"
        if lines:
            lines.append("")
        if not rows:
            lines.append(f"No {subject} recorded in {currency} for {period}.")
        else:
            amount = sum(Decimal(row["amount"]) for row in rows)
            heading = subject[0].upper() + subject[1:]
            lines.append(f"{heading} for {period} was {_money(amount, currency)}.")
            if not spending_label:
                for row in sorted(rows, key=lambda r: Decimal(r["amount"]), reverse=True)[:5]:
                    lines.append(f"{row['name']}   {_money(row['amount'], currency)}")
    return "\n".join(lines)
