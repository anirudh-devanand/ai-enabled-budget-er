"""Select evidence for generated chat locally, before any model receives a request."""

import calendar
import json
import re
import uuid
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.generated import Aim, Brief, Evidence, Fact, Finding, Topic, failure
from app.assistant.offline import _CATEGORIES, _money, offline_request, select_spending
from app.assistant.tools import run_tool
from app.core.money import quantize_money

_FOLLOW = re.compile(
    r"^(?:what about|how about|how does that|how do those|what if|what would|now|same|and|"
    r"compare|why|instead|break (?:it|that) down|last|this|in|for|yesterday|today|"
    r"what changed|which (?:one|ones)|on weekends?|on weekdays?|how can i reduce)\b"
)
_PERIOD = re.compile(r"\b(?:yesterday|today|this (?:month|week|year)|(?:last|past) (?:\d+ )?(?:days?|weeks?|months?|years?))\b")
_MONTH = re.compile(r"\b(" + "|".join(month.lower() for month in calendar.month_name[1:]) + r")(?: (20\d\d))?\b")
_CURRENCY = re.compile(r"\b(?:cad|usd|eur|gbp|jpy|inr|cny|aud|nzd|chf|hkd)\b")
_EDUCATION: dict[Topic, str] = {
    "emergency_fund": r"\bemergency (?:fund|savings|buffer)\b",
    "debt_repayment": r"\b(?:pay off|pay down|tackle|manage|reduce|repay)\b.*\b(?:debt|credit cards?)\b",
    "budgeting": r"\b(?:start|make|build|create|set up|plan|design|stick to) (?:my |a |an |monthly )*budget\b|\bbudgeting\b",
    "saving": r"\b(?:start saving|savings habits?|save money|tips (?:to|for) saving)\b",
}


def _result(
    topic: Topic, aim: Aim, facts: dict[Fact, str],
    required: list[Fact], observations: list[Finding],
) -> Evidence:
    brief = Brief(
        topic=topic, aim=aim, required=tuple(required), observations=tuple(observations),
        optional=tuple(key for key in facts if key not in required),
    )
    return Evidence(brief, facts)


def _aim(question: str) -> Aim:
    if "%" in question:
        if re.search(r"\b(?:cut|reduce|less|lower|trim|decrease)\b", question):
            return "what_if"
        return "share"
    for pattern, aim in (
        (r"compare|compared|change|changed|trend|vs|versus|difference|more than|less than|increase|higher|lower|go up|go down|risen|dropped", "compare"),
        (r"daily|per day|each day|average", "daily_average"),
        (r"share|percentage|proportion|portion|fraction", "share"),
        (r"most|largest|biggest|highest|top", "find_largest"),
        (r"reduce|cut|trim|save more|spend less|save money|saving money", "reduce"),
        (r"breakdown|break down|by merchant|by category|where|split", "break_down"),
        (r"on track|behind|progress|over budget|under budget", "check_progress"),
        (r"prioritize|focus|first|start", "prioritize"),
        (r"afford|room|left|available", "estimate_room"),
        (r"why|explain|understand", "explain"),
    ):
        if re.search(r"\b(?:" + pattern + r")\b", question):
            return aim
    return "summarize"


