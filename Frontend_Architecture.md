# Lex-AI / LegalLens — Frontend Architecture

Complete reference for the web UI: every file, the build setup, the React stack,
how it talks to the backend, how auth and state work, and what each page and
component does.

---

## 1. At a glance

| Aspect | Choice |
|--------|--------|
| Framework | **React 18** (function components + hooks only) |
| Language | **JavaScript (JSX)** — no TypeScript |
| Build tool | **Create React App** (`react-scripts` 5.0.1), no eject / no CRACO |
| Routing | **react-router-dom v6** (`BrowserRouter`, nested protected routes) |
| Styling | **Tailwind CSS 3** (+ `postcss`, `autoprefixer`); one global `index.css` |
| Icons | **lucide-react** (line icons) |
| Markdown (answers) | **react-markdown** + **remark-gfm** |
| State | **No Redux / no Context store** — component state + `localStorage` helpers |
| HTTP | native `fetch`, wrapped in a single `src/api/client.js` |
| Backend address | dev proxy `"proxy": "http://127.0.0.1:8000"` in `package.json` |
| Dev server | `npm start` → **http://localhost:3000** |
| Node runtime | Node v24 |

The frontend holds **no database and no business logic** — it is a thin SPA that
renders JSON from the FastAPI backend and keeps a few prefs in the browser.

---

## 2. Project layout

```
frontend/
├─ package.json            # deps, scripts, "proxy" to backend, browserslist
├─ tailwind.config.js      # custom palette (green/emerald brand, navy, gold)
├─ postcss.config.js       # tailwind + autoprefixer
├─ .gitignore
├─ build/                  # CRA production output (generated)
├─ public/
│  └─ index.html           # SPA mount (#root)
└─ src/
   ├─ index.js             # createRoot → <StrictMode><App/></StrictMode>
   ├─ index.css            # Tailwind directives + base/global styles
   ├─ App.js               # router + route table + RequireAuth guard
   ├─ theme.js             # light/dark toggle (localStorage + data-theme)
   ├─ llmProvider.js       # Groq / Ollama chat-model choice (localStorage)
   ├─ savedCases.js        # bookmarked precedents store (useSyncExternalStore)
   ├─ api/
   │  └─ client.js         # ONE fetch wrapper + every /api call + auth tokens
   ├─ pages/               # route-level screens
   │  ├─ LandingPage.jsx        ├─ LoginPage.jsx
   │  ├─ SignupPage.jsx         ├─ ForgotPasswordPage.jsx
   │  ├─ ResetPasswordPage.jsx  ├─ DashboardPage.jsx
   │  ├─ UploadPage.jsx         ├─ ChatPage.jsx        (largest, ~670 lines)
   │  ├─ ReportsPage.jsx        ├─ DraftStudioPage.jsx
   │  ├─ PrivacyPolicyPage.jsx  └─ AboutPage.jsx
   └─ components/
      ├─ Navbar.jsx  Sidebar.jsx  AppSidebar.jsx  DashboardLayout.jsx  UI.jsx
      ├─ auth/      AuthCard.jsx
      ├─ account/   AccountSection.jsx  ProfileModal.jsx  SettingsModal.jsx
      └─ chat/      AnalysisCard, AnalyzeModal, CaseAnalysisReport, CaseCard,
                    CaseDetailModal, CaseSlider, ConfirmDialog, DraftViewer,
                    GenerationCard, MarkdownAnswer, PrecedentCard,
                    ReviewFieldsModal, SavedCasesModal
```

---

## 3. Entry, routing & guards

- `src/index.js:7` mounts the tree: `createRoot(#root).render(<StrictMode><App/></StrictMode>)`.
- `src/App.js` defines a `BrowserRouter` with two tiers of routes:

**Public** (no login): `/` Landing · `/login` · `/signup` · `/forgot-password` ·
`/reset-password` · `/privacy-policy` · `/about`.

**Private app** — wrapped by a `RequireAuth` element around `DashboardLayout`, which
renders the shared `AppSidebar` and the routed page:
`/dashboard` · `/upload` · `/chat` · `/reports` · `/drafts`.

`App.js:23` — `RequireAuth` returns `children` when `isAuthenticated()`, otherwise
`<Navigate to="/login" replace/>`. `App.js:52` catch-all `*` redirects to `/`.

---

## 4. How it talks to the backend

### 4.1 The base address
No absolute URL is hard-coded. `client.js` calls **relative paths** (`/api/...`).
In development, CRA's `"proxy": "http://127.0.0.1:8000"` forwards them to FastAPI,
so the browser stays on :3000 while requests reach :8000 without CORS. In
production the static build must be served from, or fronted by, the same origin
(or an explicit reverse proxy) — there is no `REACT_APP_API_URL` today.

