/**
 * User Stories: AI-written, build-ready user stories from the project's
 * documents (migration 051, delivery-ai actions stories-plan / -write / -save,
 * story-design, stories-export).
 *
 * Every generation is a new version; the previous one is archived and can be
 * viewed or restored. "Refine" revises the current version with extra context
 * the PM types. Each story links to a heatmap feature and the SOW scope item it
 * covers, and has an on-demand solution design.
 *
 * Generating can end with the Azure DevOps check, which creates the ticked stories there.
 * Stories marked Ready are pushed to the project's Azure DevOps area (one way); once
 * pushed, the story shows its ADO state and opens the live ADO item.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen, Sparkles, Loader2, ChevronDown, ChevronRight, Search, Wand2, FileOutput, History, RotateCcw,
  AlertTriangle, HelpCircle, GitCompare, ListX, LayoutGrid, Copy, RefreshCw, Upload, CheckCheck,
} from 'lucide-react';
import { Card, Button, EmptyState, Drawer, Badge } from '../../components/ui';
import { supabase } from '../../lib/supabase';
import { useDeliveryStore } from '../../store/useDeliveryStore';
import { alertError, toast } from '../../lib/planToast';
import { fmtDate } from '../../lib/deliveryPlan';
import { markdownToHtml, proseClass } from '../../lib/markdown';
import { runAiJob, slotsOf, storiesInOrder, writeStories, type StoryEpic, type StoryPlan, type WrittenStories } from '../../lib/userStories';
import { adoCall, adoTone, useAdoLink, type AdoItem, type PushResult } from '../../lib/ado';
import { AdoItemDrawer, AdoItemPanel } from './AdoItemPanel';
import { PushToAdoDrawer } from './PushToAdoDrawer';

type Priority = 'must' | 'should' | 'could' | 'wont';
type StoryStatus = 'draft' | 'ready' | 'pushed' | 'in_progress' | 'done';

interface StorySet {
  id: string; version: number; state: 'current' | 'archived'; context: string | null;
  review: { summary?: string; gaps?: string[]; conflicts?: string[]; open_questions?: string[]; uncovered_scope?: string[]; epics?: { name: string; description?: string; feature_id: string | null }[]; mode?: string };
  sources: { id: string; name: string; truncated?: boolean }[];
  createdBy: string | null; createdAt: string; archivedAt: string | null;
}
interface Story {
  id: string; setId: string; projectId: string; key: string; epic: string | null; title: string; role: string | null; want: string | null; soThat: string | null;
  description: string | null; acceptanceCriteria: string[]; priority: Priority | null; storyPoints: number | null; sfNotes: string | null;
  dependencies: string | null; sources: string[]; sowRef: string | null; featureId: string | null; status: StoryStatus;
  solutionDesign: string | null; designAt: string | null; designBy: string | null;
  adoId: number | null; adoState: string | null; adoSprint: string | null; adoPushedAt: string | null; adoPushedBy: string | null; adoPushError: string | null;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const toSet = (r: any): StorySet => ({
  id: r.id, version: r.version, state: r.state, context: r.context, review: r.review ?? {}, sources: r.sources ?? [],
  createdBy: r.created_by, createdAt: r.created_at, archivedAt: r.archived_at,
});
const toStory = (r: any): Story => ({
  id: r.id, setId: r.set_id, projectId: r.project_id, key: r.story_key, epic: r.epic, title: r.title, role: r.role, want: r.want, soThat: r.so_that,
  description: r.description, acceptanceCriteria: Array.isArray(r.acceptance_criteria) ? r.acceptance_criteria : [], priority: r.priority,
  storyPoints: r.story_points, sfNotes: r.sf_notes, dependencies: r.dependencies, sources: Array.isArray(r.sources) ? r.sources : [],
  sowRef: r.sow_ref, featureId: r.feature_id, status: r.status, solutionDesign: r.solution_design, designAt: r.design_at, designBy: r.design_by,
  adoId: r.ado_id, adoState: r.ado_state, adoSprint: r.ado_sprint, adoPushedAt: r.ado_pushed_at, adoPushedBy: r.ado_pushed_by, adoPushError: r.ado_push_error,
});
/* eslint-enable @typescript-eslint/no-explicit-any */

const PRIORITY: Record<Priority, { label: string; v: 'danger' | 'warning' | 'info' | 'neutral' }> = {
  must: { label: 'Must', v: 'danger' }, should: { label: 'Should', v: 'warning' }, could: { label: 'Could', v: 'info' }, wont: { label: 'Won’t', v: 'neutral' },
};
const STATUS: Record<StoryStatus, string> = { draft: 'Draft', ready: 'Ready', pushed: 'Pushed to ADO', in_progress: 'In progress', done: 'Done' };

