/* LegalLens backend API client.
   All requests go through the CRA dev-server proxy (see package.json "proxy"),
   so the React app talks to the FastAPI backend same-origin on /api and /sessions. */

const CASE_STORAGE_KEY = 'lexai.case_id';
const TOKEN_KEY = 'token';
const REFRESH_KEY = 'lexai.refresh_token';
const USER_KEY = 'lexai.user';

let casePromise = null;

function readStorage(key) {
  try {
    return window.localStorage.getItem(key);
  } catch (e) {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (value === null || value === undefined) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch (e) {
    /* localStorage unavailable */
  }
}

/* ── Session / auth state ──────────────────────────────────────────────── */

export function getToken() {
  return readStorage(TOKEN_KEY);
}

export function getRefreshToken() {
  return readStorage(REFRESH_KEY);
}

export function getAuthUser() {
  try {
    const raw = readStorage(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

export function isAuthenticated() {
  return Boolean(readStorage(TOKEN_KEY));
}

export function saveSession(data) {
  writeStorage(TOKEN_KEY, data.token || data.access_token || null);
  writeStorage(REFRESH_KEY, data.refresh_token || null);
  return storeAuthUser(data.user);
}

/** Cache the account snapshot the sidebar and profile panel read from. */
export function storeAuthUser(user) {
  writeStorage(USER_KEY, user ? JSON.stringify(user) : null);
  return user || null;
}

export function clearSession() {
  writeStorage(TOKEN_KEY, null);
  writeStorage(REFRESH_KEY, null);
  writeStorage(USER_KEY, null);
}

export function getStoredCaseId() {
  return readStorage(CASE_STORAGE_KEY);
}

export function storeCaseId(caseId) {
  writeStorage(CASE_STORAGE_KEY, caseId);
}

export function clearStoredCaseId() {
  writeStorage(CASE_STORAGE_KEY, null);
}

/* ── Auth endpoints ────────────────────────────────────────────────────── */

export function signup({ fullName, email, password, role }) {
  return request('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ full_name: fullName, email, password, role: role || 'Advocate' }),
    auth: false,
  }).then((data) => {
    saveSession(data);
    return data;
  });
}

/** Step-1 probe so a taken email is reported before the role steps. */
export function checkEmail(email) {
  return request('/api/auth/check-email', {
    method: 'POST',
    body: JSON.stringify({ email }),
    auth: false,
  });
}

export function login({ email, password }) {
  return request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
    auth: false,
  }).then((data) => {
    saveSession(data);
    return data;
  });
}

export function logoutRequest() {
  const refresh_token = getRefreshToken();
  return request('/api/auth/logout', {
    method: 'POST',
    body: JSON.stringify(refresh_token ? { refresh_token } : {}),
  }).catch(() => null); /* signing out must never fail on a dead session */
}

export function fetchMe() {
  return request('/api/users/me');
}

/** Editable profile fields; the backend merges them into the user document. */
export function updateProfile({ fullName, profile } = {}) {
  const body = {};
  if (fullName !== undefined) body.full_name = fullName;
  if (profile !== undefined) body.profile = profile;
  return request('/api/users/me', { method: 'PATCH', body: JSON.stringify(body) }).then((user) => {
    storeAuthUser(user);
    return user;
  });
}

/**
 * Rotate the password. The backend revokes every refresh token when it does, so
 * the caller must sign the visitor out and send them back to the login page.
 */
export function changePassword({ currentPassword, newPassword }) {
  return request('/api/users/me/password', {
    method: 'POST',
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
  });
}

/**
 * Ask for a reset link. The answer is deliberately the same whether or not the
 * address has an account; `reset_link` is only present in local demo mode.
 */
export function forgotPassword(email) {
  return request('/api/auth/forgot-password', {
    method: 'POST',
    body: JSON.stringify({ email }),
    auth: false,
  });
}

/** Consume a reset link. The backend revokes every session, so drop the local one too. */
export function resetPassword({ token, newPassword }) {
  return request('/api/auth/reset-password', {
    method: 'POST',
    body: JSON.stringify({ token, new_password: newPassword }),
    auth: false,
  }).then((data) => {
    clearSession();
    return data;
  });
}

/* ── Requests ──────────────────────────────────────────────────────────── */

function describeError(data, status) {
  const detail = data && (data.detail || data.message);
  if (typeof detail === 'string' && detail) return detail;
  if (Array.isArray(detail) && detail.length) {
    /* FastAPI validation errors: [{ loc: [...], msg: '...' }, ...] */
    const first = detail[0];
    const field = Array.isArray(first.loc) ? first.loc[first.loc.length - 1] : '';
    return field ? `${field}: ${first.msg}` : String(first.msg || 'Request failed.');
  }
  return `Request failed (${status}).`;
}

async function request(path, options = {}) {
  const { auth = true, headers, ...rest } = options;
  const isForm = rest.body instanceof FormData;
  const sendHeaders = {};
  if (!isForm) sendHeaders['Content-Type'] = 'application/json';
  const token = getToken();
  if (auth && token) sendHeaders.Authorization = `Bearer ${token}`;

  const response = await fetch(path, {
    ...rest,
    headers: { ...sendHeaders, ...(headers || {}) },
  });

  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }

  if (!response.ok) {
    /* An expired or revoked access token ends the visit: the app pages are private. */
    if (response.status === 401 && auth && token) {
      clearSession();
      if (window.location.pathname !== '/login') window.location.assign('/login');
    }
    const error = new Error(describeError(data, response.status));
    error.status = response.status;
    throw error;
  }
  return data;
}

