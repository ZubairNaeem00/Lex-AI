# Lex-AI / LegalLens — Data & Database Architecture

This document explains, end to end, how the system stores and retrieves data: the
two databases it runs, every data file on disk, how they connect to the backend,
what packages power each layer, and how a request flows through them.

---

## 1. Big picture — two databases, two jobs

The application splits persistence into **two independent stores**, and they never
talk to each other directly. The FastAPI backend is the single point that bridges
them.

| Store | Technology | What it holds | Where |
|-------|-----------|---------------|-------|
| **Application store** | **MongoDB** (document DB) | User accounts, sessions/JWT, cases, conversations, messages, uploaded documents, analyses, drafts, activity/notification logs | External process, default `mongodb://localhost:27017/`, database `ai_law_agent` |
| **Retrieval store** | **Qdrant** (vector DB, *local/embedded mode*) | Legal text embeddings — statutes and court judgments — for the RAG agent | On-disk folders `qdrant_statutes_db/` and `qdrant_legal_db/` inside the repo |

A user question touches **both**: MongoDB for identity, history and saved case
state, and Qdrant for the legal passages that ground the answer. The text that
answers is produced by a hosted **LLM (Groq)**.

```
React (Node) ──HTTP /api/*──► FastAPI (uvicorn, :8000)
                                  │
              ┌───────────────────┼──────────────────────┐
              ▼                   ▼                       ▼
         MongoDB            Qdrant (local)           Groq LLM
   (accounts, cases,   (statute + judgment     (routing, decomposition,
    messages, docs)     embeddings, kanon-2)    grounded answer)
```

---

## 2. Runtime stack

| Layer | Choice | Notes |
|-------|--------|-------|
| Backend framework | **FastAPI** + **Pydantic v2** (`main.py`, `api/`) | ~12 mounted routers |
| ASGI server | **uvicorn**, `host=127.0.0.1 port=8000 reload=False` | **single worker** — important for perf (see §8) |
| Language / interpreter | **Python 3.10** (`C:\Program Files\Python310\python.exe`) | |
| Frontend | **React 18** + **Tailwind CSS 3** + **lucide-react** icons | Create React App (`react-scripts 5.0.1`) |
| Node runtime | **Node v24** | only builds/serves the React app (`npm start` → :3000) |
| Frontend → backend | CRA dev proxy `"proxy": "http://127.0.0.1:8000"` | the app calls `/api/*`; the proxy forwards |

There is **no database inside Node** — Node only runs the UI. All data access is
Python-side.

---

## 3. MongoDB layer (the application store)

### 3.1 Connection — `db/config.py`
- Driver: **pymongo** (`MongoClient`). No ODM (no MongoEngine/Beanie) — the layer
  is hand-rolled: raw collections + **Pydantic models** in `db/models.py`.
- **Lazy client**: importing the module never opens a socket. The first real call
  creates the client and runs `ping`. If Mongo is down, `client()` returns `None`
  and the app keeps serving AI features (graceful degradation).
- Config from env (`MongoSettings.from_env`):

  | Variable | Default | Purpose |
  |----------|---------|---------|
  | `MONGO_URI` | `mongodb://localhost:27017/` | connection string |
  | `MONGO_DB` | `ai_law_agent` | database name |
  | `MONGO_ENABLED` | `true` | master switch |
  | `MONGO_CONNECT_TIMEOUT_MS` | `3000` | connect/selection timeout |

- `ensure_indexes()` (called at startup) creates all indexes idempotently and
  reports per collection.

