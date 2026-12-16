import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, Search, X } from 'lucide-react';
import { Badge, Button } from '../../components/ui';
import { TICKET_TYPE_LABEL, TICKET_TYPE_LABEL_FR, type ConciergeTicket } from '../../store/useConciergeStore';
import { useIsPartner } from '../../lib/partner';
import { isTicketClosed, isTicketOpen, isTicketStatus } from '../../lib/ticketStatus';
import { ticketBillMonthKey } from './billMonth';

/**
 * The Tickets tab: quick views, filters and search above tickets grouped by account in sections
 * that collapse. On a wide screen a click previews the ticket on the right (Open ticket opens it
 * in full); on a narrow screen a click opens it straight away. Selection for bulk actions is
 * kept by the page.
 */

type View = 'open' | 'unassigned' | 'mine' | 'high' | 'on_hold' | 'resolved' | 'all';
const VIEWS: { key: View; label: string; test: (t: ConciergeTicket, me: string) => boolean }[] = [
  { key: 'open', label: 'All open', test: (t) => isTicketOpen(t.status) },
  { key: 'unassigned', label: 'Unassigned', test: (t) => isTicketOpen(t.status) && !t.assigneeEmail },
  { key: 'mine', label: 'Mine', test: (t, me) => isTicketOpen(t.status) && (t.assigneeEmail ?? '').toLowerCase() === me },
  { key: 'high', label: 'High priority', test: (t) => isTicketOpen(t.status) && ['high', 'urgent'].includes((t.priority ?? '').toLowerCase()) },
  { key: 'on_hold', label: 'On hold', test: (t) => isTicketStatus(t.status, 'On Hold') },
  { key: 'resolved', label: 'Resolved', test: (t) => isTicketClosed(t.status) },
  { key: 'all', label: 'All', test: () => true },
];

const VIEW_KEY = 'concierge-tickets-view';
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—');
const priVariant = (p: string | null) => (['high', 'urgent'].includes((p ?? '').toLowerCase()) ? 'danger' : (p ?? '').toLowerCase() === 'low' ? 'neutral' : 'warning');
const statusVariant = (s: string) => (isTicketStatus(s, 'Open') || isTicketStatus(s, 'Escalated') ? 'danger' : isTicketClosed(s) ? 'success' : 'warning');
const who = (email: string | null) => (email ? email.split('@')[0] : null);

const billMonthLabel = (m: string) => {
  const [y, mo] = m.split('-');
  return new Date(Number(y), Number(mo) - 1, 1).toLocaleString('en-US', { month: 'short', year: '2-digit' });
};