/* ── Case sessions ─────────────────────────────────────────────────────── */

export function createCase() {
  return request('/api/sessions', { method: 'POST' });
}

export function getCase(caseId) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}`);
}

export function listCases() {
  return request('/api/sessions');
}

export function updateCase(caseId, { name, pinned } = {}) {
  const body = {};
  if (name !== undefined) body.name = name;
  if (pinned !== undefined) body.pinned = pinned;
  return request(`/api/sessions/${encodeURIComponent(caseId)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

/** Delete a conversation; `onlyIfEmpty` refuses to remove one that has content. */
export function deleteCase(caseId, onlyIfEmpty = false) {
  const suffix = onlyIfEmpty ? '?only_if_empty=true' : '';
  return request(`/api/sessions/${encodeURIComponent(caseId)}${suffix}`, { method: 'DELETE' });
}

/** A conversation with nothing in it yet — safe to hand back instead of minting another. */
async function findBlankCase() {
  try {
    const rows = (await listCases()).sessions || [];
    const blank = rows.find((row) => !Number(row.messages || 0) && !Number(row.documents || 0));
    return blank ? blank.case_id : null;
  } catch (e) {
    return null;
  }
}

/** Resolve the current case id, reusing the stored one when it still exists. */
export function ensureCase(forceNew = false) {
  if (!forceNew && casePromise) return casePromise;
  casePromise = (async () => {
    if (!forceNew) {
      const stored = getStoredCaseId();
      if (stored) {
        try {
          const snapshot = await getCase(stored);
          return snapshot.case_id || stored;
        } catch (e) {
          clearStoredCaseId();
        }
      }
      // Signed in on another device/browser: adopt the blank case that is
      // already there rather than leaving another empty one behind it.
      const blank = await findBlankCase();
      if (blank) {
        storeCaseId(blank);
        return blank;
      }
    }
    const snapshot = await createCase();
    storeCaseId(snapshot.case_id);
    return snapshot.case_id;
  })();
  return casePromise;
}

export function resetCasePromise() {
  casePromise = null;
}

/* ── Chat ──────────────────────────────────────────────────────────────── */

export function sendChat(caseId, message, provider) {
  const body = { case_id: caseId, message };
  if (provider) body.provider = provider;
  return request('/api/chat', { method: 'POST', body: JSON.stringify(body) });
}

/** Stream chat progress and answer text from the SSE endpoint. */
export async function sendChatStream(caseId, message, provider, onEvent = () => {}) {
  const body = { case_id: caseId, message };
  if (provider) body.provider = provider;
  const token = getToken();
  const response = await fetch('/api/chat/stream', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    let payload = null;
    try { payload = await response.json(); } catch (e) { /* use status below */ }
    if (response.status === 401 && token) {
      clearSession();
      if (window.location.pathname !== '/login') window.location.assign('/login');
    }
    throw new Error(describeError(payload, response.status));
  }
  if (!response.body) throw new Error('Streaming is not supported by this browser.');
  onEvent({
    event: 'status',
    status: 'thinking',
    message: 'Connected to the chat server; preparing your case context',
  });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const dispatch = (frame) => {
    const lines = frame.split(/\r?\n/);
    let event = 'message';
    const data = [];
    lines.forEach((line) => {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    });
    if (!data.length) return;
    try { onEvent({ event, ...JSON.parse(data.join('\n')) }); } catch (e) { /* ignore malformed frame */ }
  };
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    let boundary;
    while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
      const frame = buffer.slice(0, boundary);
      const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)[0];
      buffer = buffer.slice(boundary + separator.length);
      dispatch(frame);
    }
    if (done) break;
  }
}

/* ── Similar cases (FAISS only, no LLM) ────────────────────────────────── */

export function retrieveCases(query, k = 5) {
  return request('/api/cases/retrieve', { method: 'POST', body: JSON.stringify({ query, k }) });
}

/* ── Precedent (past judgement) analysis, export and context ───────────── */

/** Run the document-analysis agent over a precedent's text; returns a report only. */
export function analyzeCaseText(text, meta = {}) {
  return request('/api/cases/analyze', { method: 'POST', body: JSON.stringify({ text, ...meta }) });
}