### 3.2 Collections & what each holds (`COLLECTIONS` + index specs)
| Collection | Holds | Key indexes |
|-----------|-------|-------------|
| `users` | account, profile, `argon2id` password hash, status | `email` (unique), `created_at` |
| `user_sessions` | refresh-token hashes, family id, revocation | `refresh_token_hash` (unique), **TTL** `expires_at` |
| `cases` | a legal "case" workspace; links runtime chat `case_id` to the DB | `case_key` (unique), `user_id+updated_at` |
| `conversations` | a chat thread, belongs to a case | `user_id+updated_at`, `case_id+updated_at` |
| `messages` | each chat turn (role, content, sources) | `conversation_id+created_at`, `user_id+created_at` |
| `conversation_memory` | rolling summary per conversation | `conversation_id` (unique) |
| `uploaded_documents` | FIR/complaint file metadata, `sha256`, status | `user_id+case_id+created_at`, `user_id+sha256` |
| `document_analyses` | versioned analysis reports per document | `document_id+version` |
| `case_facts` | structured fields extracted from documents | `case_id+field_name` (unique) |
| `generated_documents` | drafted DOCX outputs (bail, khula, contract…) | `user_id+case_id+created_at` |
| `generation_sessions` | multi-step drafting state machine | `session_key` (unique) |
| `activity_logs` | audit trail | `user_id+created_at` |
| `notifications` | in-app notices | `user_id+read` |

Documents reference each other by **ObjectId** (`user_id`, `case_id`,
`conversation_id`, `document_id`, `generation_session_id`). Timestamps are
**timezone-aware UTC** (`tz_aware=True`, `appname="ai-law-agent"`).

### 3.3 Where Mongo is used in code
- `db/models.py` — Pydantic schemas (`User`, `Case`, `Message`, `UploadedDocument`,
  `GeneratedDocument`, status enums, etc.) and ObjectId coercion.
- `db/crud.py` — generic read/write helpers against collections.
- `db/persistence.py` — the bridge that mirrors the in-memory chat/session objects
  (`session_manager`) into Mongo and restores them (`sync_session`, the `/api/chat`
  durable write path).
- `services/*` (`auth_service`, `case_service`, `chat_service`, `document_service`,
  `generation_service`, `notification_service`, `activity_service`) — business logic
  that calls the collections.
- `api/*` routers (`auth`, `users`, `cases`, `conversations`, `documents`,
  `generation`, `notifications`, `activity`) — thin HTTP layer over services.
- `auth/` — JWT issuing/validation (`tokens.py`), `argon2id` hashing
  (`passwords.py`), dependency guards (`deps.py`), **slowapi** rate limits.

---

## 4. Qdrant layer (the retrieval store)

Implemented entirely in **`qdrant_retriever.py`**; consumed by `legal_agent.py`
(the RAG agent) and `case_retrieval.py` (the "similar case" tool/slider).

### 4.1 Mode & why it matters
- Runs in **Qdrant local (embedded) mode**: `QdrantClient(path="qdrant_statutes_db")`
  / `(..."qdrant_legal_db")`. This is a **file-backed, in-process** store — there
  is no Qdrant server/Docker/daemon. The DB is just folders in the repo.
- Local mode is **single-writer** and is officially not recommended past ~20k points,
  so every call is serialised behind one re-entrant lock (`_qlock`), and one client
  is lazily created per DB. This is the source of the cold-start cost (§8).

### 4.2 Two collections

| Collection | Dim | Vectors | Points | Payload |
|-----------|-----|---------|--------|---------|
| `pakistani_statutes` | **1792** | default dense only | 21,417 | `chunk_id`, act/section metadata source |
| `pakistan_law_cases` | **1024** | named `dense` + named `sparse` | 107,300 | `judgment_id`, citation/court metadata (INT8 quant, on-disk) |

Dimensions are env-overridable (`STATUTES_DIM`, `CASES_DIM`).

### 4.3 The embedder — kanon-2 via Isaacus
- Documents were embedded with **`kanon-2-embedder`** through the hosted
  **Isaacus SDK** (`from isaacus import Isaacus`; key `ISAACUS_API_KEY`).
- Query embedding (`embed_query`): call Isaacus once → **Matryoshka** behaviour —
  the same vector is **truncated or zero-padded** to each collection's dim, then
  **re-L2-normalised**. So one embed serves both 1792 and 1024 collections.
