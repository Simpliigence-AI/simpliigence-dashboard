/**
 * Azure DevOps tab: which ADO team and area path this plan maps to, and the work
 * items under it (mirrored hourly, or on Sync now). Click an item to read it live.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ExternalLink, GitBranch, Loader2, Pencil, RefreshCw, Search } from 'lucide-react';
import { Badge, Button, Card, EmptyState } from '../../components/ui';
import { supabase } from '../../lib/supabase';
import { adoCall, adoTone, useAdoLink } from '../../lib/ado';
import { alertError, toast } from '../../lib/planToast';
import { AdoItemDrawer } from './AdoItemPanel';

interface Row { id: number; title: string; state: string; work_item_type: string; assigned_to: string | null; parent_id: number | null; iteration_path: string | null; story_points: number | null; web_url: string }
const field = 'mt-1 block w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm font-normal text-ink';

const ADO_SETTINGS = 'https://dev.azure.com/simpliigence/Salesforce%20Delivery/_settings';

export function AdoTab({ planId, canEdit }: { planId: string; canEdit: boolean }) {
  const { link, error, reload } = useAdoLink(planId);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [stories, setStories] = useState<Record<number, string>>({});
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [q, setQ] = useState('');
  const [state, setState] = useState('all');

  const load = useCallback(async () => {
    const [items, linked] = await Promise.all([
      supabase.from('ado_work_items').select('id, title, state, work_item_type, assigned_to, parent_id, iteration_path, story_points, web_url').eq('plan_id', planId).order('id'),
      supabase.from('delivery_user_stories').select('ado_id, story_key, delivery_story_sets!inner(state)').eq('project_id', planId).eq('delivery_story_sets.state', 'current').not('ado_id', 'is', null),
    ]);
    if (items.error) throw items.error;
    setRows((items.data ?? []) as Row[]);
    setStories(Object.fromEntries((linked.data ?? []).map((s) => [s.ado_id as number, s.story_key as string])));
  }, [planId]);
  useEffect(() => { void Promise.resolve().then(load).catch((e) => { alertError(e); setRows([]); }); }, [load]);

  const sync = async () => {
    setBusy(true);
    try {
      const r = await adoCall<{ items: number }>('sync', { planId });
      toast(`${r.items} items read from ADO`, 'ok');
    } catch (e) { alertError(e); } finally { await reload(); await load().catch(alertError); setBusy(false); }
  };

  const states = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows ?? []) m.set(r.state, (m.get(r.state) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [rows]);
  const groups = useMemo(() => {
    const epics = new Map((rows ?? []).filter((r) => r.work_item_type === 'Epic').map((r) => [r.id, r]));
    const shown = (rows ?? []).filter((r) => (state === 'all' || r.state === state) && (!q.trim() || `${r.id} ${r.title} ${stories[r.id] ?? ''}`.toLowerCase().includes(q.trim().toLowerCase())));
    const out = new Map<number, Row[]>();
    for (const r of shown) {
      const g = epics.has(r.id) ? r.id : r.parent_id && epics.has(r.parent_id) ? r.parent_id : 0;
      out.set(g, [...(out.get(g) ?? []), ...(epics.has(r.id) ? [] : [r])]);
    }
    return [...out.entries()].sort((a, b) => (b[1].length - a[1].length)).map(([id, items]) => ({ epic: epics.get(id) ?? null, items }));
  }, [rows, state, q, stories]);

  if (error) return <Card><p className="text-sm text-rose">{error}</p></Card>;
  if (!link || !rows) return <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted"><Loader2 size={16} className="animate-spin" /> Loading Azure DevOps…</div>;

  const editor = editing && <LinkEditor planId={planId} team={link.team} area={link.areaPath} onCancel={() => setEditing(false)} onSaved={async () => { setEditing(false); await reload(); await sync(); }} />;
  if (!link.team && !editing) {
    return (
      <Card>
        <EmptyState icon={<GitBranch size={36} />} title="Not mapped to Azure DevOps"
          description="Pick the ADO team and area path for this project. Ready user stories are pushed there, and their status is shown here." />
        {canEdit && <div className="flex justify-center pb-2"><Button onClick={() => setEditing(true)}>Map to Azure DevOps</Button></div>}
      </Card>
    );
  }
  const project = link.project ?? 'Salesforce Delivery';
  return (
    <div className="space-y-4">
      {editor || (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <div className="min-w-0">
            <div className="font-semibold text-ink break-words">{link.areaPath ?? 'No area path set'}</div>
            <div className="text-xs text-muted">Team {link.team}{link.sprint ? ` · current sprint ${link.sprint.name}` : ''}{link.syncedAt ? ` · synced ${new Date(link.syncedAt).toLocaleString()}` : ' · never synced'}</div>
          </div>
          <div className="ml-auto flex flex-wrap gap-2">
            <a href={`https://dev.azure.com/simpliigence/${encodeURIComponent(project)}/_backlogs/backlog/${encodeURIComponent(link.team ?? '')}/Stories`} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold text-muted hover:bg-surface-2 hover:text-ink"><ExternalLink size={14} /> ADO backlog</a>
            {canEdit && <Button size="sm" variant="ghost" onClick={() => setEditing(true)}><Pencil size={14} /> Change mapping</Button>}
            <Button size="sm" variant="secondary" disabled={busy} onClick={sync}><RefreshCw size={14} className={busy ? 'animate-spin' : ''} /> Sync now</Button>
          </div>
        </div>
      )}
      {link.lastError && !editing && <div className="rounded-lg border border-gold/40 bg-gold/10 px-4 py-2.5 text-sm text-ink">{link.lastError}</div>}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search items" aria-label="Search items" className="w-56 rounded-lg border border-line bg-surface pl-8 pr-3 py-1.5 text-sm" />
        </div>
        <select value={state} onChange={(e) => setState(e.target.value)} aria-label="ADO state" className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm">
          <option value="all">All states ({rows.length})</option>
          {states.map(([s, n]) => <option key={s} value={s}>{s} ({n})</option>)}
        </select>
      </div>

      {!rows.length && <Card><EmptyState title="No work items yet" description="Nothing is filed under this area path in ADO. Push Ready stories from the User Stories tab." /></Card>}
      {rows.length > 0 && !groups.length && <Card><p className="text-sm text-muted">No items match.</p></Card>}
      {groups.map(({ epic, items }) => (
        <Card key={epic?.id ?? 0} flush>
          <div className="flex items-center gap-3 border-b border-line/60 px-5 py-3">
            {epic ? <button onClick={() => setOpenId(epic.id)} className="min-w-0 text-left font-bold text-ink hover:text-primary">{epic.title}</button> : <span className="font-bold text-ink">No epic</span>}
            {epic && <Badge variant={adoTone(epic.state)}>{epic.state}</Badge>}
            <span className="ml-auto text-xs text-muted tabular-nums">{items.length} item{items.length === 1 ? '' : 's'}</span>
          </div>
          <ul>
            {items.map((r) => (
              <li key={r.id} className="border-b border-line/40 last:border-0">
                <button onClick={() => setOpenId(r.id)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-left hover:bg-surface-2/50 md:flex-nowrap">
                  <span className="shrink-0 font-mono text-xs text-muted">{r.id}</span>
                  <span className="min-w-0 flex-1 truncate font-semibold text-ink">{r.title}</span>
                  {r.work_item_type !== 'User Story' && <span className="shrink-0 text-xs text-muted">{r.work_item_type}</span>}
                  <span className="shrink-0 text-xs text-muted">{r.iteration_path && r.iteration_path !== project ? r.iteration_path.split('\\').pop() : 'No sprint'}</span>
                  <span className="shrink-0 text-xs text-muted">{r.assigned_to ?? 'Unassigned'}</span>
                  <Badge variant={adoTone(r.state)}>{r.state}</Badge>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      ))}
      {openId != null && <AdoItemDrawer planId={planId} id={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}

/** Picks the board: the ADO team and area path. Boards are never created from the Cockpit. */
export function LinkEditor({ planId, team, area, onCancel, onSaved }: { planId: string; team: string | null; area: string | null; onCancel: () => void; onSaved: () => Promise<void> }) {
  const [reading, setReading] = useState(false);
  const [opts, setOpts] = useState<{ teams: string[]; areas: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [t, setT] = useState(team ?? '');
  const [a, setA] = useState(area ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => { adoCall<{ teams: string[]; areas: string[] }>('options').then(setOpts).catch((e) => setErr((e as Error).message)); }, []);
  const refresh = async () => {
    setReading(true);
    try { setOpts(await adoCall<{ teams: string[]; areas: string[] }>('options')); setErr(null); } catch (e) { setErr((e as Error).message); } finally { setReading(false); }
  };
  const pickTeam = (v: string) => {
    setT(v);
    const same = opts?.areas.slice(1).find((x) => x.split('\\').pop()?.toLowerCase() === v.toLowerCase());
    if (!a && same) setA(same);
  };
  const save = async () => {
    setBusy(true);
    try {
      const { error } = await supabase.rpc('delivery_set_ado_link', { p_plan_id: planId, p_team: t, p_area_path: a });
      if (error) throw error;
      await onSaved();
    } catch (e) { alertError(e); setBusy(false); }
  };
  return (
    <Card>
      {err ? <p className="text-sm text-rose">{err}</p> : !opts ? <div className="flex items-center gap-2 text-sm text-muted"><Loader2 size={14} className="animate-spin" /> Reading teams and areas from ADO…</div> : (
        <div className="grid gap-3 md:grid-cols-2">
          <label className="text-xs font-semibold text-ink">ADO team
            <select value={t} onChange={(e) => pickTeam(e.target.value)} className={field}><option value="">Choose a team</option>{opts.teams.map((x) => <option key={x}>{x}</option>)}</select>
          </label>
          <label className="text-xs font-semibold text-ink">Area path
            {/* The first area is the whole ADO project, which would mix every client together. */}
            <select value={a} onChange={(e) => setA(e.target.value)} className={field}><option value="">Choose an area path</option>{opts.areas.slice(1).map((x) => <option key={x}>{x}</option>)}</select>
          </label>
        </div>
      )}
      <div className="mt-3 text-xs text-muted">
        Board not listed? Create it in Azure DevOps first: add the client’s <a className="font-semibold text-primary" href={`${ADO_SETTINGS}/teams`} target="_blank" rel="noopener noreferrer">team</a> and <a className="font-semibold text-primary" href={`${ADO_SETTINGS}/work`} target="_blank" rel="noopener noreferrer">area path</a>, then{' '}
        <button type="button" className="font-semibold text-primary disabled:opacity-50" disabled={reading} onClick={refresh}>{reading ? 'reading the list…' : 'refresh this list'}</button>.
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button size="sm" disabled={busy || !t || !a} onClick={save}>{busy && <Loader2 size={14} className="animate-spin" />} Use this board</Button>
      </div>
    </Card>
  );
}
