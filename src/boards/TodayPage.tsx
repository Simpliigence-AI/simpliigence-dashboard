/** Today: one board per person, made of panels they arrange by dragging. Every number is live. */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { GripVertical } from 'lucide-react';
import { usePipelineStore } from '../store';
import { useAuthStore } from '../store/useAuthStore';
import { useConciergeStore } from '../store/useConciergeStore';
import { useStaffingStore } from '../store/useStaffingStore';
import { useTimeEntryStore } from '../store/useTimeEntryStore';
import { useNavSections } from '../hooks/useNavSections';
import { placeBefore, useSavedList } from '../lib/newLook';
import { PROJECT_STAGES, isCurrentProject, stageOf } from '../lib/projectStage';
import { isTicketOpen, isTicketStatus } from '../lib/ticketStatus';
import { computeReqHealth, daysSince } from '../lib/reqHealth';
import { fmtDay, fmtTime, loadEvents, type CalendarEvent } from '../lib/deliveryHome';
import { ARCHIVED_STATUSES } from '../types/staffing';
import type { CarryItem } from '../store/useCarryStore';
import { BoardHead } from './parts';
import { Drag, Drop } from './dnd';

const PANELS = ['needs', 'week', 'stages', 'tickets', 'meet', 'roles'];
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function Bars({ rows, dark }: { rows: [string, number, string][]; dark?: boolean }) {
  const max = Math.max(1, ...rows.map((r) => r[1]));
  return <div className="space-y-2.5">{rows.map(([n, v, c]) => (
    <div key={n} className="grid grid-cols-[104px_1fr_32px] items-center gap-2.5 text-[13px] font-semibold">
      <span>{n}</span><span className={`h-3 rounded-full ${dark ? 'bg-white/15' : 'bg-surface-2'}`}><span className="block h-3 rounded-full" style={{ width: `${(v / max) * 100}%`, background: c }} /></span><span className="text-right tabular-nums">{v}</span>
    </div>
  ))}</div>;
}

const goLiveIn = (d: number) => (d === 0 ? 'Goes live today' : `Goes live in ${d} ${d === 1 ? 'day' : 'days'}`);

