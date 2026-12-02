"""Qdrant + kanon-2 (Isaacus) retrieval for the legal agent and similar-case tool.

This replaces the local FAISS + Qwen path. The documents are already embedded with
the hosted kanon-2 embedder and stored in two Qdrant collections:

- pakistani_statutes: 1792-dim dense only. Hybrid = Qdrant dense + rank_bm25 over
  the statutes chunk JSON, fused with Reciprocal Rank Fusion (mirrors the example).
- pakistan_law_cases: 1024-dim dense + fastembed "Qdrant/bm25" sparse. Hybrid =
  Qdrant dense + sparse, RRF. The judgment text is not in the payload, so each hit's
  full_description is joined back from case_level_chunks.jsonl via a byte-offset index.

Each store exposes similarity_search_with_score(query, k) -> [(Document, distance)].
Qdrant returns cosine similarity (higher is better); we convert to the squared-L2
distance the rest of the pipeline already gates on (for unit vectors, d = 2*(1-cos)),
so RELEVANCE_SCORE_FLOOR, WEB_TRIGGER_DISTANCE, dedupe and margins keep working.

Qdrant local mode is single-writer and slow to open the 107k collection, so one client
per DB is created lazily and every call is serialised behind a single re-entrant lock.
"""

from __future__ import annotations

import json
import os
import re
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

BASE_DIR = Path(__file__).resolve().parent

KANON_MODEL = os.getenv("KANON_EMBED_MODEL", "kanon-2-embedder")

STATUTES_DB = Path(os.getenv("STATUTES_QDRANT_PATH", str(BASE_DIR / "qdrant_statutes_db")))
STATUTES_COLLECTION = os.getenv("STATUTES_COLLECTION", "pakistani_statutes")
STATUTES_DIM = int(os.getenv("STATUTES_DIM", "1792"))
STATUTES_CHUNKS = Path(
    os.getenv("STATUTES_CHUNKS_PATH", str(BASE_DIR / "Processed_Statutes" / "pakistani_statutes_chunks_clean.json"))
)

LEGAL_DB = Path(os.getenv("CASES_QDRANT_PATH", str(BASE_DIR / "qdrant_legal_db")))
CASES_COLLECTION = os.getenv("CASES_COLLECTION", "pakistan_law_cases")
CASES_DIM = int(os.getenv("CASES_DIM", "1024"))
CASES_CHUNKS = Path(os.getenv("CASES_CHUNKS_PATH", str(BASE_DIR / "case_level_chunks.jsonl")))
CASES_TOTAL = int(os.getenv("CASES_TOTAL", "107300"))

RRF_K = int(os.getenv("QDRANT_RRF_K", "60"))
SEMANTIC_WEIGHT = float(os.getenv("QDRANT_SEMANTIC_WEIGHT", "0.6"))
KEYWORD_WEIGHT = float(os.getenv("QDRANT_KEYWORD_WEIGHT", "0.4"))
CANDIDATE_FLOOR = 30
# The fastembed sparse leg doubles the per-query scans over the 107k collection and
# pulls a model download on cold start, so the case channel is dense-only by default
# for latency. Re-enable with CASES_USE_SPARSE=1 when benchmarking case hybrid recall.
CASES_USE_SPARSE = os.getenv("CASES_USE_SPARSE", "0") == "1"
CASES_CANDIDATE_MULT = int(os.getenv("CASES_CANDIDATE_MULT", "2"))
CASES_CANDIDATE_FLOOR = int(os.getenv("CASES_CANDIDATE_FLOOR", "20"))

_qlock = threading.RLock()          # serialises all Qdrant local-mode calls
_clients: Dict[str, Any] = {}
_isaacus: Any = None
_emb_lock = threading.Lock()
_emb_cache: Dict[Tuple[str, int], np.ndarray] = {}

_WORD = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_YEAR = re.compile(r"(19|20)\d{2}")
_JID = re.compile(rb'"judgment_id"\s*:\s*"?([0-9A-Za-z_\-]+)"?')


def _tokenize(text: str) -> List[str]:
    return _WORD.findall((text or "").lower())


def _cos_to_distance(cos: float) -> float:
    # Unit vectors: squared L2 distance = 2 * (1 - cosine). Lower is closer.
    return float(max(0.0, 2.0 * (1.0 - float(cos))))


def _missing_key() -> bool:
    return not os.getenv("ISAACUS_API_KEY")


_proxy_fixed = False