export function UserStoriesTab({ projectId, canEdit, onOpenAdo }: { projectId: string; canEdit: boolean; onOpenAdo: () => void }) {
  const project = useDeliveryStore((s) => s.projects.find((p) => p.id === projectId));
  const features = useDeliveryStore((s) => s.features).filter((f) => f.projectId === projectId);
  const [sets, setSets] = useState<StorySet[]>([]);
  const [viewId, setViewId] = useState<string | null>(null);
  const [stories, setStories] = useState<Story[]>([]);
  const [loading, setLoading] = useState(true);
  const [genMode, setGenMode] = useState<'generate' | 'refine' | null>(null);
  const [designFor, setDesignFor] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [epicF, setEpicF] = useState('all');
  const [featF, setFeatF] = useState('all');
  const [prioF, setPrioF] = useState('all');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [showReview, setShowReview] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [statusF, setStatusF] = useState('all');
  const [adoFor, setAdoFor] = useState<string | null>(null);
  const [pushIds, setPushIds] = useState<string[] | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);
  const { link: adoLink, reload: reloadAdo } = useAdoLink(projectId);
  const adoMapped = !!adoLink?.areaPath;

  const loadSets = useCallback(async (select?: string) => {
    const { data, error } = await supabase.from('delivery_story_sets').select('*').eq('project_id', projectId).order('version', { ascending: false });
    if (error) throw error;
    const list = (data ?? []).map(toSet);
    setSets(list);
    setViewId((cur) => select ?? (cur && list.some((s) => s.id === cur) ? cur : list.find((s) => s.state === 'current')?.id ?? list[0]?.id ?? null));
  }, [projectId]);
  useEffect(() => { setLoading(true); loadSets().catch(alertError).finally(() => setLoading(false)); }, [loadSets]);

  const viewCurrent = sets.some((s) => s.id === viewId && s.state === 'current');
  useEffect(() => {
    if (!viewId) { setStories([]); return; }
    let live = true;
    const read = async () => {
      const { data, error } = await supabase.from('delivery_user_stories').select('*').eq('set_id', viewId).order('order_index');
      if (error) throw error;
      return (data ?? []).map(toStory);
    };
    (async () => {
      const list = await read();
      if (!live) return;
      setStories(list);
      // Show the stored ADO state at once, then the live one.
      if (!viewCurrent || !adoMapped || !list.some((s) => s.adoId)) return;
      await adoCall('story-status', { planId: projectId });
      const fresh = new Map((await read()).map((s) => [s.id, s]));
      if (live) setStories((xs) => xs.map((x) => { const f = fresh.get(x.id); return f ? { ...x, adoState: f.adoState, adoSprint: f.adoSprint } : x; }));
    })().catch((e) => { if (live) alertError(e); });
    return () => { live = false; };
  }, [viewId, viewCurrent, adoMapped, projectId]);

  const view = sets.find((s) => s.id === viewId) ?? null;
  const isCurrent = view?.state === 'current';
  const editable = canEdit && isCurrent;
  const epics = useMemo(() => [...new Set(stories.map((s) => s.epic ?? 'Other'))], [stories]);
  const shown = stories.filter((s) =>
    (epicF === 'all' || (s.epic ?? 'Other') === epicF) &&
    (featF === 'all' || (featF === 'none' ? !s.featureId : s.featureId === featF)) &&
    (prioF === 'all' || s.priority === prioF) &&
    (statusF === 'all' || s.status === statusF) &&
    (!q.trim() || `${s.key} ${s.title} ${s.want ?? ''} ${s.description ?? ''}`.toLowerCase().includes(q.trim().toLowerCase())));

  // SOW coverage: in-scope items that no story references by number or text.
  const scope = project?.frozenRequirements ?? [];
  const uncovered = scope.map((r, i) => ({ n: i + 1, r })).filter(({ n, r }) => !stories.some((s) => {
    const ref = (s.sowRef ?? '').toLowerCase();
    return ref && (new RegExp(`^\\s*${n}[.)\\s]`).test(ref) || ref.includes(r.toLowerCase().slice(0, 40)));
  }));

  const patchStory = async (id: string, patch: Record<string, unknown>, local: Partial<Story>) => {
    const before = stories;
    setStories((xs) => xs.map((s) => (s.id === id ? { ...s, ...local } : s)));
    const { error } = await supabase.from('delivery_user_stories').update(patch).eq('id', id);
    if (error) { setStories(before); alertError(error); }
  };

  const ready = stories.filter((s) => s.status === 'ready');
  const unsent = stories.filter((s) => s.status === 'draft' || s.status === 'ready');
  const drafts = shown.filter((s) => s.status === 'draft');
  /** Draft → Ready; stories in any other status are left alone. */
  const setReady = async (ids: string[]) => {
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await supabase.from('delivery_user_stories').update({ status: 'ready' }).in('id', ids.slice(i, i + 100)).eq('status', 'draft').select('id');
      if (error) throw error;
      const done = new Set((data ?? []).map((r) => r.id as string));
      setStories((xs) => xs.map((s) => (done.has(s.id) ? { ...s, status: 'ready' } : s)));
    }
  };
  const markReady = async (list: Story[]) => {
    if (!window.confirm(`Mark ${list.length} draft ${list.length === 1 ? 'story' : 'stories'} as Ready? Nothing is sent to Azure DevOps until you push.`)) return;
    setBusy('ready');
    try { await setReady(list.map((s) => s.id)); } catch (e) { alertError(e); } finally { setBusy(null); }
  };
  /** Returns the error, for the open panel to show; the panel closes only when everything was pushed. */
  const pushToAdo = async (ids: string[], createEpics: string[]): Promise<string | null> => {
    if (!view) return 'Reload the page and try again.';
    let failed: string | null = null;
    setPushError(null);
    setBusy('push');
    try {
      await setReady(ids);
      const r = await adoCall<PushResult>('push', { planId: projectId, storyIds: ids, createEpics });
      const bad = r.results.find((x) => x.error);
      if (bad) failed = `${r.pushed} pushed to Azure DevOps, ${r.failed} failed. ${bad.key}: ${bad.error}`;
      else {
        setPushIds(null);
        toast(`${r.epicsCreated ? `${r.epicsCreated} epics, ` : ''}${r.created} stories created, ${r.updated} updated in ADO${r.left ? `; ${r.left} left, push again` : ''}`, 'ok');
      }
    } catch (e) { failed = `Push to Azure DevOps failed. ${(e as Error).message}`; } finally {
      const { data, error } = await supabase.from('delivery_user_stories').select('*').eq('set_id', view.id).order('order_index');
      if (error) alertError(error); else setStories((data ?? []).map(toStory));
      setBusy(null);
    }
    setPushError(failed);
    return failed;
  };
  const adoLoaded = (id: string) => (i: AdoItem) => setStories((xs) => xs.map((s) => (s.id === id ? { ...s, adoState: i.state, adoSprint: i.sprint } : s)));

  const addEpicToHeatmap = async (epic: string, description?: string) => {
    if (!view) return;
    setBusy(`epic:${epic}`);
    try {
      const st = useDeliveryStore.getState();
      let f = st.features.find((x) => x.projectId === projectId && x.name.toLowerCase() === epic.toLowerCase());
      if (!f) {
        await st.addFeature(projectId, { name: epic, description: description ?? null });
        f = useDeliveryStore.getState().features.find((x) => x.projectId === projectId && x.name === epic.trim());
      }
      if (!f) throw new Error('Feature was not created');
      const { error } = await supabase.from('delivery_user_stories').update({ feature_id: f.id }).eq('set_id', view.id).eq('epic', epic).is('feature_id', null);
      if (error) throw error;
      const fid = f.id;
      setStories((xs) => xs.map((s) => ((s.epic ?? 'Other') === epic && !s.featureId ? { ...s, featureId: fid } : s)));
      toast(`“${epic}” added to the heatmap and linked`, 'ok');
    } catch (e) { alertError(e); } finally { setBusy(null); }
  };

  const exportDoc = async () => {
    if (!view) return;
    setBusy('export');
    try {
      await useDeliveryStore.getState().ai('stories-export', { setId: view.id });
      await useDeliveryStore.getState().loadDetail(projectId);
      toast(`User Stories v${view.version} saved to Documents`, 'ok');
    } catch (e) { alertError(e); } finally { setBusy(null); }
  };

  const restore = async () => {
    if (!view || !window.confirm(`Make v${view.version} the current version? The current version will be archived.`)) return;
    setBusy('restore');
    try {
      const { error } = await supabase.rpc('delivery_restore_story_set', { p_set_id: view.id });
      if (error) throw error;
      await loadSets(view.id);
      toast(`v${view.version} is now current`, 'ok');
    } catch (e) { alertError(e); } finally { setBusy(null); }
  };

  if (loading) return <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted"><Loader2 size={16} className="animate-spin" /> Loading user stories…</div>;

  const dialog = <GenerateDialog projectId={projectId} mode={genMode} current={sets.find((s) => s.state === 'current') ?? null}
    onClose={() => setGenMode(null)} adoArea={adoLink?.areaPath ?? null}
    onDone={async (setId, toAdo) => {
      setGenMode(null);
      await loadSets(setId);
      if (!toAdo) return;
      const { data, error } = await supabase.from('delivery_user_stories').select('id').eq('set_id', setId).in('status', ['draft', 'ready']).order('order_index');
      if (error) throw error;
      if (data?.length) setPushIds(data.map((x) => x.id as string));
    }} />;

  if (!sets.length) {
    return (
      <Card>
        <EmptyState icon={<BookOpen size={36} />} title="No user stories yet"
          description="Claude reads every document on this project (SOW, requirements, transcripts, designs), reviews them for gaps and conflicts, and writes detailed, build-ready user stories linked to the heatmap and the SOW scope." />
        {canEdit && <div className="flex justify-center pb-2"><Button onClick={() => setGenMode('generate')}><Sparkles size={14} /> Generate user stories</Button></div>}
        {dialog}
      </Card>
    );
  }

  const points = stories.reduce((n, s) => n + (s.storyPoints ?? 0), 0);
  const designed = stories.filter((s) => s.solutionDesign).length;
  const linked = stories.filter((s) => s.featureId).length;
  const r = view?.review ?? {};
  const unlinkedEpics = (r.epics ?? []).filter((e) => stories.some((s) => (s.epic ?? 'Other') === e.name && !s.featureId));

  return (
    <div className="space-y-4">
      {/* Version bar */}
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex items-center gap-2 text-sm text-muted">
          <History size={15} />
          <select value={viewId ?? ''} onChange={(e) => setViewId(e.target.value)} className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm text-ink">
            {sets.map((s) => <option key={s.id} value={s.id}>v{s.version} · {s.state === 'current' ? 'Current' : 'Archived'} · {fmtDate(s.createdAt.slice(0, 10))}</option>)}
          </select>
        </label>
        {view && <span className="text-xs text-muted">{view.review.mode === 'refine' ? 'Refined' : 'Generated'}{view.createdBy ? ` by ${view.createdBy}` : ''} from {view.sources.length} document{view.sources.length === 1 ? '' : 's'}</span>}
        <div className="ml-auto flex flex-wrap gap-2">
          {editable && adoLink && (adoMapped
            ? <Button size="sm" disabled={!!busy || !ready.length} title={ready.length ? `Into ${adoLink.areaPath}` : 'Mark stories Ready first'} onClick={() => setPushIds(ready.map((s) => s.id))}>{busy === 'push' ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} {ready.length ? `Push ${ready.length} Ready to ADO` : 'Push to ADO'}</Button>
            : <Button size="sm" variant="secondary" onClick={() => (unsent.length ? setPushIds(unsent.map((s) => s.id)) : onOpenAdo())}><Upload size={14} /> Add to Azure DevOps</Button>)}
          {canEdit && isCurrent && <Button size="sm" variant="secondary" onClick={() => setGenMode('refine')}><Wand2 size={14} /> Refine with more context</Button>}
          {canEdit && isCurrent && <Button size="sm" variant="secondary" onClick={() => setGenMode('generate')}><RefreshCw size={14} /> Regenerate from documents</Button>}
          {canEdit && !isCurrent && <Button size="sm" variant="secondary" disabled={!!busy} onClick={restore}>{busy === 'restore' ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />} Restore this version</Button>}
          {canEdit && <Button size="sm" variant="ghost" disabled={!!busy} onClick={exportDoc}>{busy === 'export' ? <Loader2 size={14} className="animate-spin" /> : <FileOutput size={14} />} Save to Documents</Button>}
        </div>
      </div>
      {view && !isCurrent && (
        <div className="rounded-lg border border-gold/40 bg-gold/10 px-4 py-2.5 text-sm text-ink">
          Archived version v{view.version}{view.archivedAt ? `, archived ${fmtDate(view.archivedAt.slice(0, 10))}` : ''}. Read-only — restore it to work on it again.
        </div>
      )}

      {pushError && (
        <div role="alert" className="flex items-start gap-3 rounded-lg border border-rose/40 bg-rose/10 px-4 py-2.5 text-sm text-ink">
          <span className="min-w-0 flex-1 break-words">{pushError}</span>
          <button className="shrink-0 text-xs font-semibold text-muted hover:text-ink" onClick={() => setPushError(null)}>Dismiss</button>
        </div>
      )}

      {/* Tiles */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <Tile label="Stories" value={String(stories.length)} sub={`${epics.length} epics`} />
        <Tile label="Story points" value={String(points)} />
        <Tile label="Linked to heatmap" value={`${linked}/${stories.length}`} tone={linked < stories.length ? 'gold' : undefined} />
        <Tile label="SOW scope covered" value={scope.length ? `${scope.length - uncovered.length}/${scope.length}` : '—'} tone={uncovered.length ? 'rose' : undefined} />
        <Tile label="Solution designs" value={`${designed}/${stories.length}`} />
      </div>

      {/* Document review */}
      <Card flush>
        <button onClick={() => setShowReview((v) => !v)} className="w-full flex items-center gap-2 px-5 py-3 text-left">
          {showReview ? <ChevronDown size={16} className="text-muted" /> : <ChevronRight size={16} className="text-muted" />}
          <span className="font-bold text-ink">Document review</span>
          <span className="text-xs text-muted">{(r.gaps?.length ?? 0)} gaps · {(r.conflicts?.length ?? 0)} conflicts · {(r.open_questions?.length ?? 0)} open questions</span>
        </button>
        {showReview && (
          <div className="border-t border-line/60 px-5 py-4 space-y-4 text-sm">
            {r.summary && <p className="text-ink">{r.summary}</p>}
            {view?.context && <div className="rounded-lg bg-surface-2/60 px-3 py-2 text-xs"><span className="font-semibold text-ink">Context used for this version: </span><span className="text-muted whitespace-pre-wrap">{view.context}</span></div>}
            <div className="grid gap-4 md:grid-cols-2">
              <ReviewList icon={<AlertTriangle size={14} className="text-gold" />} title="Gaps" items={r.gaps} />
              <ReviewList icon={<GitCompare size={14} className="text-rose" />} title="Conflicts between documents" items={r.conflicts} />
              <ReviewList icon={<HelpCircle size={14} className="text-brand" />} title="Open questions for the client" items={r.open_questions} />
              <ReviewList icon={<ListX size={14} className="text-rose" />} title="SOW scope with no story" items={uncovered.map((u) => `${u.n}. ${u.r}`)} empty={scope.length ? 'Every in-scope item has a story.' : 'No frozen scope on this project.'} />
            </div>
            {editable && unlinkedEpics.length > 0 && (
              <div className="rounded-lg border border-line px-3 py-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-ink"><LayoutGrid size={14} /> Epics not on the heatmap</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {unlinkedEpics.map((e) => (
                    <button key={e.name} disabled={!!busy} onClick={() => addEpicToHeatmap(e.name, e.description)}
                      className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2.5 py-1 text-xs font-semibold text-muted hover:text-ink disabled:opacity-50">
                      {busy === `epic:${e.name}` ? <Loader2 size={12} className="animate-spin" /> : '+'} {e.name}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {!!view?.sources.length && <div className="text-xs text-muted">Read: {view.sources.map((s) => `${s.name}${s.truncated ? ' (cut)' : ''}`).join(' · ')}</div>}
          </div>
        )}
      </Card>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search stories" className="w-56 rounded-lg border border-line bg-surface pl-8 pr-3 py-1.5 text-sm" />
        </div>
        <select value={epicF} onChange={(e) => setEpicF(e.target.value)} className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm">
          <option value="all">All epics</option>{epics.map((e) => <option key={e} value={e}>{e}</option>)}
        </select>
        <select value={featF} onChange={(e) => setFeatF(e.target.value)} className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm">
          <option value="all">All heatmap features</option><option value="none">Not linked</option>
          {features.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select>
        <select value={prioF} onChange={(e) => setPrioF(e.target.value)} className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm">
          <option value="all">All priorities</option>{(Object.keys(PRIORITY) as Priority[]).map((p) => <option key={p} value={p}>{PRIORITY[p].label}</option>)}
        </select>
        <select value={statusF} onChange={(e) => setStatusF(e.target.value)} aria-label="Status" className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm">
          <option value="all">All statuses</option>{(Object.keys(STATUS) as StoryStatus[]).map((k) => <option key={k} value={k}>{STATUS[k]}</option>)}
        </select>
        <span className="text-xs text-muted">{shown.length} shown</span>
        {editable && drafts.length > 0 && (
          <Button size="sm" variant="secondary" className="ml-auto" disabled={!!busy} title="Draft stories shown by the filters" onClick={() => markReady(drafts)}>
            {busy === 'ready' ? <Loader2 size={14} className="animate-spin" /> : <CheckCheck size={14} />} Mark {drafts.length} Draft as Ready
          </Button>
        )}
      </div>

      {/* Stories by epic */}
      {epics.filter((e) => shown.some((s) => (s.epic ?? 'Other') === e)).map((e) => {
        const rows = shown.filter((s) => (s.epic ?? 'Other') === e);
        const epicDrafts = rows.filter((s) => s.status === 'draft');
        return (
          <Card key={e} flush>
            <div className="flex items-center gap-3 px-5 py-3 border-b border-line/60">
              <span className="font-bold text-ink">{e}</span>
              <span className="text-xs text-muted tabular-nums">{rows.length} stories · {rows.reduce((n, s) => n + (s.storyPoints ?? 0), 0)} pts</span>
              {editable && epicDrafts.length > 0 && epicDrafts.length < drafts.length && (
                <button disabled={!!busy} onClick={() => markReady(epicDrafts)} className="ml-auto shrink-0 text-xs font-semibold text-primary disabled:opacity-50">Mark {epicDrafts.length} Draft as Ready</button>
              )}
            </div>
            <ul>
              {rows.map((s) => (
                <StoryRow key={s.id} s={s} open={!!open[s.id]} onToggle={() => setOpen((o) => ({ ...o, [s.id]: !o[s.id] }))}
                  features={features} editable={editable} canDesign={canEdit}
                  onPatch={patchStory} onDesign={() => setDesignFor(s.id)}
                  canPush={editable && adoMapped && !busy} onPush={() => setPushIds([s.id])} onAdo={() => setAdoFor(s.id)} onAdoLoaded={adoLoaded(s.id)} />
              ))}
            </ul>
          </Card>
        );
      })}

      {dialog}
      {pushIds && <PushToAdoDrawer planId={projectId} team={adoLink?.team ?? null} areaPath={adoLink?.areaPath ?? null} storyIds={pushIds} onMapped={reloadAdo} onClose={() => setPushIds(null)} onPush={pushToAdo} />}
      {adoFor && <AdoItemDrawer planId={projectId} storyId={adoFor} onClose={() => setAdoFor(null)} onLoaded={adoLoaded(adoFor)} />}
      <DesignDrawer story={stories.find((s) => s.id === designFor) ?? null} canEdit={canEdit} onClose={() => setDesignFor(null)}
        onSaved={(st) => setStories((xs) => xs.map((x) => (x.id === st.id ? st : x)))} />
    </div>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'rose' | 'gold' }) {
  return (
    <div className="rounded-xl border border-line/70 bg-surface px-4 py-3">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">{label}</div>
      <div className={`text-xl font-bold tabular-nums ${tone === 'rose' ? 'text-rose' : tone === 'gold' ? 'text-gold' : 'text-ink'}`}>{value}</div>
      {sub && <div className="text-xs text-muted">{sub}</div>}
    </div>
  );
}

function ReviewList({ icon, title, items, empty = 'None found.' }: { icon: React.ReactNode; title: string; items?: string[]; empty?: string }) {
  return (
    <div>
      <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted">{icon} {title} <span className="tabular-nums">{items?.length ?? 0}</span></div>
      {items?.length ? <ul className="mt-1.5 list-disc pl-5 space-y-1 text-ink">{items.map((x, i) => <li key={i}>{x}</li>)}</ul> : <div className="mt-1.5 text-muted">{empty}</div>}
    </div>
  );
}

function StoryRow({ s, open, onToggle, features, editable, canDesign, onPatch, onDesign, canPush, onPush, onAdo, onAdoLoaded }: {
  s: Story; open: boolean; onToggle: () => void; features: { id: string; name: string }[]; editable: boolean; canDesign: boolean;
  onPatch: (id: string, patch: Record<string, unknown>, local: Partial<Story>) => Promise<void>; onDesign: () => void;
  canPush: boolean; onPush: () => void; onAdo: () => void; onAdoLoaded: (i: AdoItem) => void;
}) {
  const p = s.priority ? PRIORITY[s.priority] : null;
  const sel = 'rounded-md border border-line bg-surface px-2 py-1 text-xs disabled:opacity-70';
  return (
    <li className="border-b border-line/40 last:border-0">
      <div className="flex flex-wrap md:flex-nowrap items-center gap-2 px-5 py-2.5">
        <button onClick={onToggle} className="flex items-center gap-2 min-w-0 flex-1 text-left">
          {open ? <ChevronDown size={15} className="shrink-0 text-muted" /> : <ChevronRight size={15} className="shrink-0 text-muted" />}
          <span className="shrink-0 font-mono text-xs text-muted">{s.key}</span>
          <span className="font-semibold text-ink truncate">{s.title}</span>
        </button>
        {s.adoId && (
          <button onClick={onAdo} title={`Azure DevOps item ${s.adoId}${s.adoSprint ? `, ${s.adoSprint}` : ', no sprint'}. Click for details.`} className="shrink-0 rounded-md hover:opacity-80">
            <Badge variant={adoTone(s.adoState)}>ADO: {s.adoState ?? s.adoId}</Badge>
          </button>
        )}
        {s.status === 'ready' && canPush && (
          <button onClick={onPush} className="shrink-0 inline-flex items-center gap-1 rounded-md bg-surface px-2.5 py-1 text-xs font-semibold text-primary ring-1 ring-inset ring-line hover:bg-surface-2"><Upload size={12} /> Push to ADO</button>
        )}
        {p && <Badge variant={p.v}>{p.label}</Badge>}
        {s.storyPoints != null && <span className="shrink-0 text-xs text-muted tabular-nums w-12 text-right">{s.storyPoints} pts</span>}
        <select value={s.featureId ?? ''} disabled={!editable} title="Heatmap feature" className={`${sel} w-44`}
          onChange={(e) => onPatch(s.id, { feature_id: e.target.value || null }, { featureId: e.target.value || null })}>
          <option value="">— no heatmap feature —</option>
          {features.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select>
        <select value={s.status} disabled={!editable || s.status === 'pushed'} title={s.status === 'pushed' ? 'Tracked in Azure DevOps' : undefined} aria-label="Status" className={`${sel} w-32`}
          onChange={(e) => onPatch(s.id, { status: e.target.value }, { status: e.target.value as StoryStatus })}>
          {(Object.keys(STATUS) as StoryStatus[]).map((k) => <option key={k} value={k} disabled={k === 'pushed' && !s.adoId}>{STATUS[k]}</option>)}
        </select>
        <button onClick={onDesign} disabled={!s.solutionDesign && !canDesign}
          className={`shrink-0 inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold ring-1 ring-inset disabled:opacity-40 ${s.solutionDesign ? 'bg-green/15 text-green ring-green/30' : 'bg-surface text-primary ring-line hover:bg-surface-2'}`}>
          <Sparkles size={12} /> {s.solutionDesign ? 'View design' : 'Create design'}
        </button>
      </div>
      {s.adoPushError && <div className="px-12 pb-2 text-xs text-rose">Push failed: {s.adoPushError}</div>}
      {open && (
        <div className="px-5 md:px-12 pb-4 space-y-3 text-sm">
          <p className="text-ink"><span className="text-muted">As a</span> <b>{s.role ?? 'user'}</b>, <span className="text-muted">I want</span> {s.want} <span className="text-muted">so that</span> {s.soThat}.</p>
          {s.description && <p className="text-ink">{s.description}</p>}
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">Acceptance criteria</div>
            <ul className="mt-1 list-disc pl-5 space-y-1 text-ink">{s.acceptanceCriteria.map((a, i) => <li key={i}>{a}</li>)}</ul>
          </div>
          {s.sfNotes && <Field label="Salesforce notes" value={s.sfNotes} />}
          {s.dependencies && <Field label="Dependencies" value={s.dependencies} />}
          {s.sowRef && <Field label="SOW scope item" value={s.sowRef} />}
          {s.sources.length > 0 && <Field label="Sources" value={s.sources.join(' · ')} />}
          {s.adoId && (
            <div className="rounded-lg border border-line px-4 py-3">
              <div className="mb-2 flex flex-wrap items-center gap-x-2 text-sm font-bold text-ink">In Azure DevOps
                {s.adoPushedAt && <span className="text-xs font-normal text-muted">pushed {fmtDate(s.adoPushedAt.slice(0, 10))}{s.adoPushedBy ? ` by ${s.adoPushedBy}` : ''}</span>}
              </div>
              <AdoItemPanel planId={s.projectId} storyId={s.id} onLoaded={onAdoLoaded} />
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return <div><div className="text-[11px] font-semibold uppercase tracking-wide text-muted">{label}</div><div className="mt-0.5 text-ink whitespace-pre-wrap">{value}</div></div>;
}

function GenerateDialog({ projectId, mode, current, adoArea, onClose, onDone }: {
  projectId: string; mode: 'generate' | 'refine' | null; current: StorySet | null; adoArea: string | null; onClose: () => void; onDone: (setId: string, toAdo: boolean) => Promise<void>;
}) {
  const allDocs = useDeliveryStore((s) => s.documents);
  const docs = useMemo(() => allDocs.filter((d) => d.projectId === projectId && d.textStatus === 'ok' && d.generator !== 'story_set'), [allDocs, projectId]);
  const [pick, setPick] = useState<Record<string, boolean>>({});
  const [context, setContext] = useState('');
  const [toAdo, setToAdo] = useState(true);
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [step, setStep] = useState('');
  // An unfinished run, so trying again continues it instead of starting over.
  const kept = useRef<{ inputs: string; plan: StoryPlan; written: WrittenStories } | null>(null);
  const [stopped, setStopped] = useState<{ inputs: string; error: string; done: number; total: number } | null>(null);
  useEffect(() => { if (!busy) return; const t = setInterval(() => setElapsed((n) => n + 1), 1000); return () => clearInterval(t); }, [busy]);
  if (!mode) return null;
  const allPicked = docs.every((d) => pick[d.id] !== false);
  const ids = docs.filter((d) => pick[d.id] !== false).map((d) => d.id);
  const refine = mode === 'refine';

  const inputs = JSON.stringify([mode, current?.id, context.trim(), ids]);
  const resume = stopped?.inputs === inputs ? stopped : null;

  const save = async (plan: StoryPlan, written: WrittenStories) => {
    setStep('Saving the new version…');
    const saved = await useDeliveryStore.getState().ai<{ setId: string; count: number }>('stories-save', {
      projectId, refine, context: context.trim() || undefined, review: plan.review,
      epics: plan.epics.map((e) => ({ name: e.name, description: e.description, feature_id: e.feature_id })),
      sources: plan.sources, stories: storiesInOrder(plan, written),
    });
    kept.current = null; setStopped(null); setContext('');
    toast(`${saved.count} stories in ${plan.epics.length} epics — v${(current?.version ?? 0) + 1}${current ? `; v${current.version} archived` : ''}`, 'ok');
    await onDone(saved.setId, toAdo);
  };
  const run = async (saveOnly = false) => {
    setBusy(true); setElapsed(0);
    const base = { projectId, refine, context: context.trim() || undefined, sourceIds: allPicked ? undefined : ids };
    try {
      if (kept.current?.inputs !== inputs) {
        // 1. Review the documents and outline every story title by epic (two background jobs, side by side).
        kept.current = null; setStopped(null);
        setStep('Reviewing documents and planning epics…');
        const [rev, outline] = await Promise.all([
          runAiJob<{ review: Record<string, unknown>; sources: unknown[] }>('stories-review', base),
          runAiJob<{ epics: StoryEpic[] }>('stories-outline', base),
        ]);
        kept.current = { inputs, plan: { review: rev.review, sources: rev.sources, epics: outline.epics }, written: new Map() };
      }
      const { plan, written } = kept.current;
      if (!saveOnly) {
        // 2. Write the full stories a few at a time.
        const total = slotsOf(plan).length;
        const progress = (done: number) => setStep(`Writing ${total} stories in ${plan.epics.length} epics… ${done}/${total}`);
        progress(written.size);
        const failed = await writeStories(plan, written, base, progress);
        if (failed) { setStopped({ inputs, error: failed.message, done: written.size, total }); return; }
      }
      // 3. Save as a new version (the current one is archived).
      await save(plan, written);
    } catch (e) {
      const k = kept.current as { plan: StoryPlan; written: WrittenStories } | null;
      setStopped({ inputs, error: (e as Error).message, done: k?.written.size ?? 0, total: k ? slotsOf(k.plan).length : 0 });
    } finally { setBusy(false); setStep(''); }
  };

  return (
    <Drawer open onClose={busy ? () => undefined : onClose} title={refine ? `Refine user stories (v${current?.version} → v${(current?.version ?? 0) + 1})` : current ? 'Regenerate user stories from documents' : 'Generate user stories'} width="max-w-xl">
      <div className="space-y-4 text-sm">
        <p className="text-muted">
          {refine
            ? 'Claude revises the current version with the context below: it keeps story IDs that continue, rewrites what changes, and adds or drops stories. Solution designs carry over for stories that don’t change.'
            : 'Claude reviews every selected document for gaps and conflicts, breaks the scope into epics mapped to the heatmap, and writes detailed stories with acceptance criteria and Salesforce notes.'}
          {current ? ` The current version (v${current.version}) is archived and stays viewable.` : ''}
          {!refine && current ? ' Stories already in ADO keep their ADO item only if the new title is the same; use Refine to keep them linked.' : ''}
        </p>
        <label className="block text-xs font-semibold text-ink">{refine ? 'More context' : 'Extra context (optional)'}
          <textarea value={context} onChange={(e) => setContext(e.target.value)} rows={refine ? 7 : 4}
            placeholder={refine ? 'e.g. Client confirmed in the 2 Dec workshop: leads come from HubSpot, not web forms. Approvals need two levels above $50k. Drop the mobile stories — out of phase 1.' : 'e.g. Focus on phase 1 only. Personas: inside sales, field sales, sales ops.'}
            className="mt-1 block w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm font-normal" />
        </label>
        <div>
          <div className="flex items-center justify-between text-xs font-semibold text-ink">
            <span>Documents to read ({ids.length} of {docs.length})</span>
            {docs.length > 0 && <button className="text-primary" onClick={() => setPick(Object.fromEntries(docs.map((d) => [d.id, !allPicked])))}>{allPicked ? 'Clear all' : 'Select all'}</button>}
          </div>
          {docs.length === 0 ? (
            <p className="mt-1 text-muted">No readable documents yet — Claude will work from the frozen scope only. Add the SOW and requirements under Documents for better stories.</p>
          ) : (
            <ul className="mt-1.5 max-h-64 overflow-y-auto rounded-lg border border-line divide-y divide-line/50">
              {docs.map((d) => (
                <li key={d.id}>
                  <label className="flex items-center gap-2 px-3 py-1.5">
                    <input type="checkbox" checked={pick[d.id] !== false} onChange={(e) => setPick((p) => ({ ...p, [d.id]: e.target.checked }))} />
                    <span className="flex-1 truncate text-ink">{d.name}</span>
                    <span className="text-[11px] text-muted">{d.docType ?? 'Other'}{d.state === 'frozen' ? ' · frozen' : ''}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" disabled={busy} checked={toAdo} onChange={(e) => setToAdo(e.target.checked)} />
          <span className="text-ink">Create the stories in Azure DevOps
            <span className="block text-xs text-muted">When they’re written, you {adoArea ? 'check the list and confirm' : 'pick the board, check the list and confirm'}.{adoArea ? ` They go to ${adoArea}.` : ''}</span>
          </span>
        </label>
        {busy && (
          <div className="flex items-center gap-2 rounded-lg bg-surface-2/60 px-3 py-2 text-muted">
            <Loader2 size={14} className="animate-spin" /> {step || 'Working…'} {elapsed}s · usually 2–4 minutes; keep this panel open
          </div>
        )}
        {!busy && resume && (
          <div role="alert" className="rounded-lg border border-gold/40 bg-gold/10 px-3 py-2 text-ink">
            <div className="font-semibold">{resume.total ? `${resume.done} of ${resume.total} stories are written` : 'The document review or epic plan failed'}</div>
            <div className="mt-0.5 break-words text-xs">{resume.error}</div>
            {resume.done > 0 && <div className="mt-1 text-xs text-muted">Continue writes only what’s missing. The finished stories are kept until you close this page or change the context or documents.</div>}
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          {!busy && resume && resume.done > 0 && resume.done < resume.total && (
            <Button variant="secondary" onClick={() => run(true)}>Save only these {resume.done}</Button>
          )}
          <Button disabled={busy || (refine && !context.trim())} onClick={() => run()}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />} {resume?.total ? 'Continue' : resume ? 'Try again' : refine ? 'Create refined version' : 'Generate'}
          </Button>
        </div>
      </div>
    </Drawer>
  );
}

function DesignDrawer({ story, canEdit, onClose, onSaved }: { story: Story | null; canEdit: boolean; onClose: () => void; onSaved: (s: Story) => void }) {
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState('');
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => { if (!busy) return; const t = setInterval(() => setElapsed((n) => n + 1), 1000); return () => clearInterval(t); }, [busy]);
  if (!story) return null;
  const run = async () => {
    setBusy(true); setElapsed(0);
    try {
      const out = await runAiJob<{ story: unknown }>('story-design', { projectId: story.projectId, storyId: story.id, notes: notes.trim() || undefined });
      onSaved(toStory(out.story)); setNotes('');
      toast('Solution design saved', 'ok');
    } catch (e) { alertError(e); } finally { setBusy(false); }
  };
  return (
    <Drawer open onClose={busy ? () => undefined : onClose} title={`${story.key} · Solution design`} width="max-w-3xl">
      <div className="space-y-4">
        <div className="text-sm font-semibold text-ink">{story.title}</div>
        {story.solutionDesign ? (
          <>
            <div className="flex items-center justify-between text-xs text-muted">
              <span>{story.designAt ? `Created ${fmtDate(story.designAt.slice(0, 10))}` : ''}{story.designBy ? ` by ${story.designBy}` : ''}</span>
              <button className="inline-flex items-center gap-1 font-semibold text-primary" onClick={() => { void navigator.clipboard.writeText(story.solutionDesign ?? ''); toast('Copied', 'ok'); }}><Copy size={12} /> Copy Markdown</button>
            </div>
            <div className={proseClass} dangerouslySetInnerHTML={{ __html: markdownToHtml(story.solutionDesign) }} />
          </>
        ) : (
          <p className="text-sm text-muted">No design yet. Claude designs this story from its acceptance criteria, the project documents it came from, the other stories in this version and the project context: data model, automation, UI, security, test approach and effort.</p>
        )}
        {canEdit && (
          <div className="space-y-2 border-t border-line pt-4">
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3}
              placeholder={story.solutionDesign ? 'What to change, e.g. use a record-triggered Flow instead of Apex; the client has Shield.' : 'Optional: constraints or preferences, e.g. no custom code, reuse the Account approval process.'}
              className="block w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm" />
            <div className="flex items-center justify-end gap-3">
              {busy && <span className="text-xs text-muted">Designing… {elapsed}s</span>}
              <Button disabled={busy} onClick={run}>{busy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />} {story.solutionDesign ? 'Regenerate design' : 'Create solution design'}</Button>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
