# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""The pay period a listing states, as one name."""
from __future__ import annotations

from typing import Any

YEAR = "year"

# USAJOBS's remuneration rate interval codes (`PA`, `PH`, `BW`, ...) and the
# plain words other adapters copy.
_PERIODS = {
    "pa": YEAR, "year": YEAR, "yearly": YEAR, "annual": YEAR, "annually": YEAR,
    "annum": YEAR, "per annum": YEAR,
    "ph": "hour", "hour": "hour", "hourly": "hour",
    "pd": "day", "day": "day", "daily": "day",
    "week": "week", "weekly": "week",
    "bw": "two_weeks", "biweekly": "two_weeks", "bi-weekly": "two_weeks",
    "pm": "month", "month": "month", "monthly": "month",
    "pw": "piece_work",
    "fb": "fee_basis",
    "sy": "school_year",
    "st": "student_stipend",
    "wc": "without_compensation",
}


def pay_period(raw: Any) -> str:
    """The period name for a stored value; empty when none is stated.

    A value that is not known is returned as written (case-folded), so it is
    never taken for yearly pay.
    """
    text = " ".join(str(raw or "").split()).casefold()
    bare = text.removeprefix("per ")
    return _PERIODS.get(bare) or _PERIODS.get(text) or text


def is_yearly_or_unstated(raw: Any) -> bool:
    """Whether the amounts can be compared with a yearly minimum."""
    return pay_period(raw) in ("", YEAR)
