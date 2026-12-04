import React, { useEffect, useState } from 'react';
import { BookOpen, Search, ChevronLeft, ChevronRight, X, LoaderCircle, Scale, CalendarDays } from 'lucide-react';
import AppSidebar from '../components/AppSidebar';
import { getCaseLibraryFilters, getLibraryCase, searchCaseLibrary } from '../api/client';

const PAGE_SIZE = 10;
const years = Array.from({ length: 27 }, (_, index) => 2026 - index);

export default function CaseLibraryPage() {
  const [facets, setFacets] = useState({ courts: [], journals: [], categories: [], total: 0 });
  const [query, setQuery] = useState('');
  const [court, setCourt] = useState('');
  const [year, setYear] = useState('');
  const [journal, setJournal] = useState('');
  const [category, setCategory] = useState('');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState({ items: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    let active = true;
    getCaseLibraryFilters()
      .then((data) => { if (active) setFacets(data); })
      .catch((e) => { if (active) setError(e.message || 'Could not load case library filters.'); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError('');
      searchCaseLibrary({ q: query, court, year, journal, category, page, page_size: PAGE_SIZE })
        .then((data) => { if (active) setResult(data); })
        .catch((e) => { if (active) setError(e.message || 'Could not search cases.'); })
        .finally(() => { if (active) setLoading(false); });
    }, 250);
    return () => { active = false; window.clearTimeout(timer); };
  }, [query, court, year, journal, category, page]);

  const changeFilter = (setter) => (event) => {
    setter(event.target.value);
    setPage(1);
  };

  const openCase = async (row) => {
    setSelected({ ...row, full_description: '' });
    setDetailLoading(true);
    try {
      const full = await getLibraryCase(row.judgment_id);
      setSelected(full);
    } catch (e) {
      setSelected({ ...row, full_description: e.message || 'Could not load case text.' });
    } finally {
      setDetailLoading(false);
    }
  };

  const firstItem = result.total ? (page - 1) * PAGE_SIZE + 1 : 0;
  const lastItem = Math.min(page * PAGE_SIZE, result.total);
  const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
  const selectClass = 'min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-700 outline-none transition focus:border-green-400 focus:ring-2 focus:ring-green-50';

  return (
    <div className="flex h-full min-h-screen overflow-hidden bg-page text-slate-800 antialiased">
      <AppSidebar activeCaseId={null} />
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center justify-between border-b border-slate-200 bg-white/90 px-6 md:px-8">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-green-100 bg-green-50 text-green-700"><BookOpen className="h-4 w-4" /></div>
            <div>
              <h1 className="text-[15px] font-semibold text-slate-900">Case Library</h1>
              <p className="text-xs text-slate-500">Search Pakistani judgments and precedents</p>
            </div>
          </div>
          <span className="hidden rounded-full border border-slate-200 bg-white px-3 py-1 text-xs text-slate-500 sm:inline-flex">{facets.total.toLocaleString()} cases</span>
        </header>

        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto flex max-w-6xl flex-col gap-5 px-5 py-7 md:px-8">
            <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm md:p-5">
              <label className="relative block">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input value={query} onChange={(e) => { setQuery(e.target.value); setPage(1); }} placeholder="Search citation or case name…" className="w-full rounded-xl border border-slate-200 bg-slate-50 py-3 pl-10 pr-4 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-green-400 focus:bg-white focus:ring-2 focus:ring-green-50" />
              </label>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="flex min-w-0 flex-col gap-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                  Court
                  <select value={court} onChange={changeFilter(setCourt)} className={selectClass}>
                    <option value="">All courts</option>
                    {facets.courts.map((item) => <option key={item} value={item}>{item}</option>)}
                  </select>
                </label>
                <label className="flex min-w-0 flex-col gap-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                  Year
                  <select value={year} onChange={changeFilter(setYear)} className={selectClass}>
                    <option value="">All years</option>
                    {years.map((item) => <option key={item} value={item}>{item}</option>)}
                  </select>
                </label>
                <label className="flex min-w-0 flex-col gap-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                  Journal
                  <select value={journal} onChange={changeFilter(setJournal)} className={selectClass}>
                    <option value="">All journals</option>
                    {facets.journals.map((item) => <option key={item} value={item}>{item}</option>)}
                  </select>
                </label>
                <label className="flex min-w-0 flex-col gap-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                  Category
                  <select value={category} onChange={changeFilter(setCategory)} className={selectClass}>
                    <option value="">All categories</option>
                    {facets.categories.map((item) => <option key={item} value={item}>{item}</option>)}
                  </select>
                </label>
              </div>
            </section>

            <div className="flex items-center justify-between px-1">
              <p className="text-sm text-slate-500" aria-live="polite">
                {loading ? 'Searching cases…' : result.total ? `Showing ${firstItem}–${lastItem} of ${result.total.toLocaleString()} cases` : 'No cases found'}
              </p>
              {(query || court || year || journal || category) && <button onClick={() => { setQuery(''); setCourt(''); setYear(''); setJournal(''); setCategory(''); setPage(1); }} className="inline-flex items-center gap-1 text-xs font-medium text-green-700 hover:text-green-800"><X className="h-3.5 w-3.5" /> Clear filters</button>}
            </div>

            {error && <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">{error}</div>}

            {loading ? (
              <div className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white py-16 text-sm text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin text-green-600" /> Loading cases…</div>
            ) : result.items.length ? (
              <div className="flex flex-col gap-3">
                {result.items.map((item) => (
                  <button key={item.judgment_id} onClick={() => openCase(item)} className="group rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm transition hover:-translate-y-0.5 hover:border-green-200 hover:shadow-md md:p-5">
                    <div className="flex items-start gap-3">
                      <div className="mt-0.5 hidden h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-green-50 text-green-700 sm:flex"><Scale className="h-4 w-4" /></div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="font-semibold text-slate-900 group-hover:text-green-800">{item.citation || 'Citation unavailable'}</h2>
                          {item.year && <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">{item.year}</span>}
                        </div>
                        <p className="mt-1 line-clamp-2 text-sm leading-relaxed text-slate-600">{item.case_name || 'Case name unavailable'}</p>
                        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
                          {item.court && <span>{item.court}</span>}
                          {item.journal && <span className="inline-flex items-center gap-1"><BookOpen className="h-3 w-3" />{item.journal}</span>}
                          {item.category && <span>{item.category}</span>}
                        </div>
                      </div>
                      <span className="hidden shrink-0 text-xs font-medium text-green-700 sm:block">Read judgment →</span>
                    </div>
                  </button>
                ))}
                <div className="flex items-center justify-between rounded-2xl border border-slate-200 bg-white px-4 py-3">
                  <span className="text-xs text-slate-500">Page {page} of {totalPages}</span>
                  <div className="flex gap-2">
                    <button disabled={page <= 1} onClick={() => setPage((value) => value - 1)} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"><ChevronLeft className="h-3.5 w-3.5" /> Previous</button>
                    <button disabled={page >= totalPages} onClick={() => setPage((value) => value + 1)} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40">Next <ChevronRight className="h-3.5 w-3.5" /></button>
                  </div>
                </div>
              </div>
            ) : !error ? (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center">
                <CalendarDays className="mx-auto h-7 w-7 text-slate-300" />
                <p className="mt-3 text-sm font-medium text-slate-700">No matching judgments</p>
                <p className="mt-1 text-xs text-slate-500">Try changing the citation, court, year, journal, or category filter.</p>
              </div>
            ) : null}
          </div>
        </div>
      </main>

      {selected && (
        <div className="fixed inset-0 z-50 flex items-stretch justify-end bg-slate-950/35" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setSelected(null); }}>
          <section role="dialog" aria-modal="true" aria-label="Case judgment" className="flex h-full w-full max-w-3xl flex-col bg-white shadow-2xl">
            <header className="flex shrink-0 items-start justify-between gap-4 border-b border-slate-200 px-5 py-4 md:px-7">
              <div className="min-w-0">
                <p className="text-xs font-medium uppercase tracking-wide text-green-700">{selected.court}{selected.year ? ` · ${selected.year}` : ''}{selected.journal ? ` · ${selected.journal}` : ''}</p>
                <h2 className="mt-1 text-lg font-semibold text-slate-900">{selected.citation || selected.case_name}</h2>
                <p className="mt-1 text-sm text-slate-500">{selected.case_name}</p>
              </div>
              <button onClick={() => setSelected(null)} aria-label="Close case" className="rounded-lg p-2 text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
            </header>
            <div className="flex-1 overflow-y-auto px-5 py-5 md:px-7">
              {detailLoading ? <div className="flex items-center gap-2 py-8 text-sm text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin text-green-600" /> Loading judgment…</div> : <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-7 text-slate-700">{selected.full_description}</pre>}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
