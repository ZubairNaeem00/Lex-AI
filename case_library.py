"""Fast, metadata-only index and record access for the case library JSONL."""

from __future__ import annotations

import json
import mmap
import threading
from typing import Any, Dict, List, Optional

from qdrant_retriever import CASES_CHUNKS

_lock = threading.Lock()
_records: Optional[List[Dict[str, Any]]] = None
_by_id: Optional[Dict[str, Dict[str, Any]]] = None
_offsets: Optional[Dict[str, tuple[int, int]]] = None
_TEXT_MARKERS = (b',"text_to_embed":', b', "text_to_embed":',
                 b',"full_description":', b', "full_description":')


def _load() -> None:
    global _records, _by_id, _offsets
    if _records is not None:
        return
    with _lock:
        if _records is not None:
            return
        if not CASES_CHUNKS.is_file():
            raise FileNotFoundError(f"Case library file not found: {CASES_CHUNKS}")
        records: List[Dict[str, Any]] = []
        by_id: Dict[str, Dict[str, Any]] = {}
        offsets: Dict[str, tuple[int, int]] = {}
        position = 0
        with CASES_CHUNKS.open("rb") as handle:
            with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as data:
                size = len(data)
                while position < size:
                    line_end = data.find(b"\n", position)
                    if line_end < 0:
                        line_end = size
                        next_position = size
                    else:
                        next_position = line_end + 1
                    marker_positions = [
                        found for marker in _TEXT_MARKERS
                        if (found := data.find(marker, position, line_end)) >= 0
                    ]
                    metadata_end = min(marker_positions) if marker_positions else line_end
                    metadata = data[position:metadata_end].rstrip().rstrip(b",")
                    if marker_positions:
                        metadata += b"}"
                    try:
                        source = json.loads(metadata)
                        judgment_id = str(source.get("judgment_id") or "")
                        year_value = source.get("year")
                        year_value = int(year_value) if year_value is not None else None
                    except (json.JSONDecodeError, UnicodeDecodeError, TypeError, ValueError):
                        position = next_position
                        continue
                    if not judgment_id:
                        position = next_position
                        continue
                    row = {
                        "judgment_id": judgment_id,
                        "citation": str(source.get("citation") or ""),
                        "court": str(source.get("court") or ""),
                        "journal": str(source.get("journal") or ""),
                        "category": str(source.get("category") or ""),
                        "case_name": str(source.get("case_name") or ""),
                        "year": year_value,
                    }
                    records.append(row)
                    by_id[judgment_id] = row
                    offsets[judgment_id] = (position, next_position - position)
                    position = next_position
        _records, _by_id, _offsets = records, by_id, offsets


def facets() -> Dict[str, Any]:
    _load()
    rows = _records or []
    return {
        "total": len(rows),
        "courts": sorted({r["court"] for r in rows if r["court"]}, key=str.casefold),
        "journals": sorted({r["journal"] for r in rows if r["journal"]}, key=str.casefold),
        "categories": sorted({r["category"] for r in rows if r["category"]}, key=str.casefold),
    }


def search(*, query: str = "", court: str = "", year: Optional[int] = None,
           journal: str = "", category: str = "", page: int = 1,
           page_size: int = 10) -> Dict[str, Any]:
    _load()
    needle = " ".join(query.casefold().split())
    start = (page - 1) * page_size
    items = []
    total = 0
    for row in _records or []:
        if court and row["court"].casefold() != court.casefold():
            continue
        if journal and row["journal"].casefold() != journal.casefold():
            continue
        if category and row["category"].casefold() != category.casefold():
            continue
        if year is not None and row["year"] != year:
            continue
        if needle and needle not in f"{row['citation']} {row['case_name']}".casefold():
            continue
        if total >= start and len(items) < page_size:
            items.append(row)
        total += 1
    return {"items": items, "total": total,
            "page": page, "page_size": page_size}


def get_case(judgment_id: str) -> Optional[Dict[str, Any]]:
    _load()
    meta = (_by_id or {}).get(str(judgment_id))
    if meta is None:
        return None
    span = (_offsets or {}).get(str(judgment_id))
    if span is None:
        return None
    with CASES_CHUNKS.open("rb") as handle:
        handle.seek(span[0])
        raw = handle.read(span[1])
    try:
        record = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    return {**meta, "full_description": str(record.get("full_description") or
                                               record.get("text_to_embed") or "")}