def _resolve(question: str, history: list[str]) -> tuple[str, dict, str]:
    # Only inherit missing parts. A new merchant, currency, or time window
    # overrides the previous filter. A new standalone question starts fresh.
    intent, args, _ = offline_request(question)
    context = question
    if _FOLLOW.match(question):
        for past in history:
            previous = past.strip().lower()
            old_intent, old_args, _ = offline_request(previous)
            if intent == "help" and old_intent != "help":
                intent = old_intent
                for key in ("merchant", "by_merchant", "search_labels", "question"):
                    args[key] = old_args[key]
            if not _CURRENCY.search(context):
                args["currency"] = old_args["currency"]
            if not (_PERIOD.search(context) or _MONTH.search(context)):
                for key in ("days", "end", "period"):
                    args[key] = old_args[key]
            context += " " + previous
            if not _FOLLOW.match(previous):
                break
    if intent == "help":
        if re.search(r"\b(?:saving|savings|save|afford|cash|surplus|keep|brought in)\b", context):
            intent = "cash_flow"
        elif re.search(r"\b(?:expenses?|purchases?|outflows?|outgoings?|cut back|money going|costs?|overspending)\b", context):
            intent = "spending"
        elif re.search(r"\b(?:categories|category)\b", question):
            intent = "spending"
    # Use explicit month names when no more specific relative window came first.
    month = _MONTH.search(context)
    period = _PERIOD.search(context)
    explicit_month = month and (month[1] != "may" or re.search(r"\b(?:in|during|for) may\b|\bmay 20\d\d\b", context))
    if explicit_month and (not period or month.start() < period.start()):
        index = list(calendar.month_name).index(month[1].title())
        year = int(month[2]) if month[2] else date.today().year - int(index > date.today().month)
        start = date(year, index, 1)
        if start > date.today():
            raise failure("AI_NEEDS_DETAIL", 422)
        args["end"] = min(date.today(), start.replace(day=calendar.monthrange(year, index)[1]))
        args["days"] = args["end"].day
        args["period"] = "named month"
    elif period and (parts := re.fullmatch(r"(?:last|past) (\d+) (days?|weeks?|months?|years?)", period[0])):
        count = int(parts[1]) if len(parts[1]) <= 3 else 0
        days = count * {"day": 1, "week": 7, "month": 30, "year": 365}[parts[2].rstrip("s")]
        if not 1 <= days <= 366:
            raise failure("AI_NEEDS_DETAIL", 422)
        args.update(days=days, end=date.today(), period="")
    week = re.search(r"\b(weekend|weekday)s?\b", context)
    if week:
        args["day_group"] = week[1] + "s"
        # "Spending on weekends" describes a time filter, not a merchant
        # containing the word weekends.
        if args["search_labels"] and re.search(
            r"\b(?:spending|spent|spend|paid)\s+on (?:the )?week(?:end|day)s?\b", args["question"]
        ):
            intent = "spending"
            args.update(by_merchant=False, search_labels=False)
    return intent, args, context


def _window(args: dict) -> str:
    end = args["end"]
    start = end - timedelta(days=args["days"] - 1)
    label = start.isoformat() if start == end else f"{start.isoformat()} to {end.isoformat()}"
    return f"{label} ({args['day_group']} only)" if args.get("day_group") else label


def _earlier(args: dict) -> dict:
    end = args["end"] - timedelta(days=args["days"])
    days = args["days"]
    if args["period"] in {"named month", "this month", "last month"}:
        days = end.day
    elif args["period"] in {"this year", "last year"}:
        days = end.timetuple().tm_yday
    elif args["period"] in {"this week", "last week"}:
        days = 7
    return {**args, "end": end, "days": days}


def _totals(rows: list[dict], key: str) -> Decimal:
    return sum((Decimal(row[key]) for row in rows), Decimal(0))


def _comparison_windows(q: str, args: dict) -> tuple[dict, dict]:
    # Handle either word order. The later period is always the primary subject.
    periods = sorted([*_PERIOD.finditer(q), *_MONTH.finditer(q)], key=lambda m: m.start())
    if len(periods) == 2:
        windows = []
        for period in periods:
            _, parsed, _ = _resolve("spending in " + period[0], [])
            windows.append({**args, **{key: parsed[key] for key in ("period", "days", "end")}})
        later, earlier = sorted(windows, key=lambda a: a["end"], reverse=True)
        return later, earlier
    if len(periods) > 2:
        raise failure("AI_NEEDS_DETAIL", 422)
    if periods and re.search(r"\b(?:vs\.?|versus|to|than|with|since)\s+(?:last (?:week|month|year)|yesterday)\b", q):
        now = periods[0][0].replace("last", "this").replace("yesterday", "today")
        _, parsed, _ = _resolve("spending " + now, [])
        return {**args, **{key: parsed[key] for key in ("period", "days", "end")}}, args
    return args, _earlier(args)


