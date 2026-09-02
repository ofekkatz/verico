from __future__ import annotations

import hashlib
from typing import Any

from .keys import canonical_json
from .models import MerklePathItem, TraceLeaf, TraceOpening


def domain_hash(domain: str, value: str) -> str:
    return hashlib.sha256(f"{domain}\0{value}".encode("utf-8")).hexdigest()


def hash_trace_leaf(leaf: TraceLeaf) -> str:
    return domain_hash("pomc-trace-leaf-v1", canonical_json(leaf.model_dump()))


def merkle_root(leaves: list[TraceLeaf]) -> str:
    levels = _levels(leaves)
    return levels[-1][0]


def merkle_openings(leaves: list[TraceLeaf]) -> list[TraceOpening]:
    levels = _levels(leaves)
    openings: list[TraceOpening] = []
    for leaf_index, leaf in enumerate(leaves):
        position = leaf_index
        path: list[MerklePathItem] = []
        for level in levels[:-1]:
            if position % 2 == 0:
                sibling_index = position + 1 if position + 1 < len(level) else position
                path.append(MerklePathItem(position="right", hash=level[sibling_index]))
            else:
                path.append(MerklePathItem(position="left", hash=level[position - 1]))
            position //= 2
        openings.append(TraceOpening(leaf=leaf, path=path))
    return openings


def verify_opening(opening: TraceOpening, expected_root: str) -> bool:
    """Local self-check; the control plane independently performs the same check."""
    current = hash_trace_leaf(opening.leaf)
    for item in opening.path:
        current = domain_hash(
            "pomc-merkle-node-v1",
            f"{item.hash}{current}" if item.position == "left" else f"{current}{item.hash}",
        )
    return current == expected_root


def mock_state_hash(kind: str, value: dict[str, str]) -> str:
    if kind not in {"input", "output"}:
        raise ValueError("Mock state kind is unsupported")
    return domain_hash(f"verico-mock-{kind}-v1", canonical_json(value))


def _levels(leaves: list[TraceLeaf]) -> list[list[str]]:
    if not leaves:
        raise ValueError("A trace must contain at least one leaf")
    levels = [[hash_trace_leaf(leaf) for leaf in leaves]]
    while len(levels[-1]) > 1:
        current = levels[-1]
        next_level: list[str] = []
        for index in range(0, len(current), 2):
            left = current[index]
            right = current[index + 1] if index + 1 < len(current) else left
            next_level.append(domain_hash("pomc-merkle-node-v1", f"{left}{right}"))
        levels.append(next_level)
    return levels


def strict_dict(value: Any, expected: set[str], name: str) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != expected:
        raise ValueError(f"{name} must contain exactly: {', '.join(sorted(expected))}")
    return value
