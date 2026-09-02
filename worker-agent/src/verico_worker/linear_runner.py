from __future__ import annotations

import json
import re
from decimal import Decimal, InvalidOperation, localcontext


RUNNER_VERSION = "verico-linear-runner/1.0.0"
DECIMAL_PATTERN = re.compile(r"^-?(?:0|[1-9]\d{0,12})(?:\.\d{1,12})?$")
MAX_ABSOLUTE_VALUE = Decimal("1000000000000")


def train_linear_regression(input_jsonl: str) -> tuple[str, dict[str, int | str]]:
    rows = [json.loads(line) for line in input_jsonl.strip().splitlines()]
    if len(rows) < 2 or len(rows) > 100_000:
        raise ValueError("Linear regression requires 2-100000 samples")
    identifiers: set[str] = set()
    points: list[tuple[Decimal, Decimal]] = []
    for index, row in enumerate(rows):
        if not isinstance(row, dict) or set(row) != {"id", "x", "y"}:
            raise ValueError(f"Linear input row {index + 1} must contain exactly id, x, and y")
        identifier = row["id"]
        if not isinstance(identifier, str) or not identifier or identifier in identifiers:
            raise ValueError("Linear input IDs must be unique non-empty strings")
        identifiers.add(identifier)
        if not isinstance(row["x"], str) or not isinstance(row["y"], str):
            raise ValueError("Linear x and y values must be finite decimal strings")
        if not DECIMAL_PATTERN.fullmatch(row["x"]) or not DECIMAL_PATTERN.fullmatch(row["y"]):
            raise ValueError("Linear x and y values must use bounded fixed-point decimal strings")
        try:
            x = Decimal(row["x"])
            y = Decimal(row["y"])
        except (InvalidOperation, ValueError) as error:
            raise ValueError("Linear x and y values must be finite decimal numbers") from error
        if not x.is_finite() or not y.is_finite():
            raise ValueError("Linear x and y values must be finite decimal numbers")
        if abs(x) > MAX_ABSOLUTE_VALUE or abs(y) > MAX_ABSOLUTE_VALUE:
            raise ValueError("Linear x and y values exceed the supported range")
        points.append((x, y))

    with localcontext() as context:
        context.prec = 50
        count = Decimal(len(points))
        mean_x = sum((x for x, _ in points), Decimal(0)) / count
        mean_y = sum((y for _, y in points), Decimal(0)) / count
        denominator = sum(((x - mean_x) ** 2 for x, _ in points), Decimal(0))
        if denominator == 0:
            raise ValueError("Linear regression requires at least two distinct x values")
        slope = sum(((x - mean_x) * (y - mean_y) for x, y in points), Decimal(0)) / denominator
        intercept = mean_y - slope * mean_x
        mse = sum(((y - (slope * x + intercept)) ** 2 for x, y in points), Decimal(0)) / count

    result = {
        "id": "linear-model",
        "intercept": _decimal_text(intercept),
        "mse": _decimal_text(mse),
        "samples": len(points),
        "slope": _decimal_text(slope),
    }
    return json.dumps(result, sort_keys=True, separators=(",", ":")) + "\n", {
        "samples": len(points), "runner_version": RUNNER_VERSION,
    }


def _decimal_text(value: Decimal) -> str:
    text = format(value.quantize(Decimal("0.000000000001")), "f").rstrip("0").rstrip(".")
    return text if text and text != "-0" else "0"