export default function TodayPage() {
  const user = useAuthStore((s) => s.currentUser);
  const me = user?.email?.toLowerCase() ?? '';
  const projects = usePipelineStore((s) => s.projects);
  const { tickets, loadFromSupabase } = useConciergeStore();
  const { requisitions, candidates, statuses, accounts } = useStaffingStore();
  const entries = useTimeEntryStore((s) => s.entries);
  const paths = useNavSections().flatMap((g) => g.items.map((i) => i.to));
  const can = { projects: paths.includes('/projects') && !!user?.isAdmin, tickets: paths.includes('/concierge'), roles: paths.includes('/india-staffing'), meet: paths.includes('/delivery-home') };
  const [order, setOrder] = useSavedList('panels', PANELS);
  const [events, setEvents] = useState<CalendarEvent[] | null>(null);
  const [noEvents, setNoEvents] = useState(false);

  useEffect(() => { void loadFromSupabase(); }, [loadFromSupabase]);
  useEffect(() => {
    if (!can.meet) return;
    let alive = true;
    loadEvents({ fromIso: new Date().toISOString() }).then((e) => { if (alive) setEvents(e.filter((x) => !x.isCancelled && !x.isAllDay && x.projectId).slice(0, 5)); }).catch(() => { if (alive) setNoEvents(true); });
    return () => { alive = false; };
  }, [can.meet]);

  const roles = useMemo(() => {
    const acct = new Map(accounts.map((a) => [a.id, a.name]));
    const stages = new Map<string, string[]>(), last = new Map<string, string>();
    for (const c of candidates) if (c.requisition_id) stages.set(c.requisition_id, [...(stages.get(c.requisition_id) ?? []), c.stage]);
    for (const s of statuses) if (s.status_date > (last.get(s.requisition_id) ?? '')) last.set(s.requisition_id, s.status_date);
    return requisitions.filter((r) => !ARCHIVED_STATUSES.includes(r.status_field)).map((r) => ({ r, account: acct.get(r.account_id) ?? '',
      h: computeReqHealth({ statusField: r.status_field || 'Open', closeByDate: r.close_by_date || '', ageing: Math.max(0, daysSince(r.start_date) ?? 0), candidateStages: stages.get(r.id) ?? [], lastStatusDate: last.get(r.id) ?? '' }) }));
  }, [requisitions, candidates, statuses, accounts]);

  const current = projects.filter(isCurrentProject);
  const open = tickets.filter((t) => isTicketOpen(t.status));
  const high = (p: string | null) => ['high', 'urgent'].includes((p ?? '').toLowerCase());
  const needs: { item: CarryItem; why: string; bad: boolean }[] = [
    ...(can.tickets ? open.filter((t) => (t.assigneeEmail ?? '').toLowerCase() === me && high(t.priority)).slice(0, 2).map((t) => ({ item: { kind: 'ticket' as const, id: t.id, label: `#${t.ticketNumber} ${t.subject}`, sub: t.account }, why: 'High priority, assigned to you', bad: true })) : []),
    ...(can.tickets ? open.filter((t) => !t.assigneeEmail && high(t.priority)).slice(0, 2).map((t) => ({ item: { kind: 'ticket' as const, id: t.id, label: `#${t.ticketNumber} ${t.subject}`, sub: t.account }, why: 'High priority, unassigned', bad: true })) : []),
    ...(can.projects ? current.filter((p) => { const d = daysSince(p.goLiveDate); return d != null && d <= 0 && d > -15 && stageOf(p) !== 'Live'; }).slice(0, 2).map((p) => ({ item: { kind: 'project' as const, id: p.id, label: p.name }, why: goLiveIn(-(daysSince(p.goLiveDate) ?? 0)), bad: false })) : []),
    ...(can.roles ? roles.filter((x) => x.h.health === 'overdue').slice(0, 2).map((x) => ({ item: { kind: 'role' as const, id: x.r.id, label: x.r.title, sub: x.account }, why: `${x.account}: ${x.h.label.toLowerCase()}`, bad: true })) : []),
  ];
  const mon = new Date(); mon.setDate(mon.getDate() - ((mon.getDay() || 7) - 1));
  const sun = new Date(mon); sun.setDate(sun.getDate() + 6);
  const hours = entries.filter((e) => e.employeeEmail.toLowerCase() === me && e.workDate >= iso(mon) && e.workDate <= iso(sun)).reduce((n, e) => n + e.hours, 0);

  const panels: Record<string, { title: string; cls: string; show: boolean; body: ReactNode }> = {
    needs: { title: 'Needs you today', cls: 'bg-surface text-ink lg:col-span-2', show: true, body: needs.length === 0 ? <p className="text-sm text-muted">Nothing urgent right now.</p> : (
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">{needs.slice(0, 6).map((n) => (
        <Drag key={n.item.kind + n.item.id} item={n.item} className="rounded-xl bg-paper p-3 shadow-[0_1px_3px_rgba(22,52,101,.10)]"><div className={`mb-1 text-xs font-semibold ${n.bad ? 'text-rose' : 'text-gold'}`}>{n.why}</div><div className="text-sm font-semibold leading-snug">{n.item.label}</div></Drag>
      ))}</div>) },
    week: { title: 'My week', cls: 'bg-[#FFB422] text-[#0E2340]', show: true, body: <><div className="text-5xl font-extrabold leading-none tracking-tight">{hours} h</div><p className="mb-4 mt-2 text-[0.95rem]">of 40 logged this week</p><Link to="/my-time" className="inline-flex h-11 items-center rounded-[10px] bg-[#0E2340] px-4 text-sm font-semibold text-white">Open My Time</Link></> },
    stages: { title: 'Projects by stage', cls: 'bg-[#0E2340] text-white ring-1 ring-white/10', show: can.projects, body: <Bars dark rows={PROJECT_STAGES.map((s) => [s, current.filter((p) => stageOf(p) === s).length, s === 'Live' ? '#FFB422' : '#73A1E2'])} /> },
    tickets: { title: 'Concierge tickets', cls: 'bg-surface text-ink', show: can.tickets, body: <Bars rows={[['Open', open.filter((t) => isTicketStatus(t.status, 'Open')).length, '#2A63C4'], ['Escalated', open.filter((t) => isTicketStatus(t.status, 'Escalated')).length, '#D4453B'], ['On Hold', open.filter((t) => isTicketStatus(t.status, 'On Hold')).length, '#8D9AAE'], ['Unassigned', open.filter((t) => !t.assigneeEmail).length, '#E2A50A']]} /> },
    meet: { title: 'Next up', cls: 'bg-[#E3ECF9] text-[#0E2340] lg:col-span-2', show: can.meet, body: noEvents ? <p className="text-sm">Meetings could not be loaded.</p> : !events ? <p className="text-sm">Loading meetings…</p> : events.length === 0 ? <p className="text-sm">No project meetings booked.</p>
      : <ul className="space-y-2.5 text-sm">{events.map((e) => <li key={e.id} className="flex gap-4"><b className="w-44 shrink-0">{fmtDay(e.startAt)}, {fmtTime(e.startAt)}</b><span className="min-w-0 truncate">{e.subject}</span></li>)}</ul> },
    roles: { title: 'India roles by urgency', cls: 'bg-surface text-ink', show: can.roles, body: <Bars rows={[['Overdue', roles.filter((x) => x.h.health === 'overdue').length, '#D4453B'], ['Needs a push', roles.filter((x) => x.h.health === 'push').length, '#E2A50A'], ['Closing fast', roles.filter((x) => x.h.health === 'fast').length, '#1E9E62'], ['On track', roles.filter((x) => x.h.health === 'ok').length, '#8D9AAE']]} /> },
  };
  const ids = [...order.filter((x) => PANELS.includes(x)), ...PANELS.filter((x) => !order.includes(x))];

  return (
    <div>
      <BoardHead title={user?.fullName ? `Today, ${user.fullName.split(' ')[0]}` : 'Today'} sub="Your board. Drag any panel by its title to put it where you want it." />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {ids.filter((id) => panels[id].show).map((id) => (
          <Drop key={id} id={`panel:${id}`} accepts={['panel']} onDrop={(it) => { if (it.id !== id) setOrder(placeBefore(ids, it.id, id)); }}
            className={`min-h-[210px] rounded-2xl p-5 shadow-[0_3px_20px_rgba(14,35,64,.07)] ${panels[id].cls}`}>
            <Drag item={{ kind: 'panel', id, label: panels[id].title }} className="mb-3.5 flex items-center justify-between"><h2 className="text-[1.05rem] font-bold">{panels[id].title}</h2><GripVertical size={16} aria-hidden className="opacity-55" /></Drag>
            {panels[id].body}
          </Drop>
        ))}
      </div>
    </div>
  );
}
