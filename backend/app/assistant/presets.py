"""Reviewed GPT choices for the finite signal vocabulary. No inference or network at runtime."""

from app.core.llm import (
    AdviceChoice, AdviceSignal, CategoryChoice, CategorySignal, ViewChoice, ViewRequest,
)

# More specific requests take priority. Explicit controls always win on the client.
_VIEWS = {
    "comparison": ("bar", "category"),
    "trend": ("line", "month"),
    "share": ("pie", "category"),
    "cashflow": ("sankey", "category"),
    "detail": ("list", "merchant"),
    "plan": ("bar", "category"),
    "income": ("bar", "month"),
    "spending": ("bar", "category"),
}
_GROUPS = {"merchant": "merchant", "category": "category", "monthly": "month", "weekly": "weekday"}
# Each pair is (ordinary purchase, recurring purchase). Unknown records stay unassigned.
_CATEGORIES = {
    "ride": ("transport", "transport"),
    "meal_delivery": ("dining", "dining"),
    "restaurant": ("dining", "dining"),
    "food_market": ("groceries", "groceries"),
    "food": (None, None),
    "retail": ("shopping", "shopping"),
    "streaming": ("entertainment", "subscriptions"),
    "digital": (None, "subscriptions"),
    "transit": ("transport", "transport"),
    "lodging": ("travel", "travel"),
    "utility": ("utilities", "utilities"),
    "unknown": (None, None),
}
_ADVICE = {
    ("cashflow", "surplus"): "reserve",
    ("cashflow", "deficit"): "budget",
    ("cashflow", "even"): "compare",
    ("spending", "majority"): "largest",
    ("spending", "distributed"): "compare",
    ("budget", "over"): "review",
    ("budget", "within"): "compare",
    ("goals", "reached"): "goal",
    ("goals", "incomplete"): "goal",
    ("balances", "partial"): "refresh",
    ("balances", "complete"): "review",
}


class SavedSuggestions:
    async def view(self, request: ViewRequest) -> ViewChoice | None:
        tags = set(request.intent)
        if not tags:
            return None
        chart, default = next((value for key, value in _VIEWS.items() if key in tags), ("pie", "category"))
        group = next((value for key, value in _GROUPS.items() if key in tags), default)
        return ViewChoice(chart=chart, group=group)

    async def category(self, signal: CategorySignal) -> CategoryChoice:
        return CategoryChoice(category=_CATEGORIES[signal.kind][int(signal.recurring)])

    async def advice(self, signal: AdviceSignal) -> AdviceChoice | None:
        state = signal.cash_flow or signal.concentration or signal.target or signal.balances
        action = _ADVICE.get((signal.topic, state))
        return AdviceChoice(action=action) if action else None
