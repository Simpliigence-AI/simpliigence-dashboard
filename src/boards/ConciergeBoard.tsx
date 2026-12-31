/** Concierge tickets by status. Drag to change status, or drop on a person to assign. */
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useConciergeStore, type ConciergeTicket } from '../store/useConciergeStore';
import { useAuthStore } from '../store/useAuthStore';
import { useCarryStore, type CarryItem } from '../store/useCarryStore';
import { isTicketClosed, isTicketOpen, isTicketStatus } from '../lib/ticketStatus';
import { BoardHead, Chip, Line, Pill, SmallDialog, Stop, Strip, WorkCard, type PillTone } from './parts';
import { Drop } from './dnd';

const LANES = ['Open', 'Escalated', 'On Hold', 'Resolved'] as const;
type Lane = (typeof LANES)[number];
const RECENT = 14 * 86400_000;
const laneOf = (t: ConciergeTicket): Lane | null => (isTicketClosed(t.status) ? 'Resolved' : LANES.find((l) => isTicketStatus(t.status, l)) ?? null);
const pri = (p: string | null): { tone: PillTone; text: string } => {
  const v = (p ?? 'medium').toLowerCase();
  return { tone: v === 'high' || v === 'urgent' ? 'bad' : v === 'low' ? 'info' : 'warn', text: v[0].toUpperCase() + v.slice(1) };
};

