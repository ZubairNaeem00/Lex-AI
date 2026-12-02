# Lex-AI / LegalLens — Python Backend & AI Architecture

End-to-end reference for the server side: the FastAPI application, every Python
module and what it contains, the AI/LLM design, the RAG retrieval pipeline, the
document-analysis and document-generation flows, and how a request moves through
the layers.

> Companion docs: `Data_Architecture.md` (MongoDB + Qdrant storage details) and
> `Frontend_Architecture.md` (the React UI). This file focuses on the **Python + AI**
> side.

---

## 1. Shape of the backend

**Runtime:** Python 3.10, **FastAPI** served by **uvicorn** (single worker) on
`127.0.0.1:8000`. The app is organised in clean layers:

```
HTTP layer        main.py (core chat/analyze/generate routes)
                  api/*.py (auth, users, cases, conversations, documents,
                            generation, notifications, activity routers)
   │
service layer     services/*.py  (business logic + ownership guards)
   │            ┌───────────────┼───────────────────────────┐
   ▼            ▼               ▼                           ▼
storage      db/*             AI engine                  retrieval
MongoDB  ── models/crud/   ── legal_agent, generation_   ── qdrant_retriever,
           persistence,       workflow, document_          case_retrieval,
           config              analysis, doc_generation     hybrid_retrieval,
                              groq_utils, context_budget,  law/case_index_store
                              case_context, session_manager
```

Two kinds of endpoints coexist by design:
- **`main.py`** hosts the *stateful AI routes* (chat, analyze, case retrieve/export,
  the per-session generation workflow, sessions, health) because they operate on the
  in-memory `CaseSession`.
- **`api/*.py` routers** host the *durable CRUD* (accounts, cases, conversations,
  documents-as-records, generation reports, notifications, activity) backed by Mongo.

---

## 2. The AI / LLM design

### 2.1 Providers (`legal_agent.py`, `groq_utils.py`)
- The chat answer model is **switchable per message**: `groq` (cloud, default) or
  `ollama` (local Qwen). `normalize_provider` / `provider_model` / `provider_label`
  resolve the choice; `_invoke_model` dispatches to `_invoke_groq` or `_invoke_ollama`.
- **Document Analysis and Document Generation always use Groq** regardless of the
  chat toggle — those are server-fixed for consistency and quality.
- `groq_utils.py` is the shared Groq plumbing: `get_groq_llm(...)` builds the client,
  `invoke_llm(...)` runs a **bounded prompt and retries once** on a 429/TPM rate-limit
  error (`is_rate_limit_error`, `retry_wait_seconds`), `log_usage` records input/output/
  reasoning token counts, and `friendly_llm_error` / `is_token_limit_error` classify
  failures into user-readable messages. It also `_normalize_no_proxy()` to dodge the
  httpx bracketed-IPv6 `NO_PROXY` crash.
- API keys (`GROQ_API_KEY`, `OLLAMA_*`) are read server-side from `.env`; never sent
  to the browser.

### 2.2 Token budgeting (`context_budget.py`)
Every prompt is assembled from explicitly bounded pieces so retrieval, case context
and history can't overflow the model:
- `count_tokens` / `count_message_tokens` (tiktoken, with char fallback),
  `truncate_to_tokens`, `truncate_chars`, `bounded_text`.
- `build_bounded_history` / `build_early_memory` / `history_as_text` shape the rolling
  conversation window; `fit_sections` / `compact_lines` pack context sections under a
  budget. The full history and full documents always stay in the session — only compact
  extracts are sent to the model.

### 2.3 Prompt context assembly (`case_context.py`)
Selects, per question, the facts/summaries/excerpts worth sending:
`build_case_context`, `build_precedent_context`, `build_generation_context`,
`relevant_excerpts`, `document_canonical_facts`, `case_facts_for_generation`,
`known_facts_text`, plus report-editing helpers (`annotate_report`,
`apply_edit_path`, `read_edit_path`) and text corrections
(`apply_text_corrections`, `correction_triples`).

---

## 3. The RAG pipeline (`legal_agent.py`)

The heart of the system. `ask_legal_agent(question, session_id, provider)` runs, in
order:

1. **Empty/short-circuit checks** → guard against blank input.
2. **Load session context** — recent history + `build_case_context` +
   `build_precedent_context` from the `CaseSession`.
