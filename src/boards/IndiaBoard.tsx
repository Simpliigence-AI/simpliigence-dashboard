/** India Demand as stages. Drag a role along the line; find a profile and drop it on a role to submit it. */
import { useDeferredValue, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useStaffingStore } from '../store/useStaffingStore';
import { useCarryStore, type CarryItem } from '../store/useCarryStore';
import { ACTIVE_CANDIDATE_STAGES, ARCHIVED_STATUSES, type PipelineStage } from '../types/staffing';
import { ROLE_STAGES as STAGES, profileStage, roleStage } from '../lib/roleStage';
import { computeReqHealth, daysSince, type ReqHealth } from '../lib/reqHealth';
import { BoardHead, Chip, Line, Pill, Stop, Strip, WorkCard, type PillTone } from './parts';
import { Drop } from './dnd';

const TONE: Record<ReqHealth, PillTone> = { overdue: 'bad', push: 'warn', fast: 'good', ok: 'info' };
const ORDER: ReqHealth[] = ['overdue', 'push', 'fast', 'ok'];

export default function IndiaBoard() {
  const navigate = useNavigate();
  const { accounts, requisitions, candidates, candidatesLoaded, statuses, updateRequisition, updateCandidate } = useStaffingStore();
  const { say, fail } = useCarryStore();
  const [account, setAccount] = useState('');
  const [q, setQ] = useState('');
  const needle = useDeferredValue(q.trim().toLowerCase());

  const roles = useMemo(() => {
    const nameOf = new Map(accounts.map((a) => [a.id, a.name]));
    const byReq = new Map<string, string[]>();
    for (const c of candidates) if (c.requisition_id) byReq.set(c.requisition_id, [...(byReq.get(c.requisition_id) ?? []), c.stage]);
    const lastStatus = new Map<string, string>();
    for (const s of statuses) if (s.status_date > (lastStatus.get(s.requisition_id) ?? '')) lastStatus.set(s.requisition_id, s.status_date);
    return requisitions.filter((r) => !ARCHIVED_STATUSES.includes(r.status_field)).map((r) => {
      const stages = byReq.get(r.id) ?? [];
      const reached = profileStage(stages, r.new_positions || 1);
      return {
        r, reached, at: roleStage(r.stage, reached), account: nameOf.get(r.account_id) ?? 'Unknown', profiles: stages.filter((s) => (ACTIVE_CANDIDATE_STAGES as string[]).includes(s)).length,
        health: computeReqHealth({ statusField: r.status_field || 'Open', closeByDate: r.close_by_date || '', ageing: Math.max(0, daysSince(r.start_date) ?? 0), candidateStages: stages, lastStatusDate: lastStatus.get(r.id) ?? '' }),
      };
    }).sort((a, b) => ORDER.indexOf(a.health.health) - ORDER.indexOf(b.health.health) || a.account.localeCompare(b.account));
  }, [accounts, requisitions, candidates, statuses]);
  const shown = account ? roles.filter((x) => x.r.account_id === account) : roles;

  const found = useMemo(() => {
    if (needle.length < 3) return [];
    const words = needle.split(/\s+/);
    const out = [];
    for (const c of candidates) {
      if (c.requisition_id) continue;
      const hay = Object.values(c).filter((v) => typeof v === 'string' && v.length < 600).join(' ').toLowerCase();
      if (words.every((w) => hay.includes(w))) out.push(c);
      if (out.length === 8) break;
    }
    return out;
  }, [candidates, needle]);

  const move = (item: CarryItem, stage: PipelineStage) => {
    const r = requisitions.find((x) => x.id === item.id);
    const role = roles.find((x) => x.r.id === item.id);
    if (!r || !role || role.at === stage) return;
    if (STAGES.indexOf(stage) < STAGES.indexOf(role.reached)) { fail(`${r.title} has a profile at ${role.reached}. Move the profile back first.`); return; }
    const prev = r.stage;
    updateRequisition(r.id, { stage });
    say(`${r.title} moved to ${stage}`, () => updateRequisition(r.id, { stage: prev }));
  };
  const submit = (item: CarryItem, reqId: string, title: string) => {
    const c = candidates.find((x) => x.id === item.id);
    if (!c) return;
    if (c.requisition_id) { fail(`${c.name} is already on another role.`); return; }
    const prev = { requisition_id: c.requisition_id, stage: c.stage, submit_date: c.submit_date };
    updateCandidate(c.id, { requisition_id: reqId, stage: 'Submitted', submit_date: new Date().toISOString().slice(0, 10) });
    say(`${c.name} submitted to ${title}`, () => updateCandidate(c.id, prev));
  };

  return (
    <div>
      <BoardHead title="India Demand" sub="Drag a role along the line. Find a profile, then drop it on a role to submit it.">
        <select aria-label="Account" value={account} onChange={(e) => setAccount(e.target.value)} className="h-11 max-w-56 rounded-[10px] px-3 text-sm">
          <option value="">All accounts</option>
          {accounts.filter((a) => roles.some((x) => x.r.account_id === a.id)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </BoardHead>
      <Strip label="Profiles">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name or skill" aria-label="Find a profile by name or skill" className="h-11 w-52 rounded-xl px-3 text-sm" />
        {found.map((c) => <Chip key={c.id} item={{ kind: 'candidate', id: c.id, label: c.name }} tone="amber" meta="In the pool" />)}
        {needle.length >= 3 && found.length === 0 && <span className="text-sm text-muted">{candidatesLoaded ? 'No free profile matches.' : 'Profiles are still loading.'}</span>}
      </Strip>
      <Line min={196}>
        {STAGES.map((stage, i) => {
          const cards = shown.filter((x) => x.at === stage);
          return (
            <Stop key={stage} id={`rstage:${stage}`} name={stage} count={cards.length} last={i === STAGES.length - 1} accepts={['role']} onDrop={(it) => move(it, stage)}>
              {cards.map(({ r, account: acct, profiles, health }) => (
                <Drop key={r.id} id={`role:${r.id}`} accepts={['candidate']} className="rounded-xl" onDrop={(it) => submit(it, r.id, r.title)}>
                  <WorkCard item={{ kind: 'role', id: r.id, label: r.title, sub: acct }} top={acct} tone="navy" title={r.title}
                    onOpen={() => navigate(`/india-staffing?account=${encodeURIComponent(acct)}`)}
                    next={STAGES[i + 1] ? { label: `Move to ${STAGES[i + 1]}`, go: () => move({ kind: 'role', id: r.id, label: '' }, STAGES[i + 1]) } : undefined}>
                    {health.label && <Pill tone={TONE[health.health]}>{health.label}</Pill>}
                    <span>{profiles} {profiles === 1 ? 'profile' : 'profiles'}</span>
                  </WorkCard>
                </Drop>
              ))}
            </Stop>
          );
        })}
      </Line>
    </div>
  );
}
