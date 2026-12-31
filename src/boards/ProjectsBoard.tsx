/** Current Projects as a line of stages. Drag a project to its stage; drop a person on it to book hours. */
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForecastStore, usePipelineStore } from '../store';
import { useCarryStore, type CarryItem } from '../store/useCarryStore';
import { useTabPermission } from '../hooks/useTabPermission';
import { MONTHS, emptyMonthRecord, type Month, type ZohoPipelineProject } from '../types/forecast';
import { PROJECT_STAGES, isCurrentProject, stageOf, type ProjectStage } from '../lib/projectStage';
import { db } from '../lib/supabaseSync';
import { BoardHead, Chip, Line, Pill, SmallDialog, Stop, Strip, WorkCard, type PillTone } from './parts';
import { Drop } from './dnd';

const norm = (s: string) => s.trim().toLowerCase();
const CAPACITY = 160;

function goLiveNote(p: ZohoPipelineProject): { tone: PillTone; text: string } {
  if (!p.goLiveDate) return { tone: 'info', text: p.endDate ? `Ends ${new Date(`${p.endDate.slice(0, 10)}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : 'No go-live date' };
  const d = Math.round((new Date(`${p.goLiveDate}T00:00:00`).getTime() - new Date().setHours(0, 0, 0, 0)) / 86400_000);
  if (d < 0) return { tone: 'good', text: 'Live' };
  return { tone: d <= 14 ? 'bad' : d <= 45 ? 'warn' : 'info', text: d === 0 ? 'Live today' : `Live in ${d}d` };
}

export default function ProjectsBoard() {
  const navigate = useNavigate();
  const projects = usePipelineStore((s) => s.projects);
  const { assignments, addAssignment, updateMonthlyHours, removeAssignment } = useForecastStore();
  const { say, fail } = useCarryStore();
  const canMove = useTabPermission('pipeline').canEdit;
  const canStaff = useTabPermission('team').canEdit;
  const month = MONTHS[new Date().getMonth()];
  const [staff, setStaff] = useState<{ person: string; project: ZohoPipelineProject } | null>(null);
  const [q, setQ] = useState('');

  const current = useMemo(() => projects.filter(isCurrentProject).sort((a, b) => (a.goLiveDate || '9').localeCompare(b.goLiveDate || '9')), [projects]);
  const people = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of assignments) m.set(a.employeeName, (m.get(a.employeeName) ?? 0) + (a.monthlyTotals?.[month] ?? 0));
    return [...m].map(([name, hours]) => ({ name, pct: Math.round((hours / CAPACITY) * 100) })).sort((a, b) => a.pct - b.pct || a.name.localeCompare(b.name));
  }, [assignments, month]);
  const shown = people.filter((p) => norm(p.name).includes(norm(q))).slice(0, 8);
  const teamOf = (p: ZohoPipelineProject) => {
    const names = [p.name, p.forecastName].filter(Boolean).map((n) => norm(n!));
    return assignments.filter((a) => names.includes(norm(a.project)) && (a.monthlyTotals?.[month] ?? 0) > 0).map((a) => a.employeeName.split(' ')[0]);
  };

  const setStage = async (id: string, stage: ProjectStage | null) => {
    const before = usePipelineStore.getState().projects.find((p) => p.id === id);
    if (!before) return false;
    const patch = (v: ProjectStage | null) => usePipelineStore.setState((s) => ({ projects: s.projects.map((p) => (p.id === id ? { ...p, deliveryStage: v } : p)) }));
    patch(stage);
    const error = await db.setProjectStage(id, stage);
    if (error) { patch(before.deliveryStage ?? null); fail(`${before.name} was not moved: ${error}`); return false; }
    return true;
  };
  const move = async (item: CarryItem, stage: ProjectStage) => {
    const p = current.find((x) => x.id === item.id);
    if (!p || stageOf(p) === stage) return;
    const prev = p.deliveryStage ?? null;
    if (await setStage(p.id, stage)) say(`${p.name} moved to ${stage}`, async () => { await setStage(p.id, prev); });
  };
  const book = (person: string, project: ZohoPipelineProject, m: Month, hours: number) => {
    const name = project.forecastName || project.name;
    const names = [norm(project.name), norm(name)];
    const row = assignments.find((a) => a.employeeName === person && names.includes(norm(a.project)));
    if (row) {
      const before = row.monthlyTotals?.[m] ?? 0;
      updateMonthlyHours(person, row.project, m, hours);
      say(`${person}: ${hours} h on ${project.name} in ${m}`, () => updateMonthlyHours(person, row.project, m, before));
    } else {
      const other = assignments.find((a) => a.employeeName === person);
      const id = crypto.randomUUID();
      addAssignment({ id, employeeName: person, notes: '', role: other?.role ?? '', rateCard: other?.rateCard ?? null, isSI: other?.isSI ?? false, isContractor: other?.isContractor ?? false,
        project: name, weeklyHours: {}, monthlyTotals: { ...emptyMonthRecord(), [m]: hours } });
      say(`${person} added to ${project.name}`, () => {
        const at = useForecastStore.getState().assignments.findIndex((a) => a.id === id);
        if (at >= 0) removeAssignment(at);
      });
    }
  };

  return (
    <div>
      <BoardHead title="Current Projects" sub={canMove ? 'Drag a project along the line as it moves. Drop a person on a project to book their hours.' : 'Every live project, by where it is in delivery.'} />
      {people.length > 0 && (
        <Strip label={`People, ${month}`}>
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a person" aria-label="Find a person" className="h-11 w-40 rounded-xl px-3 text-sm" />
          {shown.map((p) => <Chip key={p.name} item={{ kind: 'person', id: p.name, label: p.name }} disabled={!canStaff} meta={`${p.pct}% booked`} tone={p.pct < 50 ? 'amber' : p.pct >= 100 ? 'navy' : 'blue'} />)}
        </Strip>
      )}
      <Line>
        {PROJECT_STAGES.map((stage, i) => {
          const cards = current.filter((p) => stageOf(p) === stage);
          return (
            <Stop key={stage} id={`stage:${stage}`} name={stage} count={cards.length} last={i === PROJECT_STAGES.length - 1} accepts={['project']} disabled={!canMove} onDrop={(it) => move(it, stage)}>
              {cards.map((p) => {
                const note = goLiveNote(p), team = teamOf(p);
                const nextStage = PROJECT_STAGES[i + 1];
                return (
                  <Drop key={p.id} id={`project:${p.id}`} accepts={['person']} disabled={!canStaff} className="rounded-xl" onDrop={(it) => setStaff({ person: it.id, project: p })}>
                    <WorkCard item={{ kind: 'project', id: p.id, label: p.name, sub: stage }} top={p.owner || 'No owner'} tone="navy" title={p.name} disabled={!canMove}
                      onOpen={p.governanceProjectId ? () => navigate(`/project-plans/${p.governanceProjectId}`) : undefined}
                      next={nextStage ? { label: `Move to ${nextStage}`, go: () => void move({ kind: 'project', id: p.id, label: p.name }, nextStage) } : undefined}>
                      <Pill tone={note.tone}>{note.text}</Pill>
                      <span>{team.length ? `${team.slice(0, 3).join(', ')}${team.length > 3 ? ` +${team.length - 3}` : ''}` : people.length ? 'Nobody booked' : ''}</span>
                    </WorkCard>
                  </Drop>
                );
              })}
            </Stop>
          );
        })}
      </Line>
      {staff && <StaffDialog {...staff} month={month} onClose={() => setStaff(null)} onSave={(m, h) => { book(staff.person, staff.project, m, h); setStaff(null); }} />}
    </div>
  );
}

