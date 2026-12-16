import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { isTicketClosed } from '../../lib/ticketStatus';
import { useIncidentProgressChanged } from './incidentProgressBus';

/**
 * Where the incident stands: the stages of its latest deep dive, then resolution. Read from
 * ticket_code_dives. A deep dive is started from Deep Dive from code (the client's code) or from
 * Deep Dive Analysis (the client's org); either one fills this in, and it follows along live.
 * A ticket with no deep dive shows intake and resolution only.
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
// Intake runs until the analysis is ready for the BA (code check and readiness, or the org analysis).
const ORDER: Record<string, number> = { code_check: 0, readiness: 0, ba_gate: 1, scope: 2, analysis: 3, architect_gate: 4, developer: 5 };
const DONE = ['developer', 'rejected'];

interface DiveState { stage: string; error: string | null; pending_action: string | null; source: string | null }

export function IncidentProgress({ ticketId, status }: { ticketId: string; status: string }) {
  const [dive, setDive] = useState<DiveState | null | undefined>(undefined);
  const load = useCallback(() => {
    void supabase.from('ticket_code_dives').select('stage, error, pending_action, source').eq('ticket_id', ticketId)
      .order('created_at', { ascending: false }).limit(1)
      .then(({ data }) => setDive((data?.[0] as DiveState | undefined) ?? null));
  }, [ticketId]);

  useEffect(() => {
    const t = window.setTimeout(load, 0);
    return () => window.clearTimeout(t);
  }, [load]);
  useIncidentProgressChanged(ticketId, load);

  // Follow along while the deep dive is open (steps run in the worker or the org analysis).
  const open = !!dive && !DONE.includes(dive.stage);
  useEffect(() => {
    if (!open) return;
    const t = window.setInterval(load, 5000);
    return () => window.clearInterval(t);
  }, [open, load]);

  const resolved = isTicketClosed(status);
  const at = resolved ? 6 : dive ? (ORDER[dive.stage] ?? 0) : 0;
  const rejected = dive?.stage === 'rejected';
  // An org deep dive has no worker step: it is working while its org analysis runs.
  const working = !!dive && !dive.error && (!!dive.pending_action || (dive.source === 'org' && dive.stage === 'code_check'));
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold text-ink">Incident progress</h4>
        {dive && (
          <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted">
            {dive.source === 'org' ? 'from Deep Dive Analysis (org)' : 'from Deep Dive from code'}
          </span>
        )}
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
              {now && working && <span className="text-[11px] font-normal text-muted">working…</span>}
            </li>
          );
        })}
      </ol>
      {dive === null && (
        <p className="mt-3 text-xs text-muted">
          Not started. Start it from Deep Dive Analysis (the client's org) or Deep Dive from code (the client's code).
        </p>
      )}
    </div>
  );
}
