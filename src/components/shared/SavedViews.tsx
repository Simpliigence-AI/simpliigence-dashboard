/**
 * Saved views: name the current filter set ("Overdue Tier 1 reqs") and get it back in one
 * click. A view is the page's query string, kept in this browser per page.
 */
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Bookmark, BookmarkPlus, X } from 'lucide-react';

interface View { name: string; search: string }
const storeKey = (page: string) => `saved-views:${page}`;
function read(page: string): View[] {
  try { return JSON.parse(window.localStorage.getItem(storeKey(page)) || '[]') as View[]; } catch { return []; }
}
function write(page: string, views: View[]) {
  try { window.localStorage.setItem(storeKey(page), JSON.stringify(views)); } catch { /* private mode */ }
}

export function SavedViews({ page }: { page: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [views, setViews] = useState<View[]>(() => read(page));
  const current = location.search;

  const save = () => {
    const name = window.prompt('Name this view', '')?.trim();
    if (!name) return;
    const next = [...views.filter((v) => v.name !== name), { name, search: current }];
    setViews(next); write(page, next);
  };
  const remove = (name: string) => {
    const next = views.filter((v) => v.name !== name);
    setViews(next); write(page, next);
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {views.map((v) => (
        <span key={v.name}
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-semibold ${v.search === current ? 'border-primary bg-primary/10 text-primary' : 'border-line bg-surface text-ink/80 hover:bg-surface-2'}`}>
          <button type="button" onClick={() => navigate({ search: v.search })} className="inline-flex items-center gap-1">
            <Bookmark size={11} /> {v.name}
          </button>
          <button type="button" onClick={() => remove(v.name)} aria-label={`Delete view ${v.name}`} className="text-muted hover:text-rose-600"><X size={11} /></button>
        </span>
      ))}
      <button type="button" onClick={save} disabled={!current}
        title={current ? 'Save these filters as a named view' : 'Set a filter first'}
        className="inline-flex items-center gap-1 rounded-full border border-dashed border-line px-2.5 py-1 text-xs font-semibold text-muted hover:text-primary hover:border-primary disabled:opacity-40">
        <BookmarkPlus size={11} /> Save view
      </button>
    </div>
  );
}
