"""Walking a cursor-paged list."""

from __future__ import annotations

from typing import Any, Callable, Iterator

from ..request import Page


def each_item(fetch: Callable[[str | None], Page]) -> Iterator[Any]:
    """Every item across pages; stops at the last page, or if the API ever
    hands back a cursor it already gave."""
    cursor: str | None = None
    seen: set[str] = set()
    while True:
        page = fetch(cursor)
        yield from page
        cursor = page.next_cursor
        if not cursor or cursor in seen:
            return
        seen.add(cursor)