def _fix_proxy_env() -> None:
    # httpx (used by the Isaacus SDK) parses NO_PROXY entries and raises
    # InvalidURL on bracketed IPv6 or CIDR tokens, e.g. "[::1]" -> port ":1]".
    # Some shells set NO_PROXY=localhost,...,127.0.0.0/8,[::1],::1. Drop only
    # the tokens httpx cannot parse; keep the loopback bypasses. Runs once.
    global _proxy_fixed
    if _proxy_fixed:
        return
    for var in ("NO_PROXY", "no_proxy"):
        raw = os.environ.get(var)
        if not raw:
            continue
        keep = [
            p.strip()
            for p in raw.split(",")
            if p.strip() and not any(c in p for c in "[]/")
        ]
        os.environ[var] = ",".join(keep)
    _proxy_fixed = True


def _isaacus_client() -> Any:
    global _isaacus
    if _isaacus is None:
        if _missing_key():
            raise RuntimeError("ISAACUS_API_KEY is missing. Add it to .env and restart the server.")
        _fix_proxy_env()
        from isaacus import Isaacus

        _isaacus = Isaacus(api_key=os.environ["ISAACUS_API_KEY"])
    return _isaacus


def embed_query(text: str, dim: int) -> np.ndarray:
    """Embed a query with kanon-2, then truncate/pad to the collection dim and unit-normalise."""
    key = (text, dim)
    with _emb_lock:
        hit = _emb_cache.get(key)
    if hit is not None:
        return hit
    client = _isaacus_client()
    resp = client.embeddings.create(model=KANON_MODEL, texts=[text], task="retrieval/query")
    vec = np.asarray(resp.embeddings[0].embedding, dtype=np.float32)
    if vec.size > dim:
        vec = vec[:dim]
    elif vec.size < dim:
        padded = np.zeros(dim, dtype=np.float32)
        padded[: vec.size] = vec
        vec = padded
    norm = float(np.linalg.norm(vec))
    if norm > 0:
        vec = vec / norm
    with _emb_lock:
        if len(_emb_cache) >= 4096:
            _emb_cache.clear()
        _emb_cache[key] = vec
    return vec


def _qdrant(path: Path) -> Any:
    with _qlock:
        client = _clients.get(str(path))
        if client is None:
            from qdrant_client import QdrantClient

            client = QdrantClient(path=str(path))
            _clients[str(path)] = client
            print(f"[Qdrant] opened '{path.name}'", flush=True)
        return client


def _fuse(sem_ids: List[str], kw_ids: List[str]) -> List[Tuple[str, float]]:
    scores: Dict[str, float] = {}
    for rank, cid in enumerate(sem_ids, start=1):
        scores[cid] = scores.get(cid, 0.0) + SEMANTIC_WEIGHT / (RRF_K + rank)
    for rank, cid in enumerate(kw_ids, start=1):
        scores[cid] = scores.get(cid, 0.0) + KEYWORD_WEIGHT / (RRF_K + rank)
    return sorted(scores.items(), key=lambda item: item[1], reverse=True)


def _year_from(text: str) -> str:
    m = _YEAR.search(text or "")
    return m.group(0) if m else ""