### 4.2 The `request()` core (`api/client.js`)
- Single wrapper around `fetch`.
- Attaches `Content-Type: application/json` unless the body is `FormData` (file
  upload), and adds `Authorization: Bearer <access_token>` when `auth` is true.
- Parses JSON defensively; on `!response.ok` builds a readable message from
  FastAPI's `detail` / validation-array shape (`describeError`).
- **401 handling**: an expired/revoked token clears the session and hard-redirects
  to `/login` (the app pages are private).

### 4.3 Full endpoint map used by the UI
| Area | Function → `/api` |
|------|-------------------|
| Auth | `signup→POST /auth/register`, `checkEmail→POST /auth/check-email`, `login→POST /auth/login`, `logoutRequest→POST /auth/logout`, `forgotPassword→POST /auth/forgot-password`, `resetPassword→POST /auth/reset-password` |
| Account | `fetchMe→GET /users/me`, `updateProfile→PATCH /users/me`, `changePassword→POST /users/me/password` |
| Cases (sessions) | `createCase→POST /sessions`, `getCase→GET /sessions/{id}`, `listCases→GET /sessions`, `updateCase→PATCH /sessions/{id}`, `deleteCase→DELETE /sessions/{id}`, `ensureCase` (reuses or creates the active case) |
| Chat | `sendChat(caseId,message,provider)→POST /chat` |
| Case-law tool | `retrieveCases→POST /cases/retrieve`, `analyzeCaseText→POST /cases/analyze`, `exportCaseDocx→POST /cases/export`, `addPrecedent→POST /sessions/{id}/precedents` |
| Document analysis | `analyzeDocument(caseId,file)→POST /analyze` (FormData), `saveReportEdits→PUT /sessions/{id}/documents/{docId}/report`, `getDocumentText→GET .../text`, `generateAnalysisDocx→POST .../docx`, `discussDocument→POST .../discuss` |
| Generation | `getGenerationState`, `getGenerationFields`, `updateGenerationFields (PUT)`, `cancelGeneration`, `retryGeneration`, `openTemplateDraft`, `getDraftDocument`, `saveDraftDocument (PUT)`, `downloadGeneratedDocument` |
| Reports/templates | `listReports→GET /generation/reports`, `listTemplates→GET /generation/templates`, `downloadBlankTemplate`, `downloadGeneratedDocumentById` |

---

## 5. Authentication & session state

There is **no auth provider/context** — auth lives in `localStorage`, read through
`api/client.js` helpers:
- Keys (via `lsGet`/`lsSet`): access token, refresh token, the stored user, and the
  current `case_id`.
- `getToken / getRefreshToken / getAuthUser / isAuthenticated / saveSession /
  storeAuthUser / clearSession` manage them.
- On `login`/`signup`, `saveSession` stores the tokens; subsequent `request()` calls
  auto-attach the Bearer token. A `401` clears it and bounces to `/login`.
- Refresh-token flow exists client-side (`getRefreshToken`), though the wrapper's
  primary expiry path is the 401 → logout redirect.
> Tokens live in `localStorage`, not httpOnly cookies — a known trade-off for a
> demo SPA (XSS exposure vs. convenience). Real secrets (API keys, JWT signing)
> never reach the browser; the backend holds them.

---

## 6. Non-auth browser state
- **Theme** (`theme.js`): `getTheme/setTheme`, persisted under `lexai.theme`, applied
  as `document.documentElement.dataset.theme` **before first paint** to avoid a flash.
- **Chat LLM provider** (`llmProvider.js`): `lexai.llm_provider`, `groq` default;
  `sendChat` forwards the choice so only the RAG agent model changes server-side.
- **Saved/precedent cases** (`savedCases.js`): a tiny external store under
  `lexai.saved_cases`, shared by the slider, sidebar count and saved view via
  `useSyncExternalStore` — survives reload, works offline.
- **Current case id**: `storeCaseId/getStoredCaseId/clearStoredCaseId` in `client.js`.

---

## 7. Styling & theme system
- **Tailwind** scans `./src/**/*.{js,jsx,ts,tsx}`.
- `tailwind.config.js` extends the palette with the brand **green/emerald** ramp
  (`500 #2f7d52`, `600 #1f6640`, …), a **navy** dark background ramp, and **gold**
  accents — the app was re-themed from blue to green and uses no emoji icons
  (lucide line icons throughout).