- Results are cosine similarity (higher = closer). The code converts to the
  **squared-L2 distance** the rest of the pipeline already gates on:
  `d = 2 * (1 - cos)` (valid for unit vectors). Lower distance = more relevant.
- In-process embedding cache (`_emb_cache`) avoids repeat API calls.

### 4.4 Hybrid retrieval (Reciprocal Rank Fusion)
Each store returns dense hits, then fuses with a keyword signal using **RRF**
(`SEMANTIC_WEIGHT=0.6`, `KEYWORD_WEIGHT=0.4`, `RRF_K=60`):
- **Statutes**: Qdrant dense **+ `rank_bm25`** computed over the statute chunk JSON.
- **Cases**: Qdrant dense **+ fastembed `Qdrant/bm25` sparse**. *The sparse leg is
  now opt-in (`CASES_USE_SPARSE`, default **off**) for latency, so cases are
  dense-only by default; statutes keep their BM25.*

### 4.5 The judgment-text join
The cases payload does **not** carry the full judgment text. `CaseStore` builds a
**byte-offset index** over **`case_level_chunks.jsonl`** once (`build_offsets`) and,
for each hit, `seek`s + reads that line to attach `full_description`. So this JSONL
is a **live runtime file**, not a build artifact.

---

## 5. Data files on disk

| Path | Size | Loaded at runtime? | Role |
|------|------|--------------------|------|
| `qdrant_statutes_db/` | ~387 MB | **Yes** | Qdrant collection `pakistani_statutes` |
| `qdrant_legal_db/` | ~1.4 GB | **Yes** | Qdrant collection `pakistan_law_cases` |
| `case_level_chunks.jsonl` | ~1.1 GB | **Yes** | Judgment full text, joined by offset for case answers |
| `Processed_Statutes/pakistani_statutes_chunks_clean.json` | ~45 MB | **Yes** | Statute chunk text + metadata (also feeds statute BM25) |
| `case_level_embeddings.jsonl` | ~2.4 GB | **No** | Raw embedding dump — **build input only** for the cases Qdrant DB; nothing loads it now |
| `bm25_cache/`, `web_cache/` | small | transient | local caches (gitignored, regenerate) |
| `Uploads/` | user data | read on demand | uploaded FIR/complaint PDFs/images |
| `Generated/` | outputs | written | rendered DOCX drafts |
| `Templates/*.docx` + `templates.json` + `template_schema.json` | small | read | document templates (`docxtpl`) for generation |

> Note: `case_level_embeddings.jsonl` (2.4 GB) is the single largest reclaimable
> file — safe to delete unless you need to rebuild the cases index locally.

---

## 6. Retrieval config knobs (all env-overridable)
From `.env.example` / `legal_agent.py` / `qdrant_retriever.py`:
- Counts: `TOP_K`, `TOP_K_LAW` (5), `TOP_K_CASES` (8), `MAX_EVIDENCE_*`, `FACET_*`.
- Relevance guards (squared-L2, lower = closer): `RELEVANCE_SCORE_FLOOR` (0.60),
  `WEB_TRIGGER_DISTANCE` (0.70), `LAW_RELATIVE_MARGIN`, `CASES_RELATIVE_MARGIN`.
- Backend paths/dims: `CASES_INDEX_PATH`, `LAW_INDEX_PATH`, `KANON_EMBED_MODEL`,
  `STATUTES_QDRANT_PATH`, `CASES_QDRANT_PATH`, `STATUTES_DIM`, `CASES_DIM`.
- Speed flags added this session: `CASES_USE_SPARSE` (default off),
  `CASES_CANDIDATE_MULT`, `CASES_CANDIDATE_FLOOR`.

---

## 7. How a request flows

1. **React** (`frontend/src/api/client.js`) calls `/api/...` → CRA proxy →
   uvicorn `:8000`.