class StatuteStore:
    """Law channel: Qdrant dense (1792) + rank_bm25 over the statutes chunk JSON."""

    _qdrant_native = True

    def __init__(self) -> None:
        self._loaded = False
        self._load_lock = threading.Lock()
        self.chunks: List[Dict[str, Any]] = []
        self.ids: List[str] = []
        self.by_id: Dict[str, int] = {}
        self.bm25: Any = None
        self.ntotal = 0

    def _load(self) -> None:
        if self._loaded:
            return
        with self._load_lock:
            if self._loaded:
                return
            if not STATUTES_CHUNKS.exists():
                raise FileNotFoundError(f"Statute chunks not found: {STATUTES_CHUNKS}")
            self.chunks = json.loads(STATUTES_CHUNKS.read_text(encoding="utf-8"))
            self.ids = [str(c.get("chunk_id")) for c in self.chunks]
            self.by_id = {cid: i for i, cid in enumerate(self.ids)}
            self.ntotal = len(self.chunks)
            try:
                from rank_bm25 import BM25Okapi

                self.bm25 = BM25Okapi([_tokenize(c.get("text")) for c in self.chunks])
            except Exception as exc:
                print(f"[Qdrant] statute BM25 unavailable ({exc}); dense only.", flush=True)
                self.bm25 = None
            print(f"[Qdrant] statutes ready ({self.ntotal:,} sections).", flush=True)
            self._loaded = True

    @staticmethod
    def _meta(chunk: Dict[str, Any], chunk_id: str) -> Dict[str, Any]:
        act_name = str(chunk.get("act_name") or "").strip()
        section = str(chunk.get("section") or "").strip()
        return {
            "_retriever_kind": "law",
            "type": "statute",
            "act_name": act_name,
            "citation": "",
            "section_number": section,
            "section": str(chunk.get("title") or "").strip(),
            "title": str(chunk.get("title") or "").strip(),
            "source": str(chunk.get("source_file") or "").strip(),
            "page_label": section,
            "year": _year_from(act_name),
            "statute_kind": str(chunk.get("domain") or "").strip(),
            "act_id": str(chunk.get("act_id") or "").strip(),
            "chunk_id": chunk_id,
        }

    def similarity_search_with_score(self, query: str, k: int) -> List[Tuple[Any, float]]:
        from langchain_core.documents import Document

        self._load()
        k = max(1, int(k))
        cand = max(k * 4, CANDIDATE_FLOOR)
        qvec = embed_query(query, STATUTES_DIM)

        cos_by_id: Dict[str, float] = {}
        client = _qdrant(STATUTES_DB)
        with _qlock:
            dense = client.query_points(
                collection_name=STATUTES_COLLECTION,
                query=qvec.tolist(),
                limit=min(cand, max(self.ntotal, 1)),
                with_payload=True,
            ).points
        sem_ids: List[str] = []
        for point in dense:
            cid = str((point.payload or {}).get("chunk_id"))
            score = float(point.score)
            if not cid:
                continue
            sem_ids.append(cid)
            if score > cos_by_id.get(cid, -2.0):
                cos_by_id[cid] = score

        kw_ids: List[str] = []
        if self.bm25 is not None:
            scores = self.bm25.get_scores(_tokenize(query))
            order = sorted(range(len(scores)), key=lambda i: scores[i], reverse=True)
            for i in order:
                if scores[i] <= 0:
                    break
                kw_ids.append(self.ids[i])
                if len(kw_ids) >= cand:
                    break

        fallback_cos = min(cos_by_id.values()) if cos_by_id else 0.0
        out: List[Tuple[Any, float]] = []
        for cid, _rrf in _fuse(sem_ids, kw_ids)[:k]:
            idx = self.by_id.get(cid)
            if idx is None:
                continue
            cos = cos_by_id.get(cid, fallback_cos)
            out.append((Document(page_content=self.chunks[idx].get("text", ""), metadata=self._meta(self.chunks[idx], cid)), _cos_to_distance(cos)))
        return out