- `index.css` holds the `@tailwind` directives plus base/global rules and the
  light/dark surface variables used by inline styles (e.g. `SettingsModal`).

---

## 8. What each page does

| Page | Responsibility |
|------|----------------|
| `LandingPage` | marketing hero + feature cards + "how it works"; links to login/signup |
| `Login` / `Signup` | auth forms → `login`/`signup`/`checkEmail`; validation + error UI |
| `ForgotPassword` / `ResetPassword` | email reset request + token reset flow |
| `DashboardPage` | post-login overview; workspace nav; activity list |
| `UploadPage` | file upload (FIR/complaint PDF/image), triggers `analyzeDocument`, lists documents |
| `ChatPage` | the core: messages, `sendChat` + streaming-style "Thinking" state, Markdown answers, case slider, precedent cards, analyze modal, generation/draft cards, **browser Web Speech** mic + read-aloud |
| `ReportsPage` | analysis reports & generated documents; download/edit entry points |
| `DraftStudioPage` | multi-step legal drafting (state machine fields, review, DOCX) |
| `PrivacyPolicy` / `About` | static legal/about content |

---

## 9. Shared components
- **Layout/nav**: `DashboardLayout` (wraps protected pages), `AppSidebar` (workspace
  nav: dashboard/upload/chat/reports/drafts, saved-cases, account dropdown), plus
  older `Navbar`/`Sidebar`. `UI.jsx` = small reusable primitives (buttons, badges,
  field shells, Tailwind class maps).
- **auth/AuthCard** — shared framed form for login/signup pages.
- **account/** — `AccountSection`, `ProfileModal`, `SettingsModal` (theme + account
  settings, password change).
- **chat/** — the conversation building blocks:
  `MarkdownAnswer` (renders `react-markdown` + `remark-gfm`), `AnalysisCard` /
  `AnalyzeModal` / `CaseAnalysisReport` (document analysis), `CaseCard` /
  `CaseDetailModal` / `CaseSlider` / `PrecedentCard` (retrieved judgments, save &
  inspect), `GenerationCard` / `DraftViewer` / `ReviewFieldsModal` (drafting),
  `SavedCasesModal`, `ConfirmDialog`.

---

## 10. How a user action flows (example: asking a question)
1. User types in `ChatPage` → clicks send.
2. `ChatPage` calls `client.sendChat(caseId, message, provider)`.
3. `request()` → `POST /api/chat` with Bearer token (proxied to :8000).
4. Backend runs the RAG agent (Mongo + Qdrant + Groq — see `Data_Architecture.md`)
   and returns `{answer, sources, ...}`.
5. `ChatPage` appends the assistant turn, renders it with `MarkdownAnswer`, shows
   `CaseSlider`/`PrecedentCard` for case-law hits, and the sidebar updates.
6. On `401` the whole session clears and the app redirects to `/login`.

---

## 11. Build, dev & deploy notes
- **Dev**: `cd frontend && npm start` → :3000, auto-proxy to :8000. Hot reload.
- **Prod build**: `npm run build` → static bundle in `frontend/build/` (no server
  logic; must be served by a static host or reverse-proxied onto the backend).
- **No frontend `.env`** is present; `react-scripts` reads `package.json` `proxy`.
- No test runner is wired into the frontend (backend `tests/` are Python pytest).
- Logs present in the folder (`frontend.log`, `dev_server.log`, `build/`,
  `node_modules/`) are generated/dev artifacts, not source.

---

## 12. Quirks worth knowing
- **Voice is browser-only**: the mic + "read aloud" in `ChatPage` use the Web Speech
  API (`webkitSpeechRecognition`, `speechSynthesis`), so they need Chrome/Edge and
  do **not** call the server (the backend `speech.py` is unused).
- **CRA is "frozen"**: react-scripts 5 pins webpack 5 / config; ejecting isn't done,
  so customization stays via Tailwind + the single global CSS + `data-theme`.
- **Stateless design choices** (no Redux/Context) mean shared data is either lifted
  into page components or kept in `localStorage` helpers — simple, but cross-page
  sync relies on those helpers and remounts.

---

## 13. Frontend dependencies (from `package.json`)
**Runtime**: `react` ^18.2, `react-dom` ^18.2, `react-router-dom` ^6.22,
`react-markdown` ^10.1, `remark-gfm` ^4.0, `lucide-react` ^1.61.
**Dev/build**: `react-scripts` 5.0.1, `tailwindcss` ^3.4.1, `postcss` ^8.4.33,
`autoprefixer` ^10.4.17.
