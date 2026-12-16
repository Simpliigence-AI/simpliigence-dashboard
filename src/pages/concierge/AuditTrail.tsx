import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bot, Building2, Cog, Download, Loader2, RefreshCw, User } from 'lucide-react';
import { supabase } from '../../lib/supabase';

/**
 * Everything done on a ticket, newest first, and who did it: a person, an AI agent (with the
 * person who asked for it), the client, or the system (email sync, automation, the ADLC worker).
 * Built in the database by ticket_audit_trail(), from the ticket's field-change log and the
 * records each part of the ticket keeps.
 */

type ActorType = 'person' | 'agent' | 'client' | 'system';
interface Row {
  at: string; actor_type: ActorType; actor: string; on_behalf_of: string | null;
  area: string; action: string; detail: string | null;
}

const KINDS: { key: ActorType; label: string; icon: typeof User; tone: string }[] = [
  { key: 'person', label: 'People', icon: User, tone: 'bg-sky-100 text-sky-800' },
  { key: 'agent', label: 'AI agent', icon: Bot, tone: 'bg-violet-100 text-violet-800' },
  { key: 'client', label: 'Client', icon: Building2, tone: 'bg-emerald-100 text-emerald-800' },
  { key: 'system', label: 'System', icon: Cog, tone: 'bg-surface-2 text-muted' },
];
const kindOf = (k: string) => KINDS.find((x) => x.key === k) ?? KINDS[3];

const fmt = (iso: string) => new Date(iso).toLocaleString(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

function toCsv(rows: Row[]): string {
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['When', 'Done by', 'Who', 'On behalf of', 'Area', 'Action', 'Detail'];
  return [head.map(q).join(','),
    ...rows.map((r) => [r.at, kindOf(r.actor_type).label, r.actor, r.on_behalf_of, r.area, r.action, r.detail].map(q).join(','))]
    .join('\n');
}

export function AuditTrail({ ticketId, ticketNumber }: { ticketId: string; ticketNumber: number | string }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [show, setShow] = useState<Set<ActorType>>(new Set(KINDS.map((k) => k.key)));

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error: err } = await supabase.rpc('ticket_audit_trail', { p_ticket_id: ticketId });
    setLoading(false);
    if (err) { setError(err.message); return; }
    setError(null);
    setRows((data ?? []) as Row[]);
  }, [ticketId]);

  useEffect(() => { const t = window.setTimeout(() => { void load(); }, 0); return () => window.clearTimeout(t); }, [load]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    (rows ?? []).forEach((r) => { c[r.actor_type] = (c[r.actor_type] ?? 0) + 1; });
    return c;
  }, [rows]);
  const visible = (rows ?? []).filter((r) => show.has(r.actor_type));

  const toggle = (k: ActorType) => setShow((s) => {
    const n = new Set(s);
    if (n.has(k)) n.delete(k); else n.add(k);
    return n.size ? n : new Set(KINDS.map((x) => x.key));
  });

  const exportCsv = () => {
    const blob = new Blob([toCsv(visible)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `Ticket ${ticketNumber} audit trail.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div>
      <div className="flex flex-wrap items-center gap-1.5">
        {KINDS.map((k) => {
          const Icon = k.icon;
          const on = show.has(k.key);
          return (
            <button key={k.key} type="button" onClick={() => toggle(k.key)}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${on ? `${k.tone} border-transparent` : 'border-line text-muted/70 line-through'}`}>
              <Icon size={12} /> {k.label} {counts[k.key] ?? 0}
            </button>
          );
        })}
        <span className="ml-auto flex items-center gap-2 text-xs">
          <button type="button" className="inline-flex items-center gap-1 text-primary hover:underline" onClick={() => void load()}>
            {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Refresh
          </button>
          <button type="button" className="inline-flex items-center gap-1 text-primary hover:underline disabled:opacity-50"
            disabled={!visible.length} onClick={exportCsv}>
            <Download size={12} /> Export CSV
          </button>
        </span>
      </div>

      {error && <div className="mt-2 text-xs text-red-600">{error}</div>}
      {rows && rows.length === 0 && !error && <div className="mt-2 text-xs italic text-muted">Nothing recorded yet.</div>}

      {visible.length > 0 && (
        <ol className="mt-2 divide-y divide-line rounded border border-line bg-surface">
          {visible.map((r, i) => {
            const k = kindOf(r.actor_type);
            const Icon = k.icon;
            return (
              <li key={i} className="flex gap-3 px-3 py-2 text-xs">
                <span className="w-24 shrink-0 text-muted">{fmt(r.at)}</span>
                <span className={`inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 font-medium ${k.tone}`} title={k.label}>
                  <Icon size={11} /> {k.label}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-ink">
                    <span className="font-medium">{r.action}</span>
                    <span className="text-muted"> · {r.area}</span>
                  </div>
                  <div className="text-muted">
                    {r.actor}{r.on_behalf_of && <> · asked by <span className="text-ink/80">{r.on_behalf_of}</span></>}
                  </div>
                  {r.detail && <div className="mt-0.5 break-words text-ink/80">{r.detail}</div>}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <p className="mt-2 text-[11px] text-muted">
        Field changes on the ticket are recorded from 8 Dec 2026; mail, notes, hours, attachments and AI work show their full history.
      </p>
    </div>
  );
}
