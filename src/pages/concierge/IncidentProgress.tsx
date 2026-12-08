import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { isTicketClosed } from '../../lib/ticketStatus';

/**
 * Where the incident stands: the stages of its latest code deep dive, then resolution. Read
 * from ticket_code_dives; a ticket with no deep dive shows intake and resolution only.
 */

const STAGES = [
  { key: 'intake', label: 'Intake' },
  { key: 'ba_gate', label: 'BA gate' },
  { key: 'scope', label: 'Scope' },
  { key: 'analysis', label: 'Analysis' },
  { key: 'architect_gate', label: 'Architect gate' },
  { key: 'developer', label: 'Developer' },
  { key: 'resolved', label: 'Resolved' },
];
const ORDER: Record<string, number> = { code_check: 1, readiness: 1, ba_gate: 1, scope: 2, analysis: 3, architect_gate: 4, developer: 5 };

export function IncidentProgress({ ticketId, status }: { ticketId: string; status: string }) {
  const [dive, setDive] = useState<{ stage: string; error: string | null; pending_action: string | null } | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void supabase.from('ticket_code_dives').select('stage, error, pending_action').eq('ticket_id', ticketId)
      .order('created_at', { ascending: false }).limit(1)
      .then(({ data }) => { if (live) setDive((data?.[0] as typeof dive) ?? null); });
    return () => { live = false; };
  }, [ticketId]);

  const resolved = isTicketClosed(status);
  const at = resolved ? 6 : dive ? (ORDER[dive.stage] ?? 1) : 0;
  const rejected = dive?.stage === 'rejected';
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="mb-3 flex items-center gap-2">
        <h4 className="text-sm font-semibold text-ink">Incident progress</h4>
        {dive?.error && <span className="rounded bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold text-rose-700">Step failed</span>}
        {rejected && <span className="rounded bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold text-rose-700">Rejected</span>}
      </div>
      <ol className="flex flex-wrap gap-x-4 gap-y-2 @5xl:flex-col @5xl:gap-2.5">
        {STAGES.map((s, i) => {
          const done = i < at || (resolved && i === 6);
          const now = i === at && !resolved;
          const skipped = !dive && i > 0 && i < 6;
          return (
            <li key={s.key} className={`flex items-center gap-2.5 text-sm ${now ? 'font-semibold text-ink' : done ? 'text-ink' : 'text-muted'} ${skipped ? 'opacity-50' : ''}`}>
              <span className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border-2 ${done
                ? 'border-emerald-500 bg-emerald-500' : now ? 'border-amber-400 bg-amber-400' : 'border-line bg-surface'}`} />
              {s.label}
              {now && dive?.pending_action && <span className="text-[11px] font-normal text-muted">working…</span>}
            </li>
          );
        })}
      </ol>
      {dive === null && <p className="mt-3 text-xs text-muted">No deep dive from code on this ticket.</p>}
    </div>
  );
}
