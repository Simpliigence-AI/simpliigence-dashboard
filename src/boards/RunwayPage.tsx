/**
 * Runway to go-live. Pull the end of a bar to move its go-live date; nothing saves until confirmed.
 *
 * Projects with a plan keep the plan's start date: the plan writes start and end back to Current
 * Projects on every save, so changing them here would not last. Go-live is not part of that.
 */
import { useMemo, useRef, useState } from 'react';
import { usePipelineStore } from '../store';
import { useAuthStore } from '../store/useAuthStore';
import { useCarryStore } from '../store/useCarryStore';
import { useTabPermission } from '../hooks/useTabPermission';
import { isCurrentProject, stageOf } from '../lib/projectStage';
import type { ZohoPipelineProject } from '../types/forecast';
import { BoardHead } from './parts';

const DAY = 86400_000, SPAN = 9;
const at = (s: string) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const fmt = (s: string) => new Date(at(s)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const live = (p: ZohoPipelineProject) => p.goLiveDate || p.endDate;
const BAR = { Plan: 'bg-[#C7D9F3] text-[#0E2340]', Design: 'bg-[#73A1E2] text-[#0E2340]', Build: 'bg-[#1F4A90] text-white', UAT: 'bg-[#FFB422] text-[#0E2340]', Live: 'bg-[#12693F] text-white' } as const;

export default function RunwayPage() {
  const role = useAuthStore((s) => s.currentUser?.role);
  const isAdmin = useAuthStore((s) => !!s.currentUser?.isAdmin);
  const perm = useTabPermission('pipeline');
  const { projects, updateProject } = usePipelineStore();
  const { say, fail } = useCarryStore();
  const [draft, setDraft] = useState<{ id: string; date: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const grab = useRef<{ x: number; from: number; min: number; px: number } | null>(null);

  const { from, to, months, today } = useMemo(() => {
    const n = new Date();
    const m = Array.from({ length: SPAN + 1 }, (_, i) => Date.UTC(n.getFullYear(), n.getMonth() - 1 + i, 1));
    return { from: m[0], to: m[SPAN], months: m, today: Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()) };
  }, []);
  const x = (t: number) => ((Math.max(from, Math.min(to, t)) - from) / (to - from)) * 100;
  const rows = useMemo(() => projects.filter((p) => isCurrentProject(p) && p.startDate && live(p) && at(live(p)!) >= from && at(p.startDate) < to)
    .sort((a, b) => live(a)!.localeCompare(live(b)!)), [projects, from, to]);
  const undated = projects.filter((p) => isCurrentProject(p) && !live(p));
  const edited = draft && rows.find((p) => p.id === draft.id);

  const shift = (p: ZohoPipelineProject, days: number) => {
    const base = draft?.id === p.id ? draft.date : live(p)!;
    setDraft({ id: p.id, date: iso(Math.max(at(p.startDate!), at(base) + days * DAY)) });
  };
  const save = async () => {
    if (!edited || !draft) return;
    const prev = edited.goLiveDate ?? null;
    setSaving(true);
    const error = await updateProject(edited.id, { goLiveDate: draft.date });
    setSaving(false);
    if (error) { await updateProject(edited.id, { goLiveDate: prev }); fail(`Not saved: ${error}`); return; }
    say(`${edited.name} goes live ${fmt(draft.date)}`, async () => { await updateProject(edited.id, { goLiveDate: prev }); });
    setDraft(null);
  };

  if (role && !isAdmin) return <p className="py-20 text-center text-sm text-muted">The runway is open to delivery admins.</p>;
  const btn = 'h-11 rounded-[10px] bg-[#fff] px-4 text-sm font-semibold text-[#1F4A90] hover:bg-[#E3ECF9]';
  return (
    <div>
      <BoardHead title="Runway to go-live" sub={perm.canEdit ? 'Pull the end of a bar to move its go-live date, then save it.' : 'Every live project on one calendar.'} />
      <section aria-label="Project runway" className="overflow-x-auto rounded-[20px] bg-surface p-6 shadow-[0_3px_20px_rgba(14,35,64,.07)]">
        <div className="min-w-[940px]">
          <div className="grid grid-cols-[210px_1fr] pb-3 text-sm font-bold text-ink"><span /><div className="grid" style={{ gridTemplateColumns: `repeat(${SPAN}, minmax(0,1fr))` }}>
            {months.slice(0, SPAN).map((m) => <span key={m}>{new Date(m).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}</span>)}</div></div>
          {rows.map((p) => {
            const date = draft?.id === p.id ? draft.date : live(p)!;
            const left = x(at(p.startDate!)), width = Math.max(2.2, x(at(date)) - left), stage = stageOf(p);
            return (
              <div key={p.id} className="grid grid-cols-[210px_1fr] border-t border-line">
                <div className="min-w-0 py-2.5 pr-4"><div className="truncate text-sm font-bold text-ink" title={p.name}>{p.name}</div><div className="truncate text-xs text-muted">{p.owner || 'No owner'}</div></div>
                <div data-track className="relative h-[60px]">
                  {months.slice(1, SPAN).map((m) => <span key={m} aria-hidden className="absolute inset-y-0 w-px bg-line" style={{ left: `${x(m)}%` }} />)}
                  <span aria-hidden className="absolute inset-y-0 w-0.5 bg-[#F97316]" style={{ left: `${x(today)}%` }} />
                  <div className={`absolute top-2 flex h-11 items-center rounded-xl ${BAR[stage]} ${draft?.id === p.id ? 'ring-[3px] ring-[#F97316]' : ''}`} style={{ left: `${left}%`, width: `${width}%` }} title={`${stage}. ${p.goLiveDate ? 'Go-live' : 'Ends'} ${fmt(date)}`}>
                    <span className="min-w-0 flex-1 truncate pl-3 text-[13px] font-semibold">{stage}, {fmt(date).replace(/, \d{4}$/, '')}</span>
                    {perm.canEdit && at(date) <= to && (
                      <button type="button" aria-label={`Go-live of ${p.name}, ${fmt(date)}. Use the left and right arrow keys to move it a day.`}
                        className="grid h-11 w-7 shrink-0 cursor-ew-resize touch-none place-items-center"
                        onKeyDown={(e) => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); shift(p, e.key === 'ArrowRight' ? 1 : -1); } }}
                        onPointerDown={(e) => { const w = e.currentTarget.closest('[data-track]')!.getBoundingClientRect().width; grab.current = { x: e.clientX, from: at(date), min: at(p.startDate!), px: (to - from) / w }; e.currentTarget.setPointerCapture(e.pointerId); }}
                        onPointerMove={(e) => { const g = grab.current; if (!g) return; const t = Math.max(g.min, Math.min(to, g.from + Math.round(((e.clientX - g.x) * g.px) / DAY) * DAY)); setDraft({ id: p.id, date: iso(t) }); }}
                        onPointerUp={() => { grab.current = null; }} onPointerCancel={() => { grab.current = null; }}>
                        <span aria-hidden className="h-5 w-1 rounded bg-current opacity-60" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
          {rows.length === 0 && <p className="py-14 text-center text-sm text-muted">No dated projects in this window.</p>}
        </div>
      </section>
      {undated.length > 0 && <p className="mt-4 text-sm text-muted"><b className="text-ink">No dates yet:</b> {undated.map((p) => p.name).join(', ')}</p>}
      {edited && draft && (
        <section aria-label="Unsaved change" className="sticky bottom-[calc(var(--dock-h,0px)+16px)] z-10 mt-5 flex flex-wrap items-center gap-3 rounded-2xl bg-[#0E2340] p-4 pl-5 text-white shadow-2xl ring-1 ring-white/10">
          <div className="min-w-0 flex-1 basis-72"><div className="font-bold">{edited.name}</div><div className="text-sm text-[#BFD0E6]">{edited.goLiveDate ? `Go-live ${fmt(edited.goLiveDate)}` : 'No go-live date yet'}, moving to {fmt(draft.date)}</div></div>
          <button type="button" className={btn} onClick={() => shift(edited, -7)}>Week earlier</button>
          <button type="button" className={btn} onClick={() => shift(edited, 7)}>Week later</button>
          <button type="button" className="h-11 px-3 text-sm font-semibold text-white hover:underline" onClick={() => setDraft(null)}>Cancel</button>
          <button type="button" disabled={saving || draft.date === edited.goLiveDate} onClick={() => void save()} className="h-11 rounded-[10px] bg-[#FFB422] px-5 text-sm font-bold text-[#0E2340] disabled:opacity-60">Save go-live</button>
        </section>
      )}
    </div>
  );
}