class CaseStore:
    """Case channel: Qdrant dense (1024) + fastembed bm25 sparse, RRF; text via offset index."""

    _qdrant_native = True

    def __init__(self) -> None:
        self.ntotal = CASES_TOTAL
        self._offsets: Optional[Dict[str, Tuple[int, int]]] = None
        self._offset_lock = threading.Lock()
        self._sparse_model: Any = None  # None = not tried, False = unavailable

    def build_offsets(self) -> Dict[str, Tuple[int, int]]:
        if self._offsets is not None:
            return self._offsets
        with self._offset_lock:
            if self._offsets is not None:
                return self._offsets
            index: Dict[str, Tuple[int, int]] = {}
            if CASES_CHUNKS.exists():
                pos = 0
                with open(CASES_CHUNKS, "rb") as handle:
                    for line in handle:
                        length = len(line)
                        match = _JID.search(line)
                        if match:
                            index[match.group(1).decode("utf-8")] = (pos, length)
                        pos += length
            print(f"[Qdrant] case text index ready ({len(index):,} judgments).", flush=True)
            self._offsets = index
            return index

    def _case_record(self, judgment_id: str) -> Dict[str, Any]:
        span = self.build_offsets().get(str(judgment_id))
        if not span:
            return {}
        start, length = span
        with open(CASES_CHUNKS, "rb") as handle:
            handle.seek(start)
            line = handle.read(length)
        try:
            return json.loads(line.decode("utf-8"))
        except Exception:
            return {}

    def _sparse_query(self, query: str) -> Any:
        if self._sparse_model is False:
            return None
        try:
            if self._sparse_model is None:
                from fastembed import SparseTextEmbedding

                self._sparse_model = SparseTextEmbedding(model_name="Qdrant/bm25")
            from qdrant_client.models import SparseVector

            encoded = next(self._sparse_model.embed([query]))
            return SparseVector(indices=encoded.indices.tolist(), values=encoded.values.tolist())
        except Exception as exc:
            print(f"[Qdrant] case sparse unavailable ({exc}); dense only.", flush=True)
            self._sparse_model = False
            return None

    @staticmethod
    def _meta(rec: Dict[str, Any], payload: Dict[str, Any], judgment_id: str) -> Dict[str, Any]:
        merged = {**payload, **{k: v for k, v in rec.items() if v}}
        sections = merged.get("sections_mentioned") or []
        if isinstance(sections, list):
            sections = ", ".join(str(s) for s in sections)
        return {
            "_retriever_kind": "cases",
            "type": "case_law",
            "case_id": str(judgment_id),
            "judgment_id": str(judgment_id),
            "case_name": str(merged.get("case_name") or "").strip(),
            "citation": str(merged.get("citation") or "").strip(),
            "court": str(merged.get("court") or "").strip(),
            "decision_date": str(merged.get("year") or "").strip(),
            "category": str(merged.get("category") or "").strip(),
            "journal": str(merged.get("journal") or "").strip(),
            "section": str(sections).strip(),
        }

    def similarity_search_with_score(self, query: str, k: int) -> List[Tuple[Any, float]]:
        from langchain_core.documents import Document

        k = max(1, int(k))
        cand = max(k * CASES_CANDIDATE_MULT, CASES_CANDIDATE_FLOOR)
        qvec = embed_query(query, CASES_DIM)
        client = _qdrant(LEGAL_DB)
        with _qlock:
            dense = client.query_points(
                collection_name=CASES_COLLECTION,
                query=qvec.tolist(),
                using="dense",
                limit=cand,
                with_payload=True,
            ).points
            sparse: List[Any] = []
            if CASES_USE_SPARSE:
                sparse_q = self._sparse_query(query)
                if sparse_q is not None:
                    sparse = client.query_points(
                        collection_name=CASES_COLLECTION,
                        query=sparse_q,
                        using="sparse",
                        limit=cand,
                        with_payload=True,
                    ).points

        cos_by_id: Dict[str, float] = {}
        payload_by_id: Dict[str, Dict[str, Any]] = {}
        sem_ids: List[str] = []
        for point in dense:
            payload = point.payload or {}
            jid = str(payload.get("judgment_id"))
            if not jid:
                continue
            sem_ids.append(jid)
            if float(point.score) > cos_by_id.get(jid, -2.0):
                cos_by_id[jid] = float(point.score)
                payload_by_id[jid] = payload
        kw_ids = [str((p.payload or {}).get("judgment_id")) for p in sparse if (p.payload or {}).get("judgment_id")]

        fallback_cos = min(cos_by_id.values()) if cos_by_id else 0.0
        out: List[Tuple[Any, float]] = []
        seen: set = set()
        for jid, _rrf in _fuse(sem_ids, kw_ids):
            if jid in seen:
                continue
            payload = payload_by_id.get(jid) or (sparse[0].payload if sparse else {}) or {}
            rec = self._case_record(jid)
            text = str(rec.get("full_description") or "").strip()
            if not text and not payload:
                continue
            seen.add(jid)
            cos = cos_by_id.get(jid, fallback_cos)
            out.append((Document(page_content=text, metadata=self._meta(rec, payload, jid)), _cos_to_distance(cos)))
            if len(out) >= k:
                break
        return out

    def as_case_dicts(self, query: str, k: int) -> List[Dict[str, Any]]:
        """Full case records for the slider: {case_id, citation, case_name, summary, description, ...}."""
        from langchain_core.documents import Document  # noqa: F401  (keeps import side-effect shared)

        docs = self.similarity_search_with_score(query, k)
        cases: List[Dict[str, Any]] = []
        for doc, distance in docs:
            meta = doc.metadata or {}
            text = doc.page_content or ""
            cases.append(
                {
                    "case_id": meta.get("case_id", ""),
                    "citation": meta.get("citation", ""),
                    "case_name": meta.get("case_name", ""),
                    "summary": text[:1500],
                    "description": text,
                    "matched_section": meta.get("section", ""),
                    "chunk_count": 1,
                    "score": round(1.0 - distance / 2.0, 4),
                }
            )
        return cases


def available() -> Tuple[bool, bool]:
    """(statutes_ready, cases_ready) based on the DB / chunk files being present."""
    return (
        STATUTES_DB.exists() and STATUTES_CHUNKS.exists(),
        LEGAL_DB.exists() and CASES_CHUNKS.exists(),
    )


def warm() -> None:
    """Build the case byte-offset index in the background so the first query is fast."""
    try:
        CaseStore().build_offsets()
    except Exception as exc:
        print(f"[Qdrant] warm failed: {exc}", flush=True)