2. **Auth**: `get_optional_user` reads the Bearer JWT, validates against
   `auth/tokens.py`, checks `user_sessions` in Mongo. `_user_or_401` guards.
3. **`POST /api/chat`** → resolves/creates the case + conversation in **Mongo**,
   loads history.
4. **Agent** (`legal_agent.ask_legal_agent`):
   - resolves the question and (optionally) decomposes it,
   - queries **Qdrant statutes** and, unless it's a narrow statutory-citation
     lookup, **Qdrant cases** (see the `_skip_cases` guard),
   - applies distance floors + RRF fusion to pick evidence,
   - optional **web fallback** (`pakistancode_web.py`) if local evidence is weak.
5. **Answer** generated by **Groq** with the retrieved passages as context; the
   "similar case" slider uses `case_retrieval.py` → `CaseStore.as_case_dicts`.
6. **Persisted** back to Mongo (`db/persistence.py`) so the answer survives the
   request even if the client times out.

---

## 8. Operational quirks worth knowing
- **Single uvicorn worker + Qdrant local mode + a GIL-holding Rust call** means the
  whole server is briefly unresponsive while it opens the 107k case collection.
  A cold open was measured ~7–8 min; that is why `legal_agent._prewarm()` now runs
  a real query in a **background thread at boot**, so users only ever hit warm
  (~2–10 s) queries.
- **NO_PROXY / httpx**: the Isaacus and Groq SDKs both use httpx, which crashes on
  a bracketed IPv6 token like `[::1]` in `NO_PROXY`. `qdrant_retriever._fix_proxy_env()`
  sanitises it; launch scripts should also keep `NO_PROXY` clean because
  `from ollama import` runs before that fix.
- **Legacy but still imported**: `hybrid_retrieval.py`, `law_index_store.py`,
  `case_index_store.py`, `qwen_embeddings.py` belong to the old FAISS + Qwen path
  (replaced by Qdrant + kanon-2) but `legal_agent.py` still imports them, so they
  can't be deleted without removing those imports. `faiss-cpu`,
  `sentence-transformers`, `torch`, `ollama` remain in `requirements.txt` for the
  same reason.
- **`.env` holds real keys** (`GROQ_API_KEY`, `ISAACUS_API_KEY`, `JWT_SECRET`,
  `RESEND_API_KEY`, `MONGO_URI`) — loaded server-side only, never exposed to React.

---

## 9. Packages at a glance

**Backend (Python, `requirements.txt`)**
- Web: `fastapi`, `uvicorn[standard]`, `pydantic`, `python-multipart`, `python-dotenv`, `email-validator`
- Persistence/auth: `pymongo`, `PyJWT`, `argon2-cffi`, `slowapi`
- LLM providers: `groq`, `langchain-core`, `langchain-community`, `langchain-groq`, (`ollama` legacy)
- Retrieval: `qdrant-client`, `fastembed`, `isaacus`, `rank_bm25`, (`faiss-cpu`, `sentence-transformers`, `torch`, `bm25s` legacy)
- Token budgeting: `tiktoken`
- Web fallback / extraction: `requests`, `beautifulsoup4`, `lxml`, `pymupdf`
- Documents: `llama-cloud` (LlamaParse), `python-docx`, `docxtpl`, `jinja2`

**Frontend (Node, `frontend/package.json`)**
- `react` ^18, `react-dom` ^18, `react-scripts` 5.0.1 (CRA), `tailwindcss` ^3.4, `lucide-react` ^1.61

---

## 10. Run it
```bash
# backend
cd Lex-AI && python main.py            # uvicorn on 127.0.0.1:8000
# frontend
cd Lex-AI/frontend && npm start        # CRA on localhost:3000, proxies /api to :8000
```
MongoDB (`ai_law_agent`) must be reachable for accounts/cases/history; the Qdrant
folders are self-contained in the repo but need `ISAACUS_API_KEY` to embed queries.
