/** Pod floor: each pod is a room. Drag people between pods; load comes from their booked hours. */
import { useMemo, useState } from 'react';
import { useForecastStore } from '../store';
import { usePodAssignmentsStore } from '../store/usePodAssignmentsStore';
import { useCarryStore, type CarryItem } from '../store/useCarryStore';
import { useTabPermission } from '../hooks/useTabPermission';
import { MONTHS, type Month } from '../types/forecast';
import { BoardHead } from './parts';
import { initials } from './initials';
import { Drag, Drop } from './dnd';

const CAPACITY = 160;
const key = (s: string) => s.trim().toLowerCase();
const LOOK = [
  { room: 'bg-[#0E2340] text-white ring-1 ring-white/10', track: 'bg-white/15', bar: 'bg-[#73A1E2]', dot: 'bg-[#73A1E2] text-[#0E2340]' },
  { room: 'bg-[#1F4A90] text-white', track: 'bg-white/20', bar: 'bg-[#C7D9F3]', dot: 'bg-[#C7D9F3] text-[#0E2340]' },
  { room: 'bg-[#FFB422] text-[#0E2340]', track: 'bg-[#0E2340]/20', bar: 'bg-[#0E2340]', dot: 'bg-[#0E2340] text-white' },
  { room: 'bg-[#E3ECF9] text-[#0E2340]', track: 'bg-[#0E2340]/15', bar: 'bg-[#1F4A90]', dot: 'bg-[#1F4A90] text-white' },
];

