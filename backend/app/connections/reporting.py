"""Common scope for household cash-flow, budget and planning queries."""

import uuid
from datetime import date

from sqlalchemy import and_

from app.connections.models import BankConnection, Transaction


def cash_scope(household_id: uuid.UUID, currency: str, start: date):
    # A stock purchase isn't household spending and a sale isn't a paycheque.
    # Brokerage activity remains available in the transaction register.
    return and_(
        BankConnection.household_id == household_id,
        BankConnection.provider != "snaptrade",
        Transaction.currency == currency,
        Transaction.date.between(start, date.today()),
    )