async def _paired_spending(
    db: AsyncSession, household_id: uuid.UUID, q: str, args: dict
) -> Evidence | None:
    # "Compare X and Y" and "X vs Y". Never compare a named merchant to
    # itself through a category or use another time window for just one side.
    clean = _PERIOD.sub("", _MONTH.sub("", q))
    parts = re.split(r"\b(?:vs\.?|versus|compared (?:to|with)|more than|less than)\b", clean, maxsplit=1)
    if len(parts) == 1 and "compare" in clean:
        parts = re.split(r"\b(?:and|with|to)\b", clean.split("compare", 1)[1], maxsplit=1)
    if len(parts) != 2 or not all(part.strip(" ?.!,") for part in parts):
        return None
    selected = [offline_request("spending on " + part.strip()) for part in parts]
    if not any(intent in _CATEGORIES or a.get("merchant") for intent, a, _ in selected):
        return None
    signals: list[Finding] = []
    items = []
    for i, (intent, filters, _) in enumerate(selected):
        other = selected[1 - i][1]
        options = {**args, **{k: filters[k] for k in ("merchant", "search_labels", "question", "by_merchant")}}
        if intent in _CATEGORIES and other["merchant"]:
            options["exclude_merchant"] = other["merchant"]
            signals.append("category_excludes_merchant")
        raw = await run_tool(db, household_id, "get_spending_summary", options)
        data = {"get_spending_summary": json.loads(raw)}
        label, _ = select_spending(intent, options, data)
        if not label or label == "matching merchant":
            raise failure("AI_NEEDS_DETAIL", 422)
        if "exclude_merchant" in options:
            label = "other " + label
        items.append((label, _totals(data["get_spending_summary"], "amount")))
    (first, a), (second, b) = items
    if a == b == 0:
        raise failure("AI_NO_DATA", 422)
    if first == second:
        raise failure("AI_NEEDS_DETAIL", 422)
    signals.append("first_higher" if a > b else "first_lower" if a < b else "equal")
    facts: dict[Fact, str] = {
        "PERIOD": _window(args), "SUBJECT": first, "OTHER_SUBJECT": second,
        "SPENT": _money(a, args["currency"]), "OTHER_SPENT": _money(b, args["currency"]),
        "DIFFERENCE": _money(abs(a - b), args["currency"]),
    }
    return _result("spending", "compare", facts, list(facts), signals)