3. **`resolve_question`** — an LLM call that rewrites a follow-up ("and that section?")
   into a standalone search query from history.
4. **Decide multi-part vs single** — `_is_multi_part` / `_is_citation_lookup`;
   complex questions call **`decompose_question`** (LLM) to split into facets.
5. **Retrieval** —
   - single: `retrieve_dual_documents` → queries the **law** channel and (unless the
     question is a bare statutory-citation lookup, per `_skip_cases`) the **cases**
     channel;
   - multi: `retrieve_multi_part` → searches base + each facet query on both channels,
     assembles coverage, and **re-queries gaps** (`_retry_queries`).
   Both go through **`_search_store`** → the Qdrant stores (§4).
6. **Evidence selection & grounding guards** — `select_evidence` applies
   `RELEVANCE_SCORE_FLOOR` (squared-L2 distance floor) and relative margins;
   `_assemble_evidence` / `_facet_coverage` decide which question parts are actually
   supported; `_citation_boost` lifts provision-matching chunks.
7. **Web fallback** — if local evidence is weak (`WEB_TRIGGER_DISTANCE`, off-topic
   statutes, repeated question), `pakistancode_web.search_web_laws` fetches official
   texts and they join the same evidence list.
8. **`format_evidence`** → compact, labelled, deduped context block.
9. **`generate_legal_answer`** — one bounded, grounded LLM call (Groq/Ollama) with the
   evidence; the model is instructed to answer only from provided authorities
   (no confabulated citations).
10. Return `{answer, sources, scores, tool_called, generation_result, ...}`; the route
    layer persists it to Mongo.

Supporting functions: `_search_store`, `_fuse` (RRF), `evidence_labels`,
`get_source_label`, `unique_documents`, `_act_family`, `_repeated_question`,
`build_parts_checklist`.

---

## 4. Retrieval modules

- **`qdrant_retriever.py`** — the live retriever (full detail in `Data_Architecture.md`).
  kanon-2 (Isaacus) embedding, two Qdrant local collections, cosine→squared-L2 bridge,
  RRF fusion. Key API: `embed_query`, `StatuteStore.similarity_search_with_score`,
  `CaseStore.similarity_search_with_score`, `CaseStore.as_case_dicts` (the slider),
  `available`, `warm`. Each store exposes LangChain-style
  `(Document, distance)` pairs so the rest of the pipeline is unchanged.
- **`case_retrieval.py`** — thin, **LLM-free** wrapper for the "similar case" tool:
  `retrieve_similar_cases(query, k)` embeds the query, asks `CaseStore`, and returns
  judgments **verbatim** (no summarising) plus counts; raises `CaseRetrievalError`.
- **`hybrid_retrieval.py`** — legacy BM25+FAISS fusion (used by the old path /
  evaluator6). Still imported by `legal_agent` so it stays loadable.
- **`law_index_store.py`, `case_index_store.py`** — builders that expose the old raw
  FAISS (+SQLite) indexes as LangChain stores. **Superseded by Qdrant** but still
  imported by `legal_agent`, so they can't be deleted without editing imports.
- **`qwen_embeddings.py`** — Qwen3-Embedding wrapper (asymmetric query/document
  encoding) backing the legacy FAISS stores above; imported by both index stores.

---

## 5. Document-analysis flow (`main.py` `/api/analyze` → `document_analysis.py`)

1. Uploaded file lands in `Uploads/` (and is recorded via `document_service`).
2. `document_analysis.extract_text(path)` pulls text (LlamaParse for scanned PDFs,
   `pymupdf` fallback), `ensure_english` normalises Urdu/mixed text.
3. `analyze_document(extracted_text)` makes **one bounded Groq call** returning a
   structured report (`DocumentAnalysis` / `ReportSection` / `FieldItem` / `TableData`
   Pydantic models).
4. The FastAPI layer stores the report, corrected `case_facts`, and edit history; the
   RAG agent later reads them through `case_context`.

---

## 6. Document-generation flow (`generation_workflow.py` + `doc_generation.py` + `doc_preview.py`)

- **`generation_workflow.py`** — the **multi-turn state machine**.
  `detect_generation_request`/`choose_template` pick a template; `start_generation`
  opens a session; `_advance` asks for **one missing field at a time**
  (`_missing_fields`, `_question_for_field`), normalises conversational replies, pauses
  at a **review stage**, then `_render_generation`. Snapshot/state helpers
  (`generation_snapshot`, `get_generation_fields`, `update_generation_fields`) drive the
  `/api/.../generation/*` routes.
