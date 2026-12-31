/** My Time by dragging: drop work on a day, then set the hours. Saved as drafts until the week is submitted. */
import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useAuthStore } from '../store/useAuthStore';
import { useTimeEntryStore } from '../store/useTimeEntryStore';
import { useConciergeStore } from '../store/useConciergeStore';
import { usePipelineStore } from '../store';
import { useCarryStore, type CarryItem } from '../store/useCarryStore';
import { useTimeProjectOptions, type TimeProjectOption } from '../lib/useTimeProjectOptions';
import type { TimeEntry } from '../types/timeEntry';
import { BoardHead, Chip, Strip } from './parts';
import { Drag, Drop } from './dnd';

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const monday = (offset: number) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() || 7) - 1) + offset * 7); return d; };
const day = (start: Date, i: number) => { const d = new Date(start); d.setDate(d.getDate() + i); return d; };
const msg = (e: unknown) => (e as { message?: string })?.message ?? 'The save was refused.';
const NO_EXTRA: string[] = [];
/** Approved time and time mirrored from Zoho are changed on the full page, where the approval rules are shown. */
const locked = (e: TimeEntry) => e.status === 'approved' || e.source === 'zoho_people';

export default function TimeBoard() {
  const me = useAuthStore((s) => s.currentUser?.email?.toLowerCase() ?? '');
  const { entries, addEntry, updateEntry, deleteEntry } = useTimeEntryStore();
  const options = useTimeProjectOptions(NO_EXTRA);
  const tickets = useConciergeStore((s) => s.tickets);
  const projects = usePipelineStore((s) => s.projects);
  const { say, fail } = useCarryStore();
  const [offset, setOffset] = useState(0);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);

  const start = useMemo(() => monday(offset), [offset]);
  const mine = useMemo(() => entries.filter((e) => e.employeeEmail.toLowerCase() === me), [entries, me]);
  const days = Array.from({ length: 7 }, (_, i) => day(start, i)).map((d) => ({ date: d, key: iso(d), list: mine.filter((e) => e.workDate === iso(d)) })).filter((d, i) => i < 5 || d.list.length > 0);
  const week = days.flatMap((d) => d.list);
  const total = week.reduce((n, e) => n + e.hours, 0);
  const open = week.filter((e) => e.status === 'draft' || e.status === 'rejected');

  const suggested = useMemo(() => {
    const seen = new Map<string, TimeProjectOption>();
    const byName = new Map(options.map((o) => [o.name, o]));
    const extra = pick ? byName.get(pick) : undefined;
    if (extra) seen.set(extra.name, extra);
    for (const e of [...mine].sort((a, b) => b.workDate.localeCompare(a.workDate))) { const o = byName.get(e.projectName); if (o) seen.set(o.name, o); if (seen.size >= 7) break; }
    return [...seen.values()];
  }, [options, mine, pick]);

  const add = async (o: TimeProjectOption, date: string, hours: number, notes = '') => {
    try {
      const e = await addEntry({ employeeEmail: me, workDate: date, projectId: o.id, projectName: o.name, hours, billable: o.billable, notes, status: 'draft' });
      say(`${hours} h on ${o.name} added as a draft`, () => deleteEntry(e.id));
    } catch (e) { fail(`Not saved: ${msg(e)}`); }
  };
  const drop = async (item: CarryItem, date: string) => {
    if (item.kind === 'time') {
      const e = mine.find((x) => x.id === item.id);
      if (!e || e.workDate === date) return;
      const prev = e.workDate;
      try { await updateEntry(e.id, { workDate: date }); say(`${e.projectName} moved`, () => updateEntry(e.id, { workDate: prev })); } catch (err) { fail(`Not moved: ${msg(err)}`); }
      return;
    }
    if (item.kind === 'ticket') {
      const t = tickets.find((x) => x.id === item.id);
      const o = t && options.find((x) => x.name.toLowerCase() === `${t.account} concierge`.toLowerCase());
      if (!t || !o) { fail(`There is no Concierge project for ${t?.account || 'this ticket'} on the timesheet.`); return; }
      await add(o, date, 1, `#${t.ticketNumber} ${t.subject}`.slice(0, 200));
      return;
    }
    const p = item.kind === 'project' ? projects.find((x) => x.id === item.id) : null;
    const o = item.kind === 'project' ? options.find((x) => x.id === item.id || x.name === p?.name) : options.find((x) => x.name === item.id);
    if (!o) { fail(`${item.label} cannot take time. Pick it from the full My Time page.`); return; }
    await add(o, date, item.kind === 'project' ? 4 : 2);
  };
  const step = async (e: TimeEntry, by: number) => {
    const hours = Math.min(24, Math.max(0.5, e.hours + by));
    if (hours === e.hours) return;
    try { await updateEntry(e.id, { hours }); } catch (err) { fail(`Hours not saved: ${msg(err)}`); }
  };
  const remove = async (e: TimeEntry) => {
    await deleteEntry(e.id);
    say(`${e.projectName} removed`, async () => { await addEntry({ employeeEmail: me, workDate: e.workDate, projectId: e.projectId, projectName: e.projectName, hours: e.hours, billable: e.billable, notes: e.notes, status: 'draft' }); });
  };
  const submit = async () => {
    setBusy(true);
    let done = 0;
    try { for (const e of open) { await updateEntry(e.id, { status: 'submitted', submittedAt: new Date().toISOString(), rejectReason: null }); done++; } say(`${done} ${done === 1 ? 'entry' : 'entries'} submitted for approval`); }
    catch (e) { fail(`${done} of ${open.length} submitted. ${msg(e)}`); }
    finally { setBusy(false); }
  };

  const nav = 'grid h-11 w-11 place-items-center rounded-[10px] bg-surface text-ink hover:bg-brand-soft';
  return (
    <div>
      <BoardHead title="My Time" sub="Drag work onto a day, then use plus and minus to set the hours.">
        <button type="button" className={nav} aria-label="Previous week" onClick={() => setOffset(offset - 1)}><ChevronLeft size={18} /></button>
        <span className="min-w-36 text-center text-sm font-bold text-ink">{start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – {day(start, 6).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
        <button type="button" className={nav} aria-label="Next week" onClick={() => setOffset(offset + 1)}><ChevronRight size={18} /></button>
      </BoardHead>
      <Strip label="Drag onto a day">
        {suggested.map((o) => <Chip key={o.name} item={{ kind: 'timeproject', id: o.name, label: o.name }} tone={o.source === 'internal' ? 'amber' : o.source === 'concierge' ? 'blue' : 'navy'} />)}
        <select aria-label="Another project" value={pick} onChange={(e) => setPick(e.target.value)} className="h-11 max-w-56 rounded-xl px-3 text-sm">
          <option value="">Another project…</option>{options.map((o) => <option key={o.name}>{o.name}</option>)}
        </select>
      </Strip>
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(170px,1fr))]">
        {days.map((d) => {
          const sum = d.list.reduce((n, e) => n + e.hours, 0);
          return (
            <Drop key={d.key} id={`day:${d.key}`} accepts={['timeproject', 'time', 'ticket', 'project']} onDrop={(i) => drop(i, d.key)} className="min-h-[380px] rounded-2xl bg-surface-2 p-3.5">
              <div className="mb-3 flex justify-between text-[0.95rem] font-bold text-ink">
                <span>{d.date.toLocaleDateString('en-US', { weekday: 'short' })} <span className="font-medium text-muted">{d.date.getDate()}</span></span>
                <span className={`tabular-nums ${sum > 10 ? 'text-rose' : 'text-muted'}`}>{sum} h</span>
              </div>
              <div className="space-y-2">
                {d.list.map((e) => {
                  const lock = locked(e), internal = /^(internal|learning|leave|holiday|presales)/i.test(e.projectName);
                  const btn = 'grid h-8 w-8 place-items-center rounded-lg bg-[#ffffffe6] text-base font-bold text-[#1F4A90] hover:bg-[#fff]';
                  return (
                    <Drag key={e.id} item={{ kind: 'time', id: e.id, label: e.projectName }} disabled={lock}
                      className={`flex flex-col justify-between gap-2 rounded-xl p-3 ${internal ? 'bg-[#FFB422] text-[#0E2340]' : e.projectName.endsWith(' Concierge') ? 'bg-[#1F4A90] text-white' : 'bg-[#0E2340] text-white ring-1 ring-white/10'}`}>
                      <div style={{ minHeight: `${Math.min(8, e.hours) * 13}px` }}>
                        <div className="text-[13px] font-semibold leading-snug">{e.projectName}</div>
                        {e.notes && <div className="mt-0.5 line-clamp-2 text-xs opacity-85">{e.notes}</div>}
                      </div>
                      <div className="flex items-center gap-1.5 text-sm font-bold" onPointerDown={(x) => x.stopPropagation()} onKeyDown={(x) => x.stopPropagation()}>
                        {!lock && <button type="button" className={btn} aria-label="Half an hour less" onClick={() => void step(e, -0.5)}>−</button>}
                        <span className="min-w-9 text-center tabular-nums">{e.hours} h</span>
                        {!lock && <button type="button" className={btn} aria-label="Half an hour more" onClick={() => void step(e, 0.5)}>+</button>}
                        <span className="ml-auto text-xs font-semibold capitalize">{e.status}</span>
                        {(e.status === 'draft' || e.status === 'rejected') && !lock && <button type="button" aria-label={`Remove ${e.projectName}`} className="grid h-8 w-6 place-items-center" onClick={() => void remove(e)}><X size={14} /></button>}
                      </div>
                    </Drag>
                  );
                })}
              </div>
            </Drop>
          );
        })}
      </div>
      <div className="mt-6 flex flex-wrap items-center gap-4">
        <div className="h-3.5 flex-1 basis-64 rounded-full bg-surface-2"><div className="h-3.5 rounded-full bg-[#FFB422]" style={{ width: `${Math.min(100, (total / 40) * 100)}%` }} /></div>
        <b className="text-ink">{total} of 40 h</b>
        <button type="button" disabled={busy || open.length === 0} onClick={() => void submit()} className="h-11 rounded-[10px] bg-primary px-5 text-sm font-semibold text-white hover:bg-primary-dark disabled:opacity-50">
          {open.length ? `Submit ${open.length} ${open.length === 1 ? 'draft' : 'drafts'}` : 'Nothing to submit'}
        </button>
      </div>
    </div>
  );
}
