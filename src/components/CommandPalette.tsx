/**
 * ⌘K / Ctrl+K finder. Lists every page the viewer can see (same data as the sidebar), and
 * from two typed characters also finds records already loaded in the app — requisitions,
 * candidates and Concierge tickets — but only of the kinds whose page the viewer can open.
 * Arrow keys + Enter to go.
 */
import { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Search, CornerDownLeft, ExternalLink, ClipboardList, User, Headset } from 'lucide-react';
import { useStaffingStore } from '../store/useStaffingStore';
import { useConciergeStore } from '../store/useConciergeStore';
import { NAV_ACCENT, type NavGroup, type NavItem } from '../lib/navConfig';

interface Row { group: NavGroup; item: NavItem }
interface RecordRow { kind: 'req' | 'candidate' | 'ticket'; id: string; title: string; sub: string; to: string }
const RECORD_ICON = { req: ClipboardList, candidate: User, ticket: Headset } as const;
const MAX_RECORDS = 8;

export function CommandPalette({ groups, onClose }: { groups: NavGroup[]; onClose: () => void }) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const rows: Row[] = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = groups.flatMap((group) => group.items.map((item) => ({ group, item })));
    // One row per destination (Project Plans can sit in two groups).
    const seen = new Set<string>();
    const unique = all.filter((r) => {
      const k = r.item.to ?? r.item.href ?? r.item.label;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (!q) return unique;
    const words = q.split(/\s+/);
    return unique
      .map((r) => {
        const hay = `${r.item.label} ${r.group.label} ${r.item.desc ?? ''} ${r.item.keywords ?? ''}`.toLowerCase();
        if (!words.every((w) => hay.includes(w))) return null;
        const label = r.item.label.toLowerCase();
        const score = label.startsWith(q) ? 0 : label.includes(q) ? 1 : 2;
        return { r, score };
      })
      .filter((x): x is { r: Row; score: number } => x !== null)
      .sort((a, b) => a.score - b.score)
      .map((x) => x.r);
  }, [groups, query]);

  const requisitions = useStaffingStore((s) => s.requisitions);
  const accounts = useStaffingStore((s) => s.accounts);
  const candidates = useStaffingStore((s) => s.candidates);
  const tickets = useConciergeStore((s) => s.tickets);
  const canOpen = useMemo(() => new Set(groups.flatMap((g) => g.items.map((i) => i.to).filter(Boolean) as string[])), [groups]);

  const records: RecordRow[] = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length < 2) return [];
    const words = q.split(/\s+/);
    const hit = (hay: string) => { const h = hay.toLowerCase(); return words.every((w) => h.includes(w)); };
    const out: RecordRow[] = [];
    if (canOpen.has('/india-staffing')) {
      const acctName = new Map(accounts.map((a) => [a.id, a.name]));
      for (const r of requisitions) {
        if (out.length >= MAX_RECORDS) break;
        const acct = acctName.get(r.account_id) ?? '';
        if (hit(`${r.title} ${r.job_code ?? ''} ${acct}`)) {
          out.push({ kind: 'req', id: r.id, title: r.title, sub: `Requisition · ${r.job_code ?? ''} ${acct} · ${r.status_field}`,
            to: `/india-staffing?account=${encodeURIComponent(acct)}` });
        }
      }
    }
    if (canOpen.has('/candidates')) {
      let n = 0;
      for (const c of candidates) {
        if (n >= MAX_RECORDS) break;
        if (c.name && hit(c.name)) {
          n++;
          out.push({ kind: 'candidate', id: c.id, title: c.name, sub: `Candidate · ${c.experience || c.stage}`,
            to: `/candidates?q=${encodeURIComponent(c.name)}` });
        }
      }
    }
    if (canOpen.has('/concierge')) {
      let n = 0;
      for (const t of tickets) {
        if (n >= MAX_RECORDS) break;
        if (hit(`${t.ticketNumber} ${t.subject} ${t.account ?? ''}`)) {
          n++;
          out.push({ kind: 'ticket', id: t.id, title: `#${t.ticketNumber} ${t.subject}`, sub: `Concierge ticket · ${t.account ?? ''} · ${t.status}`,
            to: `/concierge?ticket=${t.id}` });
        }
      }
    }
    return out;
  }, [query, canOpen, requisitions, accounts, candidates, tickets]);

  const total = rows.length + records.length;
  const active = Math.min(cursor, Math.max(total - 1, 0));
  const goIndex = (i: number) => {
    if (i < rows.length) { go(rows[i]); return; }
    const rec = records[i - rows.length];
    if (rec) { navigate(rec.to); onClose(); }
  };

  const go = (row: Row | undefined) => {
    if (!row) return;
    if (row.item.href) window.open(row.item.href, '_blank', 'noopener,noreferrer');
    else if (row.item.to) navigate(row.item.to);
    onClose();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setCursor(Math.min(active + 1, total - 1)); scrollTo(active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setCursor(Math.max(active - 1, 0)); scrollTo(active - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); goIndex(active); }
    else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
  };
  const scrollTo = (i: number) => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-row="${i}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-start justify-center bg-black/50 backdrop-blur-[2px] px-4 pt-[12vh]"
      onMouseDown={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Go to page"
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-line bg-surface shadow-[0_24px_64px_rgba(0,0,0,0.35)] overflow-hidden"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-4 border-b border-line">
          <Search size={18} className="text-muted flex-shrink-0" />
          <input
            autoFocus
            value={query}
            onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
            onKeyDown={onKeyDown}
            placeholder="Go to a page, or find a role, candidate or ticket…"
            className="flex-1 bg-transparent py-4 text-[0.9375rem] text-ink placeholder:text-muted !outline-none !border-0 !shadow-none !ring-0"
          />
          <kbd className="text-[10px] font-semibold text-muted border border-line rounded px-1.5 py-0.5">Esc</kbd>
        </div>
        <div ref={listRef} className="max-h-[50vh] overflow-y-auto py-2">
          {total === 0 && (
            <div className="px-4 py-8 text-center text-sm text-muted">Nothing matches “{query}”.</div>
          )}
          {rows.map((row, i) => {
            const Icon = row.item.icon;
            const a = NAV_ACCENT[row.group.accent];
            const isActive = i === active;
            return (
              <button
                key={`${row.group.key}-${row.item.to ?? row.item.href}`}
                type="button"
                data-row={i}
                onMouseEnter={() => setCursor(i)}
                onClick={() => go(row)}
                className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${isActive ? 'bg-surface-2' : ''}`}
              >
                <span className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 ${a.chip}`}>
                  <Icon size={16} />
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-semibold text-ink truncate">{row.item.label}</span>
                  <span className="block text-xs text-muted truncate">{row.group.label}{row.item.desc ? ` · ${row.item.desc}` : ''}</span>
                </span>
                {row.item.href
                  ? <ExternalLink size={14} className="text-muted flex-shrink-0" />
                  : isActive && <CornerDownLeft size={14} className="text-muted flex-shrink-0" />}
              </button>
            );
          })}
          {records.length > 0 && (
            <div className="px-4 pt-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-muted">Records</div>
          )}
          {records.map((rec, j) => {
            const i = rows.length + j;
            const Icon = RECORD_ICON[rec.kind];
            const isActive = i === active;
            return (
              <button key={`${rec.kind}-${rec.id}`} type="button" data-row={i}
                onMouseEnter={() => setCursor(i)} onClick={() => goIndex(i)}
                className={`w-full flex items-center gap-3 px-4 py-2 text-left transition-colors ${isActive ? 'bg-surface-2' : ''}`}>
                <span className="w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 bg-surface-2 text-ink/70"><Icon size={15} /></span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-semibold text-ink truncate">{rec.title}</span>
                  <span className="block text-xs text-muted truncate">{rec.sub}</span>
                </span>
                {isActive && <CornerDownLeft size={14} className="text-muted flex-shrink-0" />}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
