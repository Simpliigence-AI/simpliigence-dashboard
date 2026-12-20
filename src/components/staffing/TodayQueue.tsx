/**
 * "Needs action today" queue at the top of India Demand.
 *
 * The table below lists every live role; this panel answers the question a TA asks
 * first thing in the morning: which roles need me right now, and what do I do about
 * them? It ranks the live roles that are not on track and puts the next action on
 * each row, so nobody has to scan the full table or open a role to act on it.
 *
 * Order (worst first):
 *   1. Overdue          — past the close-by date (or 30+ days open with no date)
 *   2. Offer stage      — a candidate is selected / has an offer: close it out
 *   3. Needs a push     — due within 7 days, 15+ days open, or no update for 7+ days
 *   4. Interviewing     — keep the momentum
 * Within a group, the oldest role first.
 */
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Send, Sparkles, ArrowRight, CheckCircle2, Inbox } from 'lucide-react';
import type { StaffingRow, StaffingStatus } from '../../types/staffing';
import { ARCHIVED_STATUSES } from '../../types/staffing';
import { ReqHealthBadge } from './ReqHealthBadge';
import { IndiaMatchingResumesButton } from './MatchingResumes';
import { JobCodeChip } from './JobCodeChip';
import { healthRowClass } from '../../lib/reqHealthStyle';

const STATUS_CHOICES: StaffingStatus[] = ['Open', 'In Progress', 'On Hold', 'Closed Won', 'Closed Lost', 'Cancelled'];
const COLLAPSE_KEY = 'india-demand-today-collapsed';
const PAGE = 8;

function rank(r: StaffingRow): number {
  const h = r.health;
  if (h.health === 'overdue') return 0;
  if (h.health === 'fast' && h.label === 'Offer stage') return 1;
  if (h.health === 'push') return 2;
  if (h.health === 'fast') return 3;
  return 9;
}

export interface TodayQueueProps {
  /** Live rows after the page filters. */
  rows: StaffingRow[];
  /** Latest status line per requisition id, for context on each row. */
  latestStatus: Map<string, { date: string; text: string }>;
  hasJd: (reqId: string) => boolean;
  onOpenJd: (reqId: string) => void;
  onSendVendor: (reqId: string) => void;
  onChangeStatus: (reqId: string, status: StaffingStatus) => void;
  onQuickStatus: (reqId: string, text: string) => void;
  onShowInTable: (reqId: string) => void;
}