export default function PodFloorPage() {
  const perm = useTabPermission('team');
  const assignments = useForecastStore((s) => s.assignments);
  const { assignments: pods, setPod } = usePodAssignmentsStore();
  const { say } = useCarryStore();
  const now = new Date().getMonth();
  const [month, setMonth] = useState<Month>(MONTHS[now]);

  const { rooms, bench } = useMemo(() => {
    const people = new Map<string, { name: string; hours: number; ahead: number; projects: Map<string, number> }>();
    const get = (name: string) => { const k = key(name); if (!people.has(k)) people.set(k, { name, hours: 0, ahead: 0, projects: new Map() }); return people.get(k)!; };
    for (const a of assignments) {
      const p = get(a.employeeName), h = a.monthlyTotals?.[month] ?? 0;
      p.hours += h;
      p.ahead += MONTHS.slice(now).reduce((n, m) => n + (a.monthlyTotals?.[m] ?? 0), 0);
      if (h > 0) p.projects.set(a.project, (p.projects.get(a.project) ?? 0) + h);
    }
    const podOf = new Map(pods.map((r) => [key(r.employeeName), r.pod]));
    const names = [...new Set(pods.map((r) => r.pod))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const rooms = names.map((pod) => {
      const members = pods.filter((r) => r.pod === pod).map((r) => get(r.employeeName));
      const hours = members.reduce((n, m) => n + m.hours, 0);
      const projects = new Map<string, number>();
      for (const m of members) for (const [p, h] of m.projects) projects.set(p, (projects.get(p) ?? 0) + h);
      return { pod, members, load: members.length ? Math.round((hours / (members.length * CAPACITY)) * 100) : 0, projects: [...projects].sort((a, b) => b[1] - a[1]) };
    });
    return { rooms, bench: [...people].filter(([k, p]) => !podOf.has(k) && p.ahead > 0).map(([, p]) => p).sort((a, b) => a.name.localeCompare(b.name)) };
  }, [assignments, pods, month, now]);

  const move = async (item: CarryItem, pod: string) => {
    if (item.id.startsWith('email:')) return;
    const before = pods.find((r) => key(r.employeeName) === key(item.id))?.pod ?? '';
    if (before === pod) return;
    await setPod(item.id, pod);
    say(pod ? `${item.label} moved to ${pod}` : `${item.label} taken out of ${before}`, () => setPod(item.id, before));
  };

  if (!perm.loading && !perm.canView) return <p className="py-20 text-center text-sm text-muted">The pod floor needs access to Project Team.</p>;
  return (
    <div>
      <BoardHead title="Pod floor" sub={perm.canEdit ? 'Every pod is a room. Drag people between rooms and the load updates.' : 'Every pod is a room, with who is in it and how booked they are.'}>
        <select aria-label="Month" value={month} onChange={(e) => setMonth(e.target.value as Month)} className="h-11 rounded-[10px] px-3 text-sm">{MONTHS.map((m) => <option key={m}>{m}</option>)}</select>
      </BoardHead>
      <Drop id="pod:none" accepts={['person']} disabled={!perm.canEdit} onDrop={(i) => move(i, '')} className="mb-5 flex flex-wrap items-center gap-3 rounded-[20px] bg-surface-2 px-5 py-4">
        <h2 className="mr-4 text-base font-bold text-ink">Not in a pod <span className="font-semibold text-muted">{bench.length}</span></h2>
        {bench.map((p) => (
          <Drag key={p.name} item={{ kind: 'person', id: p.name, label: p.name }} disabled={!perm.canEdit} className="flex items-center gap-2.5 rounded-full bg-surface py-1.5 pl-1.5 pr-4 text-sm font-semibold text-ink">
            <span className="grid h-9 w-9 place-items-center rounded-full bg-[#FFB422] text-xs font-bold text-[#0E2340]">{initials(p.name)}</span>{p.name}
          </Drag>
        ))}
        {bench.length === 0 && <span className="text-sm text-muted">Everyone with hours ahead is in a pod.</span>}
      </Drop>
      {rooms.length === 0 && <p className="py-16 text-center text-sm text-muted">No pods set up yet.</p>}
      <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,400px),1fr))]">
        {rooms.map((r, i) => {
          const l = LOOK[i % LOOK.length];
          return (
            <Drop key={r.pod} id={`pod:${r.pod}`} accepts={['person']} disabled={!perm.canEdit} onDrop={(it) => move(it, r.pod)} className={`flex min-h-[290px] flex-col gap-4 rounded-3xl p-6 ${l.room}`}>
              <div className="flex items-baseline justify-between"><h2 className="text-[1.35rem] font-bold tracking-tight">{r.pod}</h2><span className="text-3xl font-extrabold tabular-nums">{r.load}%</span></div>
              <div aria-hidden className={`h-2.5 rounded-full ${l.track}`}><div className={`h-2.5 rounded-full ${l.bar}`} style={{ width: `${Math.min(100, r.load)}%` }} /></div>
              <div className="flex flex-wrap gap-3">
                {r.members.map((m) => (
                  <Drag key={m.name} item={{ kind: 'person', id: m.name, label: m.name }} disabled={!perm.canEdit} className="w-20 text-center text-[13px] font-semibold leading-tight">
                    <span className={`mx-auto mb-1.5 grid h-14 w-14 place-items-center rounded-full text-base font-bold ${l.dot}`}>{initials(m.name)}</span>
                    {m.name}<span className="block text-xs font-medium opacity-85">{Math.round((m.hours / CAPACITY) * 100)}%</span>
                  </Drag>
                ))}
              </div>
              <ul className="mt-auto space-y-1.5">
                {r.projects.slice(0, 4).map(([p, h]) => <li key={p} className="flex justify-between gap-3 rounded-xl bg-[#fff] px-3.5 py-2.5 text-sm font-semibold text-[#0E2340]"><span className="truncate">{p}</span><span className="shrink-0 font-medium tabular-nums text-[#55627A]">{Math.round(h)} h</span></li>)}
                {r.projects.length > 4 && <li className="px-1 text-[13px] font-semibold opacity-90">and {r.projects.length - 4} more projects</li>}
              </ul>
            </Drop>
          );
        })}
      </div>
    </div>
  );
}
