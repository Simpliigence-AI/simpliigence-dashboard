/** One Azure DevOps work item, read live from ADO each time it is opened. */
import { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import { ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { Badge, Drawer } from '../../components/ui';
import { adoCall, adoTone, type AdoBrief, type AdoItem } from '../../lib/ado';
import { fmtDate } from '../../lib/deliveryPlan';
import { proseClass } from '../../lib/markdown';

// Text only: ADO images need an ADO sign-in, and inline styles break dark mode.
const clean = (html: string) => DOMPurify.sanitize(html, {
  ALLOWED_TAGS: ['p', 'div', 'span', 'br', 'b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'a', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'code', 'pre', 'h1', 'h2', 'h3', 'h4', 'blockquote'],
  ALLOWED_ATTR: ['href'], ALLOWED_URI_REGEXP: /^https?:/i,
});
const openLinks = (e: React.MouseEvent) => {
  const a = (e.target as HTMLElement).closest('a');
  if (a?.href) { e.preventDefault(); window.open(a.href, '_blank', 'noopener,noreferrer'); }
};
const label = 'text-[11px] font-semibold uppercase tracking-wide text-muted';

function Html({ title, html, empty }: { title: string; html: string; empty: string }) {
  const safe = clean(html);
  const blank = !safe.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, '').trim();
  return (
    <div>
      <div className={label}>{title}</div>
      {blank ? <div className="mt-1 text-sm text-muted">{empty}</div> : <div className={`mt-1 ${proseClass}`} onClick={openLinks} dangerouslySetInnerHTML={{ __html: safe }} />}
    </div>
  );
}

function Items({ title, items, empty }: { title: string; items: AdoBrief[]; empty: string }) {
  return (
    <div>
      <div className={label}>{title}</div>
      {!items.length ? <div className="mt-1 text-sm text-muted">{empty}</div> : (
        <ul className="mt-1 space-y-1 text-sm">
          {items.map((c) => (
            <li key={c.id} className="flex items-center gap-2">
              <a href={c.url} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate text-ink hover:text-primary">{c.id} {c.title}</a>
              <span className="ml-auto shrink-0 text-xs text-muted">{c.assignedTo ?? 'Unassigned'}</span>
              <Badge variant={adoTone(c.state)}>{c.state}</Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function AdoItemPanel({ planId, storyId, id, onLoaded }: { planId: string; storyId?: string; id?: number; onLoaded?: (i: AdoItem) => void }) {
  const [item, setItem] = useState<AdoItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    adoCall<{ item: AdoItem }>('item', storyId ? { planId, storyId } : { planId, id })
      .then((r) => { if (live) { setItem(r.item); setError(null); onLoaded?.(r.item); } })
      .catch((e) => { if (live) setError((e as Error).message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [planId, storyId, id, n]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!item && loading) return <div className="flex items-center gap-2 py-3 text-sm text-muted"><Loader2 size={14} className="animate-spin" /> Reading from Azure DevOps…</div>;
  const refresh = (
    <button onClick={() => { setLoading(true); setN((x) => x + 1); }} disabled={loading} className="inline-flex items-center gap-1 text-xs font-semibold text-primary disabled:opacity-50">
      <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Refresh
    </button>
  );
  if (error || !item) return <div className="flex flex-wrap items-center gap-3 rounded-lg border border-rose/30 bg-rose/5 px-3 py-2 text-sm text-rose">{error ?? 'Not found'} {refresh}</div>;
  const closed = ['closed', 'done', 'completed'].includes(item.state.toLowerCase());
  const pct = closed ? 100 : item.tasks.length ? Math.round((item.tasksDone / item.tasks.length) * 100) : null;
  const facts: [string, string][] = [
    ['Complete', pct == null ? 'No tasks to measure' : closed ? '100%' : `${pct}% of tasks`],
    ['Sprint', item.sprint ?? 'Not in a sprint'], ['Assigned to', item.assignedTo ?? 'Unassigned'], ['Board column', item.boardColumn ?? '—'],
    ['Story points', item.storyPoints == null ? '—' : String(item.storyPoints)], ['Priority', item.priority == null ? '—' : String(item.priority)],
    ['Parent', item.parent ? `${item.parent.id} ${item.parent.title}` : 'None'],
    ['Last change', item.changedAt ? `${fmtDate(item.changedAt.slice(0, 10))}${item.changedBy ? ` by ${item.changedBy}` : ''}` : '—'],
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted">{item.type} {item.id}</span>
        <Badge variant={adoTone(item.state)}>{item.state}</Badge>
        <span className="ml-auto flex items-center gap-3">
          {refresh}
          <a href={item.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-primary"><ExternalLink size={12} /> Open in ADO</a>
        </span>
      </div>
      <div className="text-sm font-semibold text-ink">{item.title}</div>
      <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-3">
        {facts.map(([k, v]) => <div key={k} className="min-w-0"><dt className={label}>{k}</dt><dd className="text-sm text-ink break-words">{v}</dd></div>)}
      </dl>
      <Html title="Description" html={item.description} empty="No description in ADO." />
      <Html title="Acceptance criteria" html={item.acceptanceCriteria} empty="None in ADO." />
      <Items title={`Bugs (${item.bugsOpen} open of ${item.bugs.length})`} items={item.bugs} empty="No bugs linked in ADO." />
      <Items title={`Tasks (${item.tasksDone} done of ${item.tasks.length})`} items={item.tasks} empty="No tasks under this story in ADO." />
      {item.comments.length > 0 && (
        <div>
          <div className={label}>Latest comments</div>
          <ul className="mt-1 space-y-2">
            {item.comments.map((c) => (
              <li key={c.id} className="border-t border-line/50 pt-2">
                <div className="text-xs text-muted">{c.by ?? 'Unknown'}{c.at ? ` · ${fmtDate(c.at.slice(0, 10))}` : ''}</div>
                <div className={proseClass} onClick={openLinks} dangerouslySetInnerHTML={{ __html: clean(c.text) }} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {item.tags.length > 0 && <div className="flex flex-wrap gap-1.5">{item.tags.map((t) => <Badge key={t} variant="neutral">{t}</Badge>)}</div>}
    </div>
  );
}

export function AdoItemDrawer({ planId, storyId, id, onClose, onLoaded }: { planId: string; storyId?: string; id?: number; onClose: () => void; onLoaded?: (i: AdoItem) => void }) {
  return (
    <Drawer open onClose={onClose} title="Azure DevOps item" width="max-w-3xl">
      <AdoItemPanel key={storyId ?? id} planId={planId} storyId={storyId} id={id} onLoaded={onLoaded} />
    </Drawer>
  );
}