export default function ConciergeBoard() {
  const navigate = useNavigate();
  const { tickets, loading, loadFromSupabase, updateTicket, resolveTicket } = useConciergeStore();
  const directory = useAuthStore((s) => s.directory);
  const me = useAuthStore((s) => s.currentUser?.email?.toLowerCase() ?? '');
  const { say, fail } = useCarryStore();
  const [resolving, setResolving] = useState<ConciergeTicket | null>(null);
  const [note, setNote] = useState('');
  const [account, setAccount] = useState('');
  const [now] = useState(() => Date.now());

  useEffect(() => {
    void loadFromSupabase();
    const t = setInterval(() => void loadFromSupabase(), 30_000);
    return () => clearInterval(t);
  }, [loadFromSupabase]);

  const name = (email: string | null) => (email ? directory[email.toLowerCase()]?.fullName || email.split('@')[0] : null);
  const accounts = useMemo(() => [...new Set(tickets.map((t) => t.account).filter(Boolean))].sort(), [tickets]);
  const shown = useMemo(() => tickets.filter((t) => (!account || t.account === account)
    && (isTicketOpen(t.status) || (isTicketClosed(t.status) && !!t.resolvedAt && now - new Date(t.resolvedAt).getTime() < RECENT))), [tickets, account, now]);
  const people = useMemo(() => {
    const m = new Map<string, number>(me ? [[me, 0]] : []);
    for (const t of tickets) { const e = t.assigneeEmail?.toLowerCase(); if (e) m.set(e, (m.get(e) ?? 0) + (isTicketOpen(t.status) ? 1 : 0)); }
    return [...m].sort((a, b) => b[1] - a[1]);
  }, [tickets, me]);

  /** updateTicket logs a refused save instead of throwing, so check that the change landed. */
  const save = async (id: string, patch: { status?: string; assigneeEmail?: string | null }) => {
    await updateTicket(id, patch);
    const t = useConciergeStore.getState().tickets.find((x) => x.id === id);
    const ok = !!t && Object.entries(patch).every(([k, v]) => (t as unknown as Record<string, unknown>)[k] === v);
    if (!ok) fail('That ticket could not be updated. Try again, or open it.');
    return ok;
  };
  const move = async (item: CarryItem, lane: Lane) => {
    const t = tickets.find((x) => x.id === item.id);
    if (!t || laneOf(t) === lane) return;
    if (lane === 'Resolved') { setNote(t.resolution ?? ''); setResolving(t); return; }
    const prev = t.status;
    if (await save(t.id, { status: lane })) say(`#${t.ticketNumber} moved to ${lane}`, async () => { await save(t.id, { status: prev }); });
  };
  const assign = async (ticketId: string, email: string) => {
    const t = tickets.find((x) => x.id === ticketId);
    if (!t || t.assigneeEmail?.toLowerCase() === email) return;
    const prev = t.assigneeEmail;
    if (await save(t.id, { assigneeEmail: email })) say(`#${t.ticketNumber} assigned to ${name(email)}`, async () => { await save(t.id, { assigneeEmail: prev }); });
  };
  const resolve = async () => {
    const t = resolving; if (!t) return;
    const prev = { status: t.status, resolution: t.resolution };
    setResolving(null);
    await resolveTicket(t.id, note.trim());
    if (!isTicketClosed(useConciergeStore.getState().tickets.find((x) => x.id === t.id)?.status)) { fail(`#${t.ticketNumber} could not be resolved. Try again, or open it.`); return; }
    say(`#${t.ticketNumber} resolved`, () => updateTicket(t.id, prev));
  };

  return (
    <div>
      <BoardHead title="Concierge" sub="Drag a ticket to change its status, or drop it on a person to assign it.">
        <select aria-label="Account" value={account} onChange={(e) => setAccount(e.target.value)} className="h-11 max-w-56 rounded-[10px] px-3 text-sm">
          <option value="">All accounts</option>{accounts.map((a) => <option key={a}>{a}</option>)}
        </select>
      </BoardHead>
      <Strip label="Assign to">
        {people.slice(0, 10).map(([email, n]) => (
          <Chip key={email} item={{ kind: 'person', id: `email:${email}`, label: name(email) ?? email }} meta={`${n} open`} tone={email === me ? 'amber' : 'blue'} drop={{ accepts: ['ticket'], onDrop: (i) => assign(i.id, email) }} />
        ))}
      </Strip>
      {loading && tickets.length === 0 ? <p className="py-16 text-center text-sm text-muted">Loading tickets…</p> : (
        <Line min={240}>
          {LANES.map((lane, i) => {
            const cards = shown.filter((t) => laneOf(t) === lane);
            return (
              <Stop key={lane} id={`lane:${lane}`} name={lane === 'Resolved' ? 'Resolved, last 14 days' : lane} count={cards.length} last={i === LANES.length - 1} accepts={['ticket']} onDrop={(it) => move(it, lane)}>
                {cards.map((t) => {
                  const p = pri(t.priority);
                  return (
                    <Drop key={t.id} id={`ticket:${t.id}`} accepts={['person']} className="rounded-xl"
                      onDrop={(it) => { if (it.id.startsWith('email:')) return assign(t.id, it.id.slice(6)); fail('Pick the person from the Concierge screen to assign a ticket.'); }}>
                      <WorkCard item={{ kind: 'ticket', id: t.id, label: `#${t.ticketNumber} ${t.subject}`, sub: t.account }} top={t.account || 'No account'} title={t.subject || `#${t.ticketNumber}`}
                        onOpen={() => navigate(`/concierge?ticket=${t.id}`)}
                        next={lane !== 'Resolved' ? { label: 'Resolve', go: () => void move({ kind: 'ticket', id: t.id, label: '' }, 'Resolved') } : undefined}>
                        <Pill tone={p.tone}>{p.text}</Pill><span>{name(t.assigneeEmail) ?? 'Unassigned'}</span>
                      </WorkCard>
                    </Drop>
                  );
                })}
              </Stop>
            );
          })}
        </Line>
      )}
      {resolving && (
        <SmallDialog title={`Resolve #${resolving.ticketNumber}`} saveLabel="Resolve ticket" onClose={() => setResolving(null)} onSave={() => void resolve()}>
          <label className="text-sm font-semibold">What fixed it?
            <textarea autoFocus value={note} onChange={(e) => setNote(e.target.value)} rows={4} className="mt-1.5 w-full rounded-[10px] p-3 text-sm font-normal" />
          </label>
        </SmallDialog>
      )}
    </div>
  );
}
