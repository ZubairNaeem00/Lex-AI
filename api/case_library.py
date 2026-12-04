"""Read-only browsing API for the Pakistani case-law corpus."""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, HTTPException, Query

import case_library

router = APIRouter(prefix="/api/case-library", tags=["case library"])


@router.get("/filters")
def library_filters():
    return case_library.facets()


@router.get("")
def search_cases(
    q: str = Query(default="", max_length=300),
    court: str = Query(default="", max_length=200),
    year: Optional[int] = Query(default=None, ge=2000, le=2026),
    journal: str = Query(default="", max_length=100),
    category: str = Query(default="", max_length=100),
    page: int = Query(default=1, ge=1, le=100000),
    page_size: int = Query(default=10, ge=1, le=100),
):
    return case_library.search(query=q, court=court, year=year, journal=journal,
                                category=category,
                                page=page, page_size=page_size)


@router.get("/{judgment_id}")
def read_case(judgment_id: str):
    record = case_library.get_case(judgment_id)
    if record is None:
        raise HTTPException(status_code=404, detail="Case not found.")
    return record