- **`doc_generation.py`** — the mechanics: `load_schema`/`load_template_catalog`
  (from `Templates/`, `templates.json`, `template_schema.json`), `extract_fields_from_context`
  (bounded Groq extraction, skipped if the context already has the fields),
  `normalize_field_answer`/`_fallback_field_answer`, and `render_docx_template`
  (`docxtpl`/`python-docx`) → `generate_document`.
- **`doc_preview.py`** — the **DOCX ⇄ HTML bridge** behind the in-app draft editor:
  `docx_to_html` renders paragraphs to HTML keeping each block's source paragraph index;
  saving a revision replaces only the runs, preserving the template's styles, numbering,
  spacing and margins exactly.

---

## 7. Per-file reference

### 7.1 Top-level modules
| File | Contains / does |
|------|-----------------|
| `main.py` | FastAPI app; core routes: `/api/health`, `/api/sessions*`, `/api/chat`, `/api/analyze`, `/api/cases/{analyze,retrieve,export}`, per-session generation routes, report/docx/discuss/text routes, `templates`, download. Request models, `_user_or_401`, `_runtime_session`, `_session_payload`. |
| `legal_agent.py` | The RAG agent: provider selection, store lifecycle (`get_store`, `_prewarm`), the full pipeline (§3), evidence selection/grounding/formatting, Groq/Ollama invoke wrappers, `ask_legal_agent`. |
| `qdrant_retriever.py` | kanon-2 + Qdrant retrieval; `StatuteStore`, `CaseStore`, `embed_query`, RRF `_fuse`, `warm`, proxy/lock handling. |
| `case_retrieval.py` | LLM-free similar-case tool wrapper; `retrieve_similar_cases`. |
| `case_context.py` | Per-question context builder + report-edit/correction helpers (§2.3). |
| `context_budget.py` | Token counting & bounded-prompt assembly helpers (§2.2). |
| `document_analysis.py` | LlamaParse/`pymupdf` extraction + one-call Groq structured analysis + models. |
| `generation_workflow.py` | Multi-turn drafting state machine (§6). |
| `doc_generation.py` | Schema/template catalog, field extraction, DOCX rendering (§6). |
| `doc_preview.py` | DOCX ⇄ HTML round-trip for the draft editor (§6). |
| `groq_utils.py` | Shared Groq client, `invoke_llm` retry/logging, LLM error classification, NO_PROXY fix. |
| `session_manager.py` | In-memory `CaseSession`/`CaseDocument` + `SessionManager` (the live store the AI runs on). |
| `pakistancode_web.py` | Web fallback: catalog + scrape relevant law pages from pakistancode.gov.pk. |
| `hybrid_retrieval.py` | **Legacy** BM25+FAISS fusion (still imported). |
| `law_index_store.py`, `case_index_store.py` | **Legacy** FAISS-store builders (still imported by `legal_agent`). |
| `qwen_embeddings.py` | **Legacy** Qwen3 embedding wrapper (used by the two stores above). |
| `speech.py` | **Unused** — Groq Whisper STT + gTTS; mic is browser-side instead. |
| `case_retreival_build_index.py` | **Build-only** one-off case-index builder (no runtime imports). |
| `requirements.txt` | Python dependencies. |

### 7.2 `db/` — persistence layer
| File | Contains |
|------|----------|
| `config.py` | Lazy `MongoClient`, `Collections`, `MongoSettings`, `Database`, `ensure_indexes()` (full detail in `Data_Architecture.md`). |
| `models.py` | Pydantic document schemas (`User`, `Case`, `Conversation`, `Message`, `UploadedDocument`, `DocumentAnalysis`, `CaseFact`, `GeneratedDocument`, status enums) + ObjectId coercion. |
| `schemas.py` | API request/response validation (signup/login, `TokenPair`, profile/password/refresh, password-strength rule). |
| `crud.py` | Generic Mongo `Repository` + helpers (`to_oid`, `clean_filter`, `owned_or_404`, `user_query`, `escape_regex`, object-key gen). |
| `persistence.py` | **Bridge** between the in-memory `CaseSession` and Mongo: `bind`, `open_runtime_session`, `sync_session`, cursor bookkeeping — mirrors chat/session data per user. |