export function TodayQueue({ rows, latestStatus, hasJd, onOpenJd, onSendVendor, onChangeStatus, onQuickStatus, onShowInTable }: TodayQueueProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { return false; }
  });
  const [showAll, setShowAll] = useState(false);

  const queue = useMemo(() => rows
    .filter((r) => !ARCHIVED_STATUSES.includes(r.statusField) && rank(r) < 9)
    .sort((a, b) => rank(a) - rank(b) || b.ageing - a.ageing), [rows]);

  const counts = useMemo(() => {
    const c = { overdue: 0, offer: 0, push: 0, interviewing: 0 };
    for (const r of queue) {
      const k = rank(r);
      if (k === 0) c.overdue++; else if (k === 1) c.offer++; else if (k === 2) c.push++; else c.interviewing++;
    }
    return c;
  }, [queue]);

  const toggle = () => {
    setCollapsed((v) => {
      try { localStorage.setItem(COLLAPSE_KEY, v ? '0' : '1'); } catch { /* private mode */ }
      return !v;
    });
  };

  const visible = showAll ? queue : queue.slice(0, PAGE);

  return (
    <section className="mb-6 rounded-xl border border-line bg-surface shadow-sm" aria-label="Needs action today">
      <button type="button" onClick={toggle}
        className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-surface-2/50 rounded-t-xl">
        <Inbox size={16} className="text-primary" aria-hidden="true" />
        <span className="text-sm font-bold text-ink">Needs action today</span>
        <span className="text-xs text-muted tabular-nums">
          {queue.length === 0 ? 'All roles on track' : (
            <>
              {counts.overdue > 0 && <span className="text-rose-700 font-semibold">{counts.overdue} overdue</span>}
              {counts.offer > 0 && <> · <span className="text-emerald-700 font-semibold">{counts.offer} at offer</span></>}
              {counts.push > 0 && <> · <span className="text-amber-700 font-semibold">{counts.push} need a push</span></>}
              {counts.interviewing > 0 && <> · <span className="text-emerald-700">{counts.interviewing} interviewing</span></>}
            </>
          )}
        </span>
        <span className="flex-1" />
        {collapsed ? <ChevronDown size={16} className="text-muted" /> : <ChevronUp size={16} className="text-muted" />}
      </button>

      {!collapsed && (
        queue.length === 0 ? (
          <div className="flex items-center gap-2 px-4 pb-4 text-sm text-muted">
            <CheckCircle2 size={16} className="text-emerald-600" /> Nothing overdue, stuck or waiting on an offer.
          </div>
        ) : (
          <div className="border-t border-line/60">
            <ul className="divide-y divide-line/40">
              {visible.map((r) => {
                const last = latestStatus.get(r.id);
                return (
                  <li key={r.id} className={`flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 ${healthRowClass(r.health)}`}>
                    <div className="min-w-[110px]"><ReqHealthBadge info={r.health} /></div>
                    <div className="flex-1 min-w-[220px]">
                      <div className="flex items-center gap-2">
                        {r.jobCode && <JobCodeChip code={r.jobCode} />}
                        <button type="button" onClick={() => onShowInTable(r.id)}
                          className="text-sm font-semibold text-ink hover:text-primary hover:underline text-left truncate max-w-[320px]"
                          title="Show this role in the table">
                          {r.requisition}
                        </button>
                      </div>
                      <div className="text-[11px] text-muted truncate max-w-[480px]">
                        {r.account} · {r.openPositions} open · {r.ageing}d old
                        {last ? <> · <span title={last.text}>{last.date.slice(5)}: {last.text}</span></> : ' · no status yet'}
                      </div>
                    </div>
                    <input
                      placeholder="Status update, Enter to save"
                      aria-label={`Status update for ${r.requisition}`}
                      className="w-56 h-8 px-2 text-xs border border-line rounded bg-surface focus:outline-none focus:ring-2 focus:ring-primary/40"
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter') return;
                        const el = e.currentTarget;
                        if (el.value.trim()) { onQuickStatus(r.id, el.value); el.value = ''; }
                      }}
                    />
                    <div className="flex items-center gap-1">
                      <button type="button" onClick={() => onOpenJd(r.id)}
                        className="inline-flex items-center gap-1 h-8 px-2 rounded border border-line text-xs font-medium hover:bg-amber-50 hover:border-amber-300"
                        title={hasJd(r.id) ? 'Open the JD to share it' : 'Generate the JD'}>
                        <Sparkles size={13} className="text-amber-600" /> {hasJd(r.id) ? 'Share JD' : 'Create JD'}
                      </button>
                      <IndiaMatchingResumesButton requisitionId={r.id} className="h-8" />
                      <button type="button" onClick={() => onSendVendor(r.id)}
                        className="inline-flex items-center gap-1 h-8 px-2 rounded border border-line text-xs font-medium hover:bg-primary/10 hover:border-primary/40"
                        title="Send to vendor — request candidates">
                        <Send size={13} className="text-primary" /> Vendors
                      </button>
                      <select
                        value={r.statusField}
                        onChange={(e) => onChangeStatus(r.id, e.target.value as StaffingStatus)}
                        aria-label={`Status of ${r.requisition}`}
                        className="h-8 px-2 rounded border border-line text-xs bg-surface"
                        title="Move the role to another status">
                        {STATUS_CHOICES.map((s) => <option key={s} value={s}>{s}</option>)}
                      </select>
                    </div>
                  </li>
                );
              })}
            </ul>
            {queue.length > PAGE && (
              <button type="button" onClick={() => setShowAll((v) => !v)}
                className="w-full flex items-center justify-center gap-1 px-4 py-2 text-xs font-semibold text-primary hover:bg-surface-2/50 rounded-b-xl">
                {showAll ? 'Show fewer' : <>Show all {queue.length} <ArrowRight size={12} /></>}
              </button>
            )}
          </div>
        )
      )}
    </section>
  );
}
