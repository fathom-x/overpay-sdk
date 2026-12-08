"""The marketplace's money precision.

Every ``*_cents`` field is a decimal with 4 places ($0.000001, one USDC base
unit). Amounts arrive as JSON numbers, whole when whole and fractions
otherwise (``9990.8444``), and must never be read as integers: a balance with
a sub-cent charge on it would break. The client reads every JSON number with
a fraction as :class:`decimal.Decimal`, so a fraction is never rounded by a
float; :func:`parse` turns any amount into Decimal cents.
"""

from __future__ import annotations

import re
from decimal import ROUND_CEILING, ROUND_HALF_UP, Decimal

CENTS_SCALE = 4
_QUANTUM = Decimal(1).scaleb(-CENTS_SCALE)
_NUMBER = re.compile(r"\s*-?\d+(\.\d+)?\s*\Z")


def parse(value: object) -> Decimal | None:
    """A cents amount as Decimal, rounded half up to 4 places. ``None`` stays ``None``."""
    if value is None:
        return None
    if isinstance(value, bool):
        raise TypeError(f"not a money amount: {value!r}")
    if isinstance(value, Decimal):
        decimal = value
    elif isinstance(value, int):
        decimal = Decimal(value)
    elif isinstance(value, float):
        decimal = Decimal(repr(value))
    elif isinstance(value, str):
        if not _NUMBER.match(value):
            raise ValueError(f"not a number: {value!r}")
        decimal = Decimal(value.strip())
    else:
        raise TypeError(f"not a money amount: {value!r}")
    return decimal.quantize(_QUANTUM, rounding=ROUND_HALF_UP)


def ceil_cents(value: object) -> Decimal:
    """A charge rounded *up* to the marketplace's precision."""
    return Decimal(str(value)).quantize(_QUANTUM, rounding=ROUND_CEILING)


def whole_cents(value: object) -> int:
    """A buyer authorization is whole cents: the amount rounded up to a cent."""
    return int(Decimal(str(value)).to_integral_value(rounding=ROUND_CEILING))


def json_cents(value: object) -> int | float | None:
    """A cents amount as a JSON number: an int when whole, a float otherwise."""
    if value is None:
        return None
    decimal = Decimal(str(value))
    return int(decimal) if decimal == decimal.to_integral_value() else float(decimal)


def format_usd(cents: object) -> str:
    """Cents as dollars for display: ``$12.34``, ``$1,234.56``, or ``$0.000756`` for a sub-cent amount."""
    if cents is None:
        return "$0.00"
    dollars = (Decimal(str(cents)) / 100).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
    sign = "-" if dollars < 0 else ""
    whole, _, frac = f"{abs(dollars):f}".partition(".")
    frac = frac.rstrip("0").ljust(2, "0")
    return f"{sign}${int(whole):,}.{frac}"