### 7.3 `auth/` — security
| File | Contains |
|------|----------|
| `config.py` | Auth env/toggles (`AUTH_REQUIRED`, TTLs, algorithm). |
| `tokens.py` | JWT access/refresh issuance & verification. |
| `passwords.py` | `argon2id` hash/verify. |
| `deps.py` | `get_current_user` / `get_optional_user` FastAPI dependencies. |
| `rate_limit.py` | **slowapi** limiter + login/register/reset limits. |

### 7.4 `api/` — HTTP routers (durable CRUD)
`auth.py` (`/api/auth`: register, check-email, login, refresh, logout, forgot/reset),
`users.py` (`/api/users/me`, profile, password, sessions),
`cases.py` (`/api/cases`: create/list/summary/get/update/archive/delete),
`conversations.py` (`/api/conversations` + messages transcript),
`documents.py` (`/api/documents`: uploads, analyses, transcript, file download),
`generation.py` (`/api/generation`: templates, reports, sessions, documents),
`notifications.py`, `activity.py`. All resolve the subject from the token, never from a
client-supplied user id.

### 7.5 `services/` — business logic
`auth_service.py` (signup/login/refresh/logout, verification, reset, session records),
`case_service.py` (case CRUD, runtime-id linking, summaries — the isolation unit),
`chat_service.py` (conversations, messages, `langchain_history`),
`document_service.py` (store/resolve uploads, `save_analysis`, editable fields),
`generation_service.py` (persist drafting sessions + generated docs),
`notification_service.py`, `activity_service.py` (best-effort audit log),
`email_service.py` (Resend with SMTP fallback for reset mails).

---

## 8. State model
- **Runtime state** = `session_manager.CaseSession` (documents, reports, chat,
  generation workflow). Fast, in-process, keyed by `case_id`.
- **Durable state** = MongoDB, written through `db/persistence.py` on each turn so an
  answer survives even if the HTTP client times out; restored via `_runtime_session`
  and `open_runtime_session`.
- A case is the **unit of ownership/isolation**; every query is scoped by `user_id`.

---

## 9. Configuration (`.env`, names only)
LLM: `GROQ_API_KEY`, `GROQ_MODEL`, `OLLAMA_MODEL`, `LEGAL_LLM_PROVIDER`.
Embedding/retrieval: `ISAACUS_API_KEY`, `KANON_EMBED_MODEL`, `STATUTES_DIM`,
`CASES_DIM`, `*_QDRANT_PATH`, `TOP_K*`, `RELEVANCE_SCORE_FLOOR`, `WEB_TRIGGER_DISTANCE`,
`CASES_USE_SPARSE`.
Persistence: `MONGO_ENABLED`, `MONGO_URI`, `MONGO_DB`.
Auth/mail: `JWT_SECRET`, `ACCESS_TOKEN_TTL_MINUTES`, `REFRESH_TOKEN_TTL_DAYS`,
`AUTH_REQUIRED`, `RESEND_API_KEY`, rate-limit vars.
Budgets: `MAX_INPUT_TOKENS`, `HISTORY_TOKEN_BUDGET`, `RETRIEVAL_TOKEN_BUDGET`, etc.

---

## 10. Live vs. legacy
- **Live AI path**: FastAPI → legal_agent → qdrant_retriever (kanon-2 + Qdrant) →
  Groq/Ollama → session + Mongo.
- **Legacy but still imported** (can't delete without editing imports):
  `hybrid_retrieval.py`, `law_index_store.py`, `case_index_store.py`,
  `qwen_embeddings.py`, and the `faiss-cpu`/`sentence-transformers`/`torch` deps —
  leftovers from the pre-Qdrant FAISS+Qwen design.
- **Dead**: `speech.py` (0 references); `case_retreival_build_index.py` (build-time only).

---

## 11. Run it
```bash
cd Lex-AI
python main.py            # uvicorn on 127.0.0.1:8000; legal_agent._prewarm opens Qdrant at boot
```
Requires: MongoDB reachable (`ai_law_agent`) for accounts/history, and
`ISAACUS_API_KEY` + `GROQ_API_KEY` for retrieval/answers. The React UI (see
`Frontend_Architecture.md`) proxies `/api/*` here.