/** Export a precedent's text (+ optional analysis report) as one downloadable DOCX. */
export function exportCaseDocx(caseId, precedent, report) {
  return request('/api/cases/export', {
    method: 'POST',
    body: JSON.stringify({ case_id: caseId, precedent, report: report || null }),
  });
}

/** Attach a past judgement to the current case as reference precedent, never as the case itself. */
export function addPrecedent(caseId, precedent) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/precedents`, {
    method: 'POST',
    body: JSON.stringify({ precedent }),
  });
}

/* ── Document analysis ─────────────────────────────────────────────────── */

export function analyzeDocument(caseId, file) {
  const form = new FormData();
  form.append('file', file);
  if (caseId) form.append('case_id', caseId);
  return request('/api/analyze', { method: 'POST', body: form });
}

export function saveReportEdits(caseId, documentId, edits) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/documents/${encodeURIComponent(documentId)}/report`, {
    method: 'PUT',
    body: JSON.stringify({ edits }),
  });
}

export function getDocumentText(caseId, documentId) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/documents/${encodeURIComponent(documentId)}/text`);
}

/** Build a Word version of the analysis report; the result is registered for download. */
export function generateAnalysisDocx(caseId, documentId) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/documents/${encodeURIComponent(documentId)}/docx`, {
    method: 'POST',
  });
}

/** Start a new conversation that carries this document and its analysis. */
export function discussDocument(caseId, documentId) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/documents/${encodeURIComponent(documentId)}/discuss`, {
    method: 'POST',
  });
}

/* ── Document generation ───────────────────────────────────────────────── */

export function getGenerationState(caseId) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/generation`);
}

export function getGenerationFields(caseId, generationId) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/generation/${encodeURIComponent(generationId)}/fields`);
}

export function updateGenerationFields(caseId, generationId, values, generate) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/generation/${encodeURIComponent(generationId)}/fields`, {
    method: 'PUT',
    body: JSON.stringify({ values, generate }),
  });
}

export function cancelGeneration(caseId) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/generation/cancel`, { method: 'POST' });
}

export function retryGeneration(caseId) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/generation/retry`, { method: 'POST' });
}

/** Open a new editable draft seeded from a blank template (no field Q&A). */
export function openTemplateDraft(caseId, templateName) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/generation/template`, {
    method: 'POST',
    body: JSON.stringify({ template_name: templateName }),
  });
}

/** Word-style HTML for a completed draft, opened in the side editor. */
export function getDraftDocument(caseId, generationId) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/generation/${encodeURIComponent(generationId)}/document`);
}

/** Save the edited draft as a new DOCX revision on the server. */
export function saveDraftDocument(caseId, generationId, html) {
  return request(`/api/sessions/${encodeURIComponent(caseId)}/generation/${encodeURIComponent(generationId)}/document`, {
    method: 'PUT',
    body: JSON.stringify({ html }),
  });
}

/* ── Generated files ───────────────────────────────────────────────────── */

/** Fetch a generated DOCX with the bearer token, since a plain link cannot send one. */
export function downloadGeneratedDocument(caseId, filename) {
  const token = getToken();
  return fetch(
    `/sessions/${encodeURIComponent(caseId)}/download/${encodeURIComponent(filename)}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
  ).then(async (response) => {
    if (!response.ok) {
      throw new Error(`Download failed (${response.status}). Please sign in again.`);
    }
    return response.blob();
  });
}

/* ── Reports page: finished drafts + open drafting sessions ───────────── */

export function listReports() {
  return request('/api/generation/reports');
}

/* ── Case-law library ─────────────────────────────────────────────────── */

export function getCaseLibraryFilters() {
  return request('/api/case-library/filters');
}

export function searchCaseLibrary(filters = {}) {
  const params = new URLSearchParams();
  Object.entries(filters).forEach(([key, value]) => {
    if (value !== '' && value !== null && value !== undefined) params.set(key, value);
  });
  return request(`/api/case-library?${params.toString()}`);
}

export function getLibraryCase(judgmentId) {
  return request(`/api/case-library/${encodeURIComponent(judgmentId)}`);
}

/** All templates in the Templates folder, with catalogue labels. */
export function listTemplates() {
  return request('/api/generation/templates');
}

/** Download an untouched template DOCX so it can be filled by hand. */
export function downloadBlankTemplate(templateName) {
  const token = getToken();
  return fetch(`/api/generation/templates/${encodeURIComponent(templateName)}/download`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }).then(async (response) => {
    if (!response.ok) {
      throw new Error(`Download failed (${response.status}). Please sign in again.`);
    }
    return response.blob();
  });
}

/** Download a finished draft DOCX by its document id; the server scopes it to this user. */
export function downloadGeneratedDocumentById(documentId) {
  const token = getToken();
  return fetch(`/api/generation/documents/${encodeURIComponent(documentId)}/download`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }).then(async (response) => {
    if (!response.ok) {
      throw new Error(`Download failed (${response.status}). Please sign in again.`);
    }
    return response.blob();
  });
}