function StaffDialog({ person, project, month, onClose, onSave }: { person: string; project: ZohoPipelineProject; month: Month; onClose: () => void; onSave: (m: Month, hours: number) => void }) {
  const assignments = useForecastStore((s) => s.assignments);
  const [m, setM] = useState<Month>(month);
  const [hours, setHours] = useState('40');
  const booked = assignments.filter((a) => a.employeeName === person).reduce((n, a) => n + (a.monthlyTotals?.[m] ?? 0), 0);
  const n = Number(hours);
  return (
    <SmallDialog title={`Book ${person} on ${project.name}`} saveLabel="Book hours" onClose={onClose} onSave={() => { if (n > 0 && n <= 744) onSave(m, n); }}>
      <div className="grid grid-cols-2 gap-4">
        <label className="text-sm font-semibold">Month
          <select value={m} onChange={(e) => setM(e.target.value as Month)} className="mt-1.5 h-11 w-full rounded-[10px] px-3 text-sm">{MONTHS.slice(MONTHS.indexOf(month)).map((x) => <option key={x}>{x}</option>)}</select>
        </label>
        <label className="text-sm font-semibold">Hours in the month
          <input type="number" min="1" max="744" required value={hours} onChange={(e) => setHours(e.target.value)} className="mt-1.5 h-11 w-full rounded-[10px] px-3 text-sm" />
        </label>
      </div>
      <p className="mt-4 text-sm text-muted">{person} has {Math.round(booked)} of {CAPACITY} h booked in {m} across all projects. This sets their hours on this project for that month.</p>
    </SmallDialog>
  );
}