async def evidence_for(
    db: AsyncSession, household_id: uuid.UUID, question: str, history: list[str]
) -> Evidence:
    q = question.strip().lower()
    for topic, pattern in _EDUCATION.items():
        if re.search(pattern, q) and not re.search(r"\b(?:spent|spending|income|balance|goals?)\b", q):
            return _result(topic, "learn", {}, [], [])
    intent, args, context = _resolve(q, history)
    aim = _aim(q)
    currency = args["currency"]
    facts: dict[Fact, str] = {}
    required: list[Fact] = []
    signals: list[Finding] = []

    async def rows(tool: str, options: dict | None = None) -> Any:
        return json.loads(await run_tool(db, household_id, tool, options or args))

    def money(amount: Decimal) -> str:
        return _money(amount, currency)

    if len(set(_CURRENCY.findall(q))) > 1:
        # No FX conversion is available. Never compare mixed currencies.
        raise failure("AI_NEEDS_DETAIL", 422)
    if intent == "help" and aim == "compare" and (_PERIOD.search(q) or _MONTH.search(q) or args.get("day_group")):
        intent = "spending"
    if intent == "help":
        raise failure("AI_NEEDS_DETAIL", 422)

    if intent in {"budget", "goals", "net_worth"} and (
        args["period"] not in {"", "today", "this month"} or aim == "compare"
    ):
        # These tools return a current snapshot, never a historical series.
        raise failure("AI_NEEDS_DETAIL", 422)

    if intent == "budget":
        targets = (await rows("get_budget_status"))["categories"]
        category = next((key for key, words in _CATEGORIES.items()
                         if any(re.search(r"\b" + w, q) for w in words)), None)
        if category:
            targets = [r for r in targets if any(w in r["name"].lower() for w in _CATEGORIES[category])]
            facts["SUBJECT"] = category
            required.append("SUBJECT")
        if not targets:
            raise failure("AI_NO_DATA", 422)
        left = _totals(targets, "remaining")
        remaining: Fact = "REMAINING" if left >= 0 else "OVERAGE"
        facts.update(TARGET=money(_totals(targets, "target")), SPENT=money(_totals(targets, "spent")))
        facts[remaining] = money(abs(left))
        over = sorted((r for r in targets if Decimal(r["remaining"]) < 0), key=lambda r: Decimal(r["remaining"]))
        signals.append("over_target" if over else "within_targets")
        if over:
            facts["BREAKDOWN"] = ", ".join(f"{r['name']} ({money(-Decimal(r['remaining']))} over)" for r in over[:5])
            required.append("BREAKDOWN")
        return _result("budget", aim, facts, required + ["TARGET", "SPENT", remaining], signals)

    if intent == "goals":
        goals = await rows("get_goal_progress")
        if _CURRENCY.search(context):
            goals = [g for g in goals if g["currency"] == currency]
        matches = [g for g in goals if g["name"].lower() in q]
        selected = matches or goals
        if not selected:
            raise failure("AI_NO_DATA", 422)

        def remaining(g: dict) -> Decimal:
            return Decimal(g["target"]) - Decimal(g["current"])

        signals.append("goals_open" if any(remaining(g) > 0 for g in selected) else "goals_met")
        facts["GOALS"] = ", ".join(
            f"{g['name']} ({_money(g['current'], g['currency'])} of {_money(g['target'], g['currency'])}, "
            f"{_money(max(remaining(g), Decimal(0)), g['currency'])} left)" for g in selected[:8]
        )
        return _result("goals", aim, facts, ["GOALS"], signals)

    if intent == "net_worth":
        balances = await rows("get_net_worth")
        totals = balances["totals"]
        if _CURRENCY.search(context):
            totals = {k: v for k, v in totals.items() if k == currency}
        if not totals:
            raise failure("AI_NO_DATA", 422)
        facts["BALANCES"] = ", ".join(_money(v, k) for k, v in totals.items())
        if any(v is None for v in totals.values()):
            signals.append("partial")
        accounts = [a for a in balances["accounts"] if a["currency"] in totals]
        if accounts and re.search(r"\b(?:accounts?|breakdown|each|individual)\b", q):
            facts["ACCOUNTS"] = ", ".join(
                f"{a['display_name']} ({_money(a['balance'], a['currency'])})" for a in accounts[:8]
            )
            required.append("ACCOUNTS")
        return _result("balances", aim, facts, ["BALANCES", *required], signals)

    day_comparison = aim == "compare" and "weekend" in q and "weekday" in q
    if aim == "compare" and not day_comparison and intent not in {"cash_flow", "overview"}:
        paired = await _paired_spending(db, household_id, q, args)
        if paired:
            return paired
    earlier = None
    if aim == "compare" and not day_comparison:
        args, earlier = _comparison_windows(q, args)
    elif day_comparison and intent in {"cash_flow", "overview"}:
        raise failure("AI_NEEDS_DETAIL", 422)
    facts["PERIOD"] = _window(args)
    required.append("PERIOD")
    if args.get("day_group") and not day_comparison:
        signals.append(args["day_group"])
    if earlier:
        facts["EARLIER_PERIOD"] = _window(earlier)
        required.append("EARLIER_PERIOD")
        if args["days"] != earlier["days"]:
            signals.append("periods_of_different_lengths")

    def compare(current: Decimal, old: Decimal, key: Fact) -> None:
        facts[key] = money(old)
        facts["DIFFERENCE"] = money(abs(current - old))
        signals.append("higher" if current > old else "lower" if current < old else "unchanged")
        required.extend((key, "DIFFERENCE"))
        if old > 0:
            facts["CHANGE_RATE"] = f"{abs(current - old) / old:.1%}"

    if intent in {"cash_flow", "overview"}:
        cash = await rows("get_cash_summary")
        income, spent = Decimal(cash["income"]), Decimal(cash["spending"])
        net = income - spent
        if not (income or spent) and aim != "compare":
            raise failure("AI_NO_DATA", 422)
        topic = "financial_overview" if intent == "overview" else "cash_flow"
        if re.search(r"\b(?:income|paycheques?|paychecks?|earn\w*)\b", context) and not re.search(
            r"\b(?:spend|spent|spending|saving\w*|saved|left|net|cash ?flow)\b", context
        ):
            topic = "income"
        elif re.search(r"\b(?:save|saved|saving|savings|surplus|left)\b", context):
            topic = "savings"
        facts.update(INCOME=money(income), SPENT=money(spent), NET=money(net))
        required.extend(["INCOME"] if topic == "income" else ["INCOME", "SPENT", "NET"])
        signals.append("surplus" if net > 0 else "deficit" if net < 0 else "even")
        if income:
            facts["SAVINGS_RATE"] = f"{net/income:.1%}"
            if topic == "savings":
                required.append("SAVINGS_RATE")
            elif aim == "share":
                facts["SPENDING_RATE"] = f"{spent/income:.1%}"
                required.append("SPENDING_RATE")
        else:
            signals.append("no_income")
        if aim == "compare":
            previous = await rows("get_cash_summary", earlier)
            old_income, old_spent = Decimal(previous["income"]), Decimal(previous["spending"])
            if not (income or spent or old_income or old_spent):
                raise failure("AI_NO_DATA", 422)
            if topic == "income":
                compare(income, old_income, "EARLIER_INCOME")
            else:
                compare(net, old_income - old_spent, "EARLIER_NET")
        if intent == "overview" and spent:
            groups = await rows("get_spending_summary")
            if groups:
                top = max(groups, key=lambda r: Decimal(r["amount"]))
                facts["LARGEST"] = f"{top['name']} ({money(top['amount'])})"
                required.append("LARGEST")
        return _result(topic, aim, facts, required, signals)

    async def purchases(options: dict) -> tuple[str, list[dict], Decimal]:
        spending = await rows("get_spending_summary", options)
        data = {"get_spending_summary": spending}
        label, _ = select_spending(intent, options, data)
        return label, data["get_spending_summary"], _totals(spending, "amount")

    label, groups, total = await purchases(args)
    spent = _totals(groups, "amount")
    if day_comparison:
        group = args["day_group"]
        other = "weekdays" if group == "weekends" else "weekends"
        prior_label, previous, _ = await purchases({**args, "day_group": other})
        old = _totals(previous, "amount")
        if not spent and not old:
            raise failure("AI_NO_DATA", 422)
        prefix = label if spent else prior_label
        signals.append("first_higher" if spent > old else "first_lower" if spent < old else "equal")
        facts.update(
            PERIOD=_window({**args, "day_group": None}),
            SUBJECT=f"{prefix} {group}".strip(), OTHER_SUBJECT=f"{prefix} {other}".strip(),
            SPENT=money(spent), OTHER_SPENT=money(old), DIFFERENCE=money(abs(spent - old)),
        )
        return _result("spending", aim, facts, list(facts), signals)
    if aim == "compare":
        prior_label, previous, _ = await purchases(earlier)
        old = _totals(previous, "amount")
        if not old and not spent:
            raise failure("AI_NO_DATA", 422)
        if old and not spent:
            label = prior_label
        compare(spent, old, "EARLIER_SPENT")
    elif not spent:
        raise failure("AI_NO_DATA", 422)
    facts["SPENT"] = money(spent)
    required.append("SPENT")
    if label:
        facts["SUBJECT"] = label
        required.append("SUBJECT")
        signals.append("selected_merchant" if args["by_merchant"] else "selected_category")
        if total:
            facts["SHARE"] = f"{spent/total:.1%}"
            if aim == "share":
                required.append("SHARE")
    elif groups:
        ranked = sorted(groups, key=lambda r: Decimal(r["amount"]), reverse=True)
        signals.append("by_merchant" if args["by_merchant"] else "by_category")
        signals.append("concentrated" if Decimal(ranked[0]["amount"]) * 2 > spent else "distributed")
        parts = [f"{r['name']} ({money(r['amount'])}, {Decimal(r['amount'])/spent:.1%})" for r in ranked[:5]]
        facts["LARGEST"] = parts[0]
        facts["BREAKDOWN"] = ", ".join(parts)
        if aim in {"find_largest", "reduce", "prioritize"}:
            required.append("LARGEST")
        if aim in {"share", "break_down"}:
            required.append("BREAKDOWN")
    if aim == "daily_average":
        days = args["days"]
        if args.get("day_group"):
            days = sum(
                ((args["end"] - timedelta(days=d)).weekday() >= 5) == (args["day_group"] == "weekends")
                for d in range(days)
            )
        facts["DAILY"] = money(spent / max(days, 1))
        required.append("DAILY")
    if aim == "what_if":
        rate = re.search(r"(?<![\d.-])(\d{1,3}(?:\.\d{1,2})?)\s*%", q)
        if not rate or not 0 < Decimal(rate[1]) <= 100:
            raise failure("AI_NEEDS_DETAIL", 422)
        freed = quantize_money(spent * Decimal(rate[1]) / 100)
        facts.update(REDUCTION=rate[0], FREED=money(freed), REVISED_SPEND=money(spent - freed))
        required.extend(("REDUCTION", "FREED", "REVISED_SPEND"))
    return _result("spending", aim, facts, required, signals)
