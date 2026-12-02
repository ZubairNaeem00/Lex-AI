"""Similar-case search over the qdrant_legal_db (kanon-2) index.

Retrieval is LLM-free: the query is embedded with the hosted kanon-2 embedder,
Qdrant returns the nearest judgments (dense + BM25-sparse, RRF-fused), and each
judgment's original text is read back verbatim from case_level_chunks.jsonl. Nothing
is summarised or rewritten. The search itself lives in qdrant_retriever.CaseStore,
shared with the legal agent's cases channel; this module keeps the response shape the
chat and slider endpoints already consume.
"""

from __future__ import annotations

import os
import threading
from pathlib import Path
from typing import Any, Dict

import qdrant_retriever

INDEX_DIR = Path(os.getenv("CASES_QDRANT_PATH", str(Path(__file__).parent / "qdrant_legal_db")))
DEFAULT_K = 5
MAX_K = 20

_store: Any = None
_lock = threading.Lock()


class CaseRetrievalError(RuntimeError):
    """The case index or the embedding model could not be used."""


def _case_store() -> Any:
    global _store
    if _store is None:
        with _lock:
            if _store is None:
                if not qdrant_retriever.available()[1]:
                    raise CaseRetrievalError(
                        f"Case index unavailable. Expected Qdrant DB in {INDEX_DIR} "
                        f"and {qdrant_retriever.CASES_CHUNKS.name}."
                    )
                _store = qdrant_retriever.CaseStore()
    return _store


def retrieve_similar_cases(query: str, k: int = DEFAULT_K) -> Dict[str, Any]:
    """Return the k most similar Pakistani court cases, as original full records."""
    text = " ".join(str(query or "").split())
    if not text:
        raise CaseRetrievalError("A search query is required.")
    k = max(1, min(int(k or DEFAULT_K), MAX_K))

    try:
        cases = _case_store().as_case_dicts(text, k)
    except CaseRetrievalError:
        raise
    except Exception as exc:
        raise CaseRetrievalError(f"Case search failed ({type(exc).__name__}: {exc}).") from exc

    return {
        "query": text,
        "k": k,
        "count": len(cases),
        "cases": cases,
        "index": {
            "total_cases": qdrant_retriever.CASES_TOTAL,
            "total_vectors": qdrant_retriever.CASES_TOTAL,
            "model": qdrant_retriever.KANON_MODEL,
        },
    }
