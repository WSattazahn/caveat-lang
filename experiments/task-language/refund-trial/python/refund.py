"""Report the approved refund to its ledger. This example makes no payment."""
from typing import Union

from caveat_lang import Accepted, Rejected
from refund_types import RefundedPayload, Session


def report_refund(session: Session, revision: int, value: float) -> Union[Accepted, Rejected]:
    payload: RefundedPayload = {"revision": revision, "amount": value, "receipt": f"synthetic-{value:g}"}
    return session.dispatch("refunded", payload, agent="payments")