function useWide() {
  const q = '(min-width: 1280px)';
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const on = () => setWide(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return wide;
}

export function TicketsBoard({ tickets, me, selected, onToggleTicket, onToggleGroup, onOpen }: {
  tickets: ConciergeTicket[];
  me: string;
  selected: ReadonlySet<string>;
  onToggleTicket: (id: string, next: boolean) => void;
  onToggleGroup: (ids: string[], next: boolean) => void;
  onOpen: (id: string) => void;
}) {
  const isPartner = useIsPartner();
  const [view, setView] = useState<View>(() => {
    try { return (window.localStorage.getItem(VIEW_KEY) as View) || 'open'; } catch { return 'open'; }
  });
  const [q, setQ] = useState('');
  const [assignee, setAssignee] = useState('');
  const [account, setAccount] = useState('');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const wide = useWide();

  useEffect(() => { try { window.localStorage.setItem(VIEW_KEY, view); } catch { /* ignore */ } }, [view]);

  const counts = useMemo(() => Object.fromEntries(VIEWS.map((v) => [v.key, tickets.filter((t) => v.test(t, me)).length])), [tickets, me]);
  const assignees = useMemo(() => [...new Set(tickets.map((t) => t.assigneeEmail).filter(Boolean) as string[])].sort(), [tickets]);
  const accounts = useMemo(() => [...new Set(tickets.map((t) => t.account))].sort(), [tickets]);

  const shown = useMemo(() => {
    const test = VIEWS.find((v) => v.key === view)!.test;
    const needle = q.trim().toLowerCase();
    return tickets.filter((t) => test(t, me)
      && (!assignee || (assignee === '__none' ? !t.assigneeEmail : t.assigneeEmail === assignee))
      && (!account || t.account === account)
      && (!needle || `${t.ticketNumber} ${t.subject} ${t.account} ${t.assigneeEmail ?? ''}`.toLowerCase().includes(needle)));
  }, [tickets, view, q, assignee, account, me]);

  const groups = useMemo(() => {
    const m = new Map<string, ConciergeTicket[]>();
    for (const t of shown) m.set(t.account || 'No account', [...(m.get(t.account || 'No account') ?? []), t]);
    return [...m.entries()].map(([name, ts]) => ({ name, tickets: ts.sort((a, b) => b.createdTime.localeCompare(a.createdTime)) }))
      .sort((a, b) => b.tickets.length - a.tickets.length || a.name.localeCompare(b.name));
  }, [shown]);

  const preview = previewId ? tickets.find((t) => t.id === previewId) ?? null : null;
  const click = (id: string) => (wide ? setPreviewId(id) : onOpen(id));
  const toggleGroup = (name: string) => setClosed((s) => { const n = new Set(s); if (n.has(name)) n.delete(name); else n.add(name); return n; });
  const sel = 'h-9 rounded-lg border border-line bg-surface px-2.5 text-sm text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Ticket views">
        {VIEWS.map((v) => (
          <button key={v.key} type="button" role="tab" aria-selected={view === v.key} onClick={() => setView(v.key)}
            className={`h-8 rounded-full border px-3 text-xs font-semibold transition-colors ${view === v.key
              ? 'border-primary bg-primary text-white' : 'border-line bg-surface text-muted hover:bg-surface-2'}`}>
            {v.label} <span className={view === v.key ? 'text-white/80' : 'text-muted/70'}>{counts[v.key]}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface p-3 shadow-sm">
        <label className="relative min-w-[220px] flex-1">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted/70" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search number, subject, account, assignee"
            aria-label="Search tickets" className={`${sel} w-full pl-8`} />
        </label>
        <select aria-label="Account" value={account} onChange={(e) => setAccount(e.target.value)} className={sel}>
          <option value="">All accounts</option>
          {accounts.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
        <select aria-label="Assignee" value={assignee} onChange={(e) => setAssignee(e.target.value)} className={sel}>
          <option value="">Anyone</option>
          <option value="__none">Unassigned</option>
          {assignees.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
        {(q || assignee || account) && (
          <button type="button" className="text-xs font-medium text-primary hover:underline" onClick={() => { setQ(''); setAssignee(''); setAccount(''); }}>
            Clear filters
          </button>
        )}
        <span className="ml-auto flex gap-3 text-xs">
          <button type="button" className="text-primary hover:underline" onClick={() => setClosed(new Set(groups.map((g) => g.name)))}>Collapse all</button>
          <button type="button" className="text-primary hover:underline" onClick={() => setClosed(new Set())}>Expand all</button>
        </span>
      </div>

      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1 space-y-3">
          {groups.length === 0 && (
            <div className="rounded-xl border border-dashed border-line bg-surface p-8 text-center text-sm text-muted">No tickets in this view.</div>
          )}
          {groups.map((g) => {
            const ids = g.tickets.map((t) => t.id);
            const selHere = ids.filter((id) => selected.has(id)).length;
            const open = !closed.has(g.name);
            return (
              <section key={g.name} className="overflow-hidden rounded-xl border border-line bg-surface shadow-sm">
                <div className="flex items-center gap-3 px-4 py-3">
                  <input type="checkbox" aria-label={`Select all ${g.name} tickets`}
                    checked={selHere > 0 && selHere === ids.length}
                    ref={(el) => { if (el) el.indeterminate = selHere > 0 && selHere < ids.length; }}
                    onChange={(e) => onToggleGroup(ids, e.target.checked)}
                    className="h-3.5 w-3.5 cursor-pointer rounded border-line accent-primary" />
                  <button type="button" aria-expanded={open} onClick={() => toggleGroup(g.name)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left">
                    {open ? <ChevronDown size={16} className="text-muted" /> : <ChevronRight size={16} className="text-muted" />}
                    <h3 className="truncate text-sm font-semibold text-ink">{g.name}</h3>
                    <span className="text-xs text-muted">{g.tickets.length} ticket{g.tickets.length === 1 ? '' : 's'}</span>
                    {selHere > 0 && <Badge variant="info">{selHere} selected</Badge>}
                  </button>
                </div>
                <div className={`grid transition-[grid-template-rows] duration-200 ease-out ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
                  <div className="overflow-hidden">
                    <div className="overflow-x-auto border-t border-line/60">
                      <table className={`w-full ${isPartner ? 'min-w-[740px]' : 'min-w-[836px]'} table-fixed text-sm`}>
                        <colgroup><col className="w-10" /><col /><col className="w-28" /><col className="w-28" /><col className="w-24" /><col className="w-36" /><col className="w-20" />{!isPartner && <col className="w-24" />}</colgroup>
                        <thead>
                          <tr className="text-left text-[11px] font-semibold uppercase tracking-wide text-muted">
                            <th className="w-10 px-4 py-2" />
                            <th className="py-2 pr-4">Ticket</th>
                            <th className="py-2 pr-4">Ticket type</th>
                            <th className="py-2 pr-4">Status</th>
                            <th className="py-2 pr-4">Priority</th>
                            <th className="py-2 pr-4">Assignee</th>
                            <th className="py-2 pr-4">Opened</th>
                            {!isPartner && <th className="py-2 pr-4">Bill in</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {g.tickets.map((t) => (
                            <tr key={t.id} onClick={() => click(t.id)}
                              className={`cursor-pointer border-t border-line/40 hover:bg-surface-2/70 ${previewId === t.id ? 'bg-primary/10' : selected.has(t.id) ? 'bg-primary/5' : ''}`}>
                              <td className="px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
                                <input type="checkbox" checked={selected.has(t.id)} aria-label={`Select ticket ${t.ticketNumber}`}
                                  onChange={(e) => onToggleTicket(t.id, e.target.checked)}
                                  className="h-3.5 w-3.5 cursor-pointer rounded border-line accent-primary" />
                              </td>
                              <td className="py-2.5 pr-4">
                                <span className="mr-1.5 font-mono text-xs text-muted">#{t.ticketNumber}</span>
                                <span className="font-medium text-ink">{t.subject}</span>
                              </td>
                              <td className="py-2.5 pr-4">{t.ticketType ? <Badge variant={t.ticketType === 'bug' ? 'danger' : t.ticketType === 'change' ? 'info' : 'warning'}>{(isPartner ? TICKET_TYPE_LABEL_FR : TICKET_TYPE_LABEL)[t.ticketType]}</Badge> : <span className="text-xs text-muted">—</span>}</td>
                              <td className="py-2.5 pr-4"><Badge variant={statusVariant(t.status)}>{t.status}</Badge></td>
                              <td className="py-2.5 pr-4"><Badge variant={priVariant(t.priority)}>{t.priority ?? 'None'}</Badge></td>
                              <td className="truncate py-2.5 pr-4 text-xs">{who(t.assigneeEmail) ?? <span className="font-medium text-amber-700">Unassigned</span>}</td>
                              <td className="whitespace-nowrap py-2.5 pr-4 text-xs text-muted">{fmtDate(t.createdTime)}</td>
                              {!isPartner && (
                                <td
                                  className={`whitespace-nowrap py-2.5 pr-4 text-xs ${t.billingMonth ? 'text-ink/80' : 'text-muted/70'}`}
                                  title={t.billingMonth ? 'Billing month set on the ticket' : 'No billing month set — billed in the month it was raised'}
                                >
                                  {(() => { const m = ticketBillMonthKey(t); return m ? billMonthLabel(m) : '—'; })()}
                                </td>
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </section>
            );
          })}
        </div>

        {wide && (
          <aside aria-label="Ticket preview" className="sticky top-4 w-[380px] shrink-0 rounded-xl border border-line bg-surface p-4 shadow-sm">
            {preview ? (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Badge variant={statusVariant(preview.status)}>{preview.status}</Badge>
                  <Badge variant={priVariant(preview.priority)}>{preview.priority ?? 'No priority'}</Badge>
                  <button type="button" aria-label="Close preview" onClick={() => setPreviewId(null)} className="ml-auto rounded p-1 text-muted hover:bg-surface-2">
                    <X size={14} />
                  </button>
                </div>
                <h3 className="text-base font-semibold leading-snug text-ink">#{preview.ticketNumber} {preview.subject}</h3>
                <dl className="grid grid-cols-[96px_1fr] gap-x-3 gap-y-1.5 text-sm">
                  <dt className="text-muted">Account</dt><dd className="text-ink">{preview.account || '—'}</dd>
                  <dt className="text-muted">Assignee</dt><dd>{preview.assigneeEmail ?? <span className="text-amber-700">Unassigned</span>}</dd>
                  <dt className="text-muted">Opened</dt><dd>{new Date(preview.createdTime).toLocaleString()}</dd>
                  <dt className="text-muted">From</dt><dd className="truncate">{preview.senderName ?? preview.senderEmail ?? preview.source}</dd>
                  <dt className="text-muted">Hours</dt><dd>{preview.hoursLogged.toFixed(1)}h{preview.estimatedHours != null ? ` of ${preview.estimatedHours}h` : ''}</dd>
                </dl>
                {preview.description && (
                  <p className="line-clamp-[8] whitespace-pre-wrap border-t border-line pt-3 text-sm text-ink/80">{preview.description}</p>
                )}
                <div className="flex gap-2 pt-1">
                  <Button size="sm" onClick={() => onOpen(preview.id)}><ExternalLink size={13} /> Open ticket</Button>
                </div>
              </div>
            ) : (
              <p className="py-10 text-center text-sm text-muted">Select a ticket to preview it here.</p>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
