/**
 * Supabase Edge Function: ado-sync
 *
 * Azure DevOps ↔ Project Plans. A plan (delivery_projects) is linked to one ADO team and
 * area path (ado_team / ado_area_path, set on the plan's Azure DevOps tab). This function:
 *   - mirrors every work item under that area path into ado_work_items
 *   - pushes Ready user stories into ADO (one way: Cockpit → ADO) and reads their state back
 *   - reads one work item live, with its acceptance criteria, sprint and comments
 *   - lists / reads wiki pages live (nothing is stored)
 *   - writes the Cockpit plan link into the ADO team's description
 * Plans are linked whatever their status — completed / archived plans keep their ADO data.
 *
 * Actions (body.action):
 *   probe                       → is ADO_PAT set and does it work
 *   options                     → teams + area paths, for the link dropdowns
 *   sync   { planId }           → mirror one plan
 *   cron                        → every linked plan, from pg_cron (X-Cron-Secret)
 *   push   { planId, storyIds?, createEpics?, dryRun? } → create / update the plan's Ready stories in ADO.
 *                                 createEpics names the epics the person agreed to add to the board
 *                                 dryRun asks ADO to validate only; nothing is saved anywhere
 *   push-preview { planId, storyIds? } → what a push would do: create or update, board stories that
 *                                 look the same, and whether the epic exists. Writes nothing
 *   story-status { planId }     → refresh the ADO state of the plan's pushed stories
 *   item   { planId, storyId | id } → one work item, live
 *   wiki   { planId, path? }    → wiki page tree, or one page's markdown when path is a page
 *   backlink { planId }         → put "Delivery Cockpit plan: <url>" in the ADO team description
 *
 * Secrets: ADO_PAT (Work Items Read & write, Wiki Read, Project and Team Read & write),
 * optional ADO_ORG (default "simpliigence"), SUPABASE_SERVICE_ROLE_KEY.
 */

/// <reference lib="deno.ns" />

// @ts-expect-error Deno npm specifier
import { createClient } from 'npm:@supabase/supabase-js@2';
import { findMatches, indexBoard } from './match.ts';

// @ts-expect-error Deno runtime
const env = (name: string) => Deno.env.get(name);
const SUPABASE_URL = env('SUPABASE_URL')!;
const SERVICE_KEY = env('SUPABASE_SERVICE_ROLE_KEY')!;
const ANON_KEY = env('SUPABASE_ANON_KEY')!;
const ORG = env('ADO_ORG') || 'simpliigence';
const ADO = `https://dev.azure.com/${ORG}`;
const APP_URL = 'https://deliverycockpit.simpliigence.com';
const DEFAULT_PROJECT = 'Salesforce Delivery';
const BACKLINK_PREFIX = 'Delivery Cockpit plan:';
const MAX_PUSH = 150;
const FIELDS = [
  'System.Id', 'System.WorkItemType', 'System.Title', 'System.State', 'System.BoardColumn', 'System.AreaPath',
  'System.IterationPath', 'System.AssignedTo', 'System.Parent', 'System.Tags', 'System.CreatedDate', 'System.ChangedDate',
  'Microsoft.VSTS.Common.ClosedDate', 'Microsoft.VSTS.Scheduling.StoryPoints', 'Microsoft.VSTS.Common.Priority',
];

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Content-Type': 'application/json',
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });
class UserError extends Error { status: number; constructor(m: string, status = 400) { super(m); this.status = status; } }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const svc = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const NO_PAT = 'Azure DevOps isn’t connected yet. In Azure DevOps create a personal access token (Work Items: Read & write, Wiki: Read, Project and Team: Read & write), then in Supabase → Edge Functions → Secrets add it as ADO_PAT.';
const NO_WRITE = 'The Azure DevOps token can read work items but not write them. In Azure DevOps → Personal access tokens, edit the Delivery Cockpit token and set Work Items to Read & write.';

async function ado(url: string, init: RequestInit = {}): Promise<Row> {
  const pat = env('ADO_PAT');
  if (!pat) throw new UserError(NO_PAT, 412);
  const r = await fetch(url, {
    ...init,
    headers: { Authorization: `Basic ${btoa(':' + pat)}`, 'Content-Type': 'application/json', Accept: 'application/json', ...((init.headers as Record<string, string>) ?? {}) },
  });
  const text = await r.text();
  if (r.status === 401 || r.status === 203) throw new UserError('Azure DevOps rejected the token (expired, revoked, missing a permission, or not for this organization). Check the ADO_PAT secret.', 401);
  if (r.status === 403) {
    let msg = text.slice(0, 200);
    try { msg = (JSON.parse(text) as Row).message ?? msg; } catch { /* keep the raw text */ }
    throw new UserError(`Azure DevOps refused this: ${msg}`, 403);
  }
  if (!r.ok) {
    let msg = text.slice(0, 300);
    try { msg = (JSON.parse(text) as Row).message ?? msg; } catch { /* keep the raw text */ }
    throw new UserError(`Azure DevOps error (${r.status}): ${msg}`, r.status === 404 ? 404 : 502);
  }
  return text ? JSON.parse(text) : {};
}
const p = (s: string) => encodeURIComponent(s);
const wiqlQuote = (s: string) => s.replace(/'/g, "''");
const itemUrl = (project: string, id: number) => `${ADO}/${p(project)}/_workitems/edit/${id}`;
/** Last part of the iteration path; the root iteration means no sprint is set. */
const sprintOf = (iteration: unknown, project: string): string | null => {
  const path = String(iteration ?? '');
  return !path || path === project ? null : path.split('\\').pop() ?? null;
};
const underArea = (area: unknown, root: string) => {
  const a = String(area ?? '').toLowerCase(); const r = root.toLowerCase();
  return a === r || a.startsWith(`${r}\\`);
};

async function listTeams(project: string) {
  const j = await ado(`${ADO}/_apis/projects/${p(project)}/teams?$top=500&api-version=7.1`);
  return ((j.value ?? []) as Row[]).map((t) => ({ name: t.name as string, description: (t.description as string) ?? '' }));
}
async function listAreas(project: string): Promise<string[]> {
  const j = await ado(`${ADO}/${p(project)}/_apis/wit/classificationnodes/areas?$depth=10&api-version=7.1`);
  const out: string[] = [];
  const walk = (n: Row, path: string) => {
    out.push(path);
    for (const c of (n.children ?? []) as Row[]) walk(c, `${path}\\${c.name}`);
  };
  walk(j, j.name ?? project);
  return out;
}

async function batch(project: string, ids: number[], fields: string[]): Promise<Row[]> {
  const out: Row[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const b = await ado(`${ADO}/${p(project)}/_apis/wit/workitemsbatch?api-version=7.1`, {
      method: 'POST', body: JSON.stringify({ ids: ids.slice(i, i + 200), fields, errorPolicy: 'omit' }),
    });
    for (const it of (b.value ?? []) as Row[]) if (it?.fields) out.push(it);
  }
  return out;
}

/* ── Mirror ───────────────────────────────────────────────────────────── */

async function syncPlan(plan: Row) {
  const project = plan.ado_project || DEFAULT_PROJECT;
  const now = new Date().toISOString();
  try {
    if (!plan.ado_area_path) {
      await svc.from('ado_work_items').delete().eq('plan_id', plan.id);
      await svc.from('delivery_projects').update({ ado_synced_at: now, ado_last_error: 'No area path set — pick the team’s area on the Azure DevOps tab.' }).eq('id', plan.id);
      return { planId: plan.id, items: 0, note: 'no area path' };
    }
    const q = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${wiqlQuote(project)}' AND [System.AreaPath] UNDER '${wiqlQuote(plan.ado_area_path)}' ORDER BY [System.Id]`;
    const w = await ado(`${ADO}/${p(project)}/_apis/wit/wiql?api-version=7.1`, { method: 'POST', body: JSON.stringify({ query: q }) });
    const ids = ((w.workItems ?? []) as Row[]).map((x) => x.id as number);
    const rows = (await batch(project, ids, FIELDS)).map((it) => {
      const f = it.fields as Row;
      return {
        id: it.id, plan_id: plan.id, ado_project: project,
        area_path: f['System.AreaPath'] ?? null, iteration_path: f['System.IterationPath'] ?? null,
        work_item_type: f['System.WorkItemType'] ?? null, title: f['System.Title'] ?? null, state: f['System.State'] ?? null,
        board_column: f['System.BoardColumn'] ?? null,
        assigned_to: (f['System.AssignedTo'] as Row | undefined)?.displayName ?? null,
        parent_id: f['System.Parent'] ?? null, tags: f['System.Tags'] ?? null,
        story_points: f['Microsoft.VSTS.Scheduling.StoryPoints'] ?? null, priority: f['Microsoft.VSTS.Common.Priority'] ?? null,
        created_at: f['System.CreatedDate'] ?? null, changed_at: f['System.ChangedDate'] ?? null, closed_at: f['Microsoft.VSTS.Common.ClosedDate'] ?? null,
        web_url: itemUrl(project, it.id), synced_at: now,
      };
    });
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await svc.from('ado_work_items').upsert(rows.slice(i, i + 500));
      if (error) throw new Error(error.message);
    }
    const keep = rows.map((r) => r.id);
    let del = svc.from('ado_work_items').delete().eq('plan_id', plan.id);
    if (keep.length) del = del.not('id', 'in', `(${keep.join(',')})`);
    await del;

    let sprint: Row | null = null;
    if (plan.ado_team) {
      try {
        const it = await ado(`${ADO}/${p(project)}/${p(plan.ado_team)}/_apis/work/teamsettings/iterations?$timeframe=current&api-version=7.1`);
        const c = (it.value ?? [])[0];
        if (c) sprint = { name: c.name, path: c.path, start: c.attributes?.startDate ?? null, end: c.attributes?.finishDate ?? null };
      } catch { /* team has no sprints configured */ }
    }
    await refreshStories(plan);
    await svc.from('delivery_projects').update({ ado_synced_at: now, ado_last_error: null, ado_sprint: sprint }).eq('id', plan.id);
    return { planId: plan.id, items: rows.length };
  } catch (e) {
    const msg = (e as Error).message;
    await svc.from('delivery_projects').update({ ado_last_error: msg.slice(0, 500) }).eq('id', plan.id);
    if (e instanceof UserError && (e.status === 412 || e.status === 401)) throw e;
    return { planId: plan.id, error: msg };
  }
}

/* ── User stories ─────────────────────────────────────────────────────── */

async function currentStories(planId: string): Promise<Row[]> {
  const { data: set, error } = await svc.from('delivery_story_sets').select('id').eq('project_id', planId).eq('state', 'current').maybeSingle();
  if (error) throw new Error(error.message);
  if (!set) return [];
  const { data, error: e2 } = await svc.from('delivery_user_stories').select('*').eq('set_id', set.id).order('order_index');
  if (e2) throw new Error(e2.message);
  return (data ?? []) as Row[];
}

const storyPatch = (f: Row, project: string) => ({
  ado_state: f['System.State'] ?? null, ado_sprint: sprintOf(f['System.IterationPath'], project),
  ado_assigned_to: (f['System.AssignedTo'] as Row | undefined)?.displayName ?? null, ado_checked_at: new Date().toISOString(),
});

/** Read back state, sprint and assignee for every pushed story in the current version. */
async function refreshStories(plan: Row): Promise<number> {
  const project = plan.ado_project || DEFAULT_PROJECT;
  const linked = (await currentStories(plan.id)).filter((s) => s.ado_id);
  if (!linked.length) return 0;
  const items = new Map((await batch(project, linked.map((s) => s.ado_id), ['System.Id', 'System.State', 'System.IterationPath', 'System.AssignedTo'])).map((i) => [i.id, i.fields as Row]));
  const res = await Promise.all(linked.map((s) => {
    const f = items.get(s.ado_id);
    // Not returned = deleted in ADO (or moved out of reach).
    const patch = f ? storyPatch(f, project) : { ado_state: 'Not found', ado_sprint: null, ado_assigned_to: null, ado_checked_at: new Date().toISOString() };
    return svc.from('delivery_user_stories').update(patch).eq('id', s.id);
  }));
  const bad = res.find((r: Row) => r.error);
  if (bad) throw new Error(bad.error.message);
  return linked.length;
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\n/g, '<br>');
const PRIORITY: Record<string, number> = { must: 1, should: 2, could: 3, wont: 4 };

function storyFields(s: Row, plan: Row): Row {
  const url = `${APP_URL}/project-plans/${plan.id}?tab=stories`;
  const block = (label: string, v: unknown) => (v ? `<p><b>${label}</b><br>${esc(v)}</p>` : '');
  const description = [
    `<p><b>As a</b> ${esc(s.role || 'user')}, <b>I want</b> ${esc(s.want)} <b>so that</b> ${esc(s.so_that)}.</p>`,
    s.description ? `<p>${esc(s.description)}</p>` : '',
    block('Salesforce notes', s.sf_notes), block('Dependencies', s.dependencies), block('SOW scope item', s.sow_ref),
    `<p><a href="${esc(url)}">${esc(s.story_key)} in Delivery Cockpit</a></p>`,
  ].join('');
  const ac = (Array.isArray(s.acceptance_criteria) ? s.acceptance_criteria : []) as unknown[];
  const out: Row = {
    'System.Title': `${s.story_key} ${s.title}`.slice(0, 255),
    'System.Description': description,
    'Microsoft.VSTS.Common.AcceptanceCriteria': ac.length ? `<ul>${ac.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : '',
  };
  if (s.story_points != null) out['Microsoft.VSTS.Scheduling.StoryPoints'] = s.story_points;
  if (s.priority && PRIORITY[s.priority]) out['Microsoft.VSTS.Common.Priority'] = PRIORITY[s.priority];
  return out;
}

/** ADO's "not allowed to create tags": the token's owner can edit work items but not add a new tag. */
const NO_NEW_TAGS = 'TF401289';
const isTagOp = (o: Row) => o.path === '/fields/System.Tags';

async function writeItem(url: string, method: string, ops: Row[]): Promise<Row> {
  try {
    return await ado(url, { method, body: JSON.stringify(ops), headers: { 'Content-Type': 'application/json-patch+json' } });
  } catch (e) {
    // A token without the write scope gets 401. A 403 is about the person or the item, so its own message stands.
    if (e instanceof UserError && e.status === 401) throw new UserError(NO_WRITE, 403);
    // Tags are only a label: file the item without them rather than not at all.
    if (e instanceof UserError && e.message.includes(NO_NEW_TAGS) && ops.some(isTagOp)) {
      console.warn('[ado-sync] pushed without tags:', e.message);
      return await writeItem(url, method, ops.filter((o) => !isTagOp(o)));
    }
    throw e;
  }
}

const epicKey = (name: unknown) => String(name ?? '').trim().toLowerCase();

/** Existing ADO epics under the plan's area, by lower-case title. */
async function epicIds(plan: Row, project: string): Promise<Map<string, number>> {
  const q = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${wiqlQuote(project)}' AND [System.WorkItemType] = 'Epic' AND [System.State] <> 'Removed' AND [System.AreaPath] UNDER '${wiqlQuote(plan.ado_area_path)}'`;
  const w = await ado(`${ADO}/${p(project)}/_apis/wit/wiql?api-version=7.1`, { method: 'POST', body: JSON.stringify({ query: q }) });
  const items = await batch(project, ((w.workItems ?? []) as Row[]).map((x) => x.id as number), ['System.Id', 'System.Title']);
  return new Map(items.map((i) => [epicKey(i.fields['System.Title']), i.id as number]));
}

/** Adds the named epics the board lacks to `epics`. Stops at the first failure, before any story is created. */
async function addEpics(plan: Row, project: string, names: string[], stories: Row[], epics: Map<string, number>): Promise<number> {
  const agreed = new Set(names.map(epicKey));
  // Only epics that a new story needs; an update never changes a story's parent.
  const missing = new Map<string, string>();
  for (const s of stories) { const k = epicKey(s.epic); if (k && !s.ado_id && agreed.has(k) && !epics.has(k)) missing.set(k, String(s.epic).trim()); }
  if (!missing.size) return 0;
  const { data: set } = await svc.from('delivery_story_sets').select('review').eq('id', stories[0].set_id).maybeSingle();
  const about = new Map(((set?.review?.epics ?? []) as Row[]).map((e) => [epicKey(e.name), String(e.description ?? '')]));
  for (const [k, name] of missing) {
    const link = `${APP_URL}/project-plans/${plan.id}?tab=stories`;
    const item = await writeItem(`${ADO}/${p(project)}/_apis/wit/workitems/$Epic?api-version=7.1`, 'POST', [
      { op: 'add', path: '/fields/System.Title', value: name.slice(0, 255) },
      { op: 'add', path: '/fields/System.Description', value: `${about.get(k) ? `<p>${esc(about.get(k))}</p>` : ''}<p><a href="${esc(link)}">User stories in Delivery Cockpit</a></p>` },
      { op: 'add', path: '/fields/System.AreaPath', value: plan.ado_area_path },
      { op: 'add', path: '/fields/System.Tags', value: 'Delivery Cockpit' },
    ]);
    epics.set(k, item.id as number);
  }
  return missing.size;
}

async function pushOne(s: Row, plan: Row, project: string, epics: Map<string, number>, actor: string | null, dryRun: boolean): Promise<Row> {
  const base = { storyId: s.id, key: s.story_key };
  if (!dryRun) {
    // Claim the story so a double click or a second tab cannot create it twice.
    const stale = new Date(Date.now() - 5 * 60_000).toISOString();
    const { data: claimed, error } = await svc.from('delivery_user_stories').update({ ado_push_started_at: new Date().toISOString(), ado_push_error: null })
      .eq('id', s.id).eq('status', 'ready').or(`ado_push_started_at.is.null,ado_push_started_at.lt.${stale}`).select('id');
    if (error) return { ...base, error: error.message };
    if (!claimed?.length) return { ...base, error: 'Already being pushed. Reload in a moment.' };
  }
  const q = `${dryRun ? 'validateOnly=true&' : ''}api-version=7.1`;
  let created: number | null = null;
  try {
    const ops: Row[] = Object.entries(storyFields(s, plan)).map(([k, value]) => ({ op: 'add', path: `/fields/${k}`, value }));
    let item: Row;
    if (s.ado_id) {
      // Content only. State, sprint, assignee, area and tags belong to the team in ADO.
      item = await writeItem(`${ADO}/${p(project)}/_apis/wit/workitems/${s.ado_id}?${q}`, 'PATCH', ops);
    } else {
      const tags = ['Delivery Cockpit', s.epic ? String(s.epic).replace(/[;,]/g, ' ').trim() : ''].filter(Boolean).join('; ');
      ops.push({ op: 'add', path: '/fields/System.AreaPath', value: plan.ado_area_path }, { op: 'add', path: '/fields/System.Tags', value: tags });
      const parent = epics.get(epicKey(s.epic));
      if (parent) ops.push({ op: 'add', path: '/relations/-', value: { rel: 'System.LinkTypes.Hierarchy-Reverse', url: `${ADO}/_apis/wit/workItems/${parent}` } });
      item = await writeItem(`${ADO}/${p(project)}/_apis/wit/workitems/$${p('User Story')}?${q}`, 'POST', ops);
      if (!dryRun) created = item.id as number;
    }
    if (dryRun) return { ...base, ok: true, mode: s.ado_id ? 'update' : 'create' };
    const id = (s.ado_id ?? item.id) as number;
    const { error } = await svc.from('delivery_user_stories').update({
      ado_id: id, ado_url: itemUrl(project, id), status: 'pushed', ado_pushed_at: new Date().toISOString(), ado_pushed_by: actor,
      ado_push_error: null, ado_push_started_at: null, ...storyPatch(item.fields ?? {}, project),
    }).eq('id', s.id);
    if (error) throw new Error(error.message);
    return { ...base, ok: true, id, mode: s.ado_id ? 'update' : 'create' };
  } catch (e) {
    let msg = (e as Error).message;
    if (dryRun) return { ...base, error: msg };
    const patch: Row = { ado_push_started_at: null };
    if (created) {
      // The item exists in ADO; keep the link whatever failed afterwards.
      patch.ado_id = created; patch.ado_url = itemUrl(project, created);
    } else if (s.ado_id && e instanceof UserError && e.status === 404) {
      msg = `ADO item ${s.ado_id} was deleted. Push again to create a new one.`;
      patch.ado_id = null; patch.ado_url = null; patch.ado_state = null; patch.ado_sprint = null; patch.ado_assigned_to = null;
    }
    patch.ado_push_error = msg.slice(0, 500);
    await svc.from('delivery_user_stories').update(patch).eq('id', s.id);
    return { ...base, error: msg };
  }
}

/** The Ready stories a push covers. `drafts` also takes the named Draft ones, for the check before they are marked Ready. */
async function readyStories(plan: Row, storyIds: string[] | null, drafts = false): Promise<{ stories: Row[]; ready: Row[] }> {
  if (!plan.ado_area_path) throw new UserError('This project isn’t mapped to Azure DevOps yet. Pick its team and area path on the Azure DevOps tab first.');
  const stories = await currentStories(plan.id);
  const ready = stories.filter((s) => (storyIds ? storyIds.includes(s.id) : true) && (s.status === 'ready' || (drafts && !!storyIds && s.status === 'draft')));
  if (!ready.length) throw new UserError('No stories are marked Ready.');
  return { stories, ready };
}

/** Read only: what a push would do, for the person to check first. */
async function pushPreview(plan: Row, storyIds: string[] | null) {
  const { stories, ready } = await readyStories(plan, storyIds, true);
  const project = plan.ado_project || DEFAULT_PROJECT;
  const q = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${wiqlQuote(project)}' AND [System.WorkItemType] = 'User Story' AND [System.State] <> 'Removed' AND [System.AreaPath] UNDER '${wiqlQuote(plan.ado_area_path)}' ORDER BY [System.Id]`;
  const [epics, w] = await Promise.all([
    epicIds(plan, project),
    ado(`${ADO}/${p(project)}/_apis/wit/wiql?api-version=7.1`, { method: 'POST', body: JSON.stringify({ query: q }) }),
  ]);
  // Items already linked to a story in this version are that story, not a duplicate of another.
  const linked = new Set(stories.map((s) => s.ado_id).filter(Boolean));
  const ids = ((w.workItems ?? []) as Row[]).map((x) => x.id as number).filter((id) => !linked.has(id));
  const items = await batch(project, ids, ['System.Id', 'System.Title', 'System.Description', 'System.State']);
  const board = indexBoard(items.map((i) => ({ id: i.id, title: i.fields['System.Title'] ?? '', description: i.fields['System.Description'], state: i.fields['System.State'] ?? '' })));
  return {
    canCreateEpics: true, boardStories: items.length, unreadable: board.unreadable,
    stories: ready.map((s) => ({
      id: s.id, key: s.story_key, title: s.title, epic: s.epic ?? null, adoId: s.ado_id ?? null,
      epicFound: epics.has(epicKey(s.epic)),
      matches: s.ado_id ? [] : findMatches({ title: s.title, want: s.want }, board).map((m) => ({ id: m.id, title: m.title, state: m.state, url: itemUrl(project, m.id) })),
    })),
  };
}

async function push(plan: Row, storyIds: string[] | null, actor: string | null, dryRun: boolean, createEpics: string[]) {
  const { ready: all } = await readyStories(plan, storyIds);
  const project = plan.ado_project || DEFAULT_PROJECT;
  const todo = all.slice(0, MAX_PUSH);
  const epics = await epicIds(plan, project);
  const epicsCreated = dryRun ? 0 : await addEpics(plan, project, createEpics, todo, epics);
  const results: Row[] = new Array(todo.length);
  let next = 0;
  const worker = async () => { while (next < todo.length) { const k = next++; results[k] = await pushOne(todo[k], plan, project, epics, actor, dryRun); } };
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, worker));
  if (!dryRun && results.some((r) => r.ok)) { try { await syncPlan(plan); } catch { /* the hourly run catches up */ } }
  return {
    dryRun, epicsCreated, pushed: results.filter((r) => r.ok).length, created: results.filter((r) => r.ok && r.mode === 'create').length,
    updated: results.filter((r) => r.ok && r.mode === 'update').length, failed: results.filter((r) => r.error).length, left: all.length - todo.length, results,
  };
}

/* ── One work item, live ──────────────────────────────────────────────── */

async function readItem(plan: Row, b: Row) {
  const project = plan.ado_project || DEFAULT_PROJECT;
  if (!plan.ado_area_path) throw new UserError('This project isn’t mapped to Azure DevOps.');
  let id = Number(b.id);
  let story: Row | null = null;
  if (b.storyId) {
    const { data } = await svc.from('delivery_user_stories').select('id, ado_id').eq('id', b.storyId).eq('project_id', plan.id).maybeSingle();
    if (!data?.ado_id) throw new UserError('This story hasn’t been pushed to ADO.', 404);
    story = data as Row; id = data.ado_id;
  }
  if (!Number.isInteger(id) || id <= 0) throw new UserError('Work item id required');
  let it: Row;
  try { it = await ado(`${ADO}/${p(project)}/_apis/wit/workitems/${id}?$expand=all&api-version=7.1`); } catch (e) {
    if (e instanceof UserError && e.status === 404) throw new UserError(`ADO item ${id} no longer exists.`, 404);
    throw e;
  }
  const f = it.fields as Row;
  if (!underArea(f['System.AreaPath'], plan.ado_area_path)) throw new UserError(`ADO item ${id} is not under this project’s area path (it may have been moved).`, 403);
  if (story) await svc.from('delivery_user_stories').update(storyPatch(f, project)).eq('id', story.id);

  const relIds = (rel: string) => ((it.relations ?? []) as Row[]).filter((r) => r.rel === rel).map((r) => Number(String(r.url).split('/').pop())).filter(Boolean);
  const parentId = relIds('System.LinkTypes.Hierarchy-Reverse')[0] ?? null;
  const childIds = relIds('System.LinkTypes.Hierarchy-Forward').slice(0, 100);
  // Bugs are sometimes linked as Related rather than filed under the story.
  const relatedIds = relIds('System.LinkTypes.Related').slice(0, 100);
  const familyIds = [...new Set([...(parentId ? [parentId] : []), ...childIds, ...relatedIds])];
  const [family, comments] = await Promise.all([
    familyIds.length ? batch(project, familyIds, ['System.Id', 'System.Title', 'System.State', 'System.WorkItemType', 'System.AssignedTo', 'System.AreaPath']).catch(() => [] as Row[]) : Promise.resolve([] as Row[]),
    ado(`${ADO}/${p(project)}/_apis/wit/workItems/${id}/comments?$top=10&order=desc&api-version=7.1-preview.4`).catch(() => ({ comments: [] }) as Row),
  ]);
  const brief = (x: Row) => ({ id: x.id, title: x.fields['System.Title'], state: x.fields['System.State'], type: x.fields['System.WorkItemType'], assignedTo: x.fields['System.AssignedTo']?.displayName ?? null, url: itemUrl(project, x.id) });
  const near = family.filter((x) => underArea(x.fields['System.AreaPath'], plan.ado_area_path));
  const parent = near.find((x) => x.id === parentId);
  const isBug = (x: Row) => x.fields['System.WorkItemType'] === 'Bug';
  const isDone = (x: Row) => ['closed', 'done', 'completed', 'resolved'].includes(String(x.fields['System.State']).toLowerCase());
  const live = near.filter((x) => x.id !== parentId && String(x.fields['System.State']).toLowerCase() !== 'removed');
  const tasks = live.filter((x) => childIds.includes(x.id) && !isBug(x));
  const bugs = live.filter(isBug);
  return {
    item: {
      id, url: itemUrl(project, id), type: f['System.WorkItemType'], title: f['System.Title'], state: f['System.State'], reason: f['System.Reason'] ?? null,
      boardColumn: f['System.BoardColumn'] ?? null, sprint: sprintOf(f['System.IterationPath'], project), areaPath: f['System.AreaPath'],
      assignedTo: f['System.AssignedTo']?.displayName ?? null, storyPoints: f['Microsoft.VSTS.Scheduling.StoryPoints'] ?? null, priority: f['Microsoft.VSTS.Common.Priority'] ?? null,
      tags: String(f['System.Tags'] ?? '').split(';').map((t) => t.trim()).filter(Boolean),
      description: f['System.Description'] ?? f['Microsoft.VSTS.TCM.ReproSteps'] ?? '', acceptanceCriteria: f['Microsoft.VSTS.Common.AcceptanceCriteria'] ?? '',
      createdAt: f['System.CreatedDate'] ?? null, changedAt: f['System.ChangedDate'] ?? null, changedBy: f['System.ChangedBy']?.displayName ?? null,
      parent: parent ? brief(parent) : null, tasks: tasks.map(brief), tasksDone: tasks.filter(isDone).length, bugs: bugs.map(brief), bugsOpen: bugs.filter((x) => !isDone(x)).length,
      comments: ((comments.comments ?? []) as Row[]).map((c) => ({ id: c.id, text: c.text ?? '', by: c.createdBy?.displayName ?? null, at: c.createdDate ?? null })),
    },
  };
}

/* ── Wiki and backlink ────────────────────────────────────────────────── */

async function loadPlan(planId: string): Promise<Row> {
  const { data, error } = await svc.from('delivery_projects').select('id, name, ado_project, ado_team, ado_area_path').eq('id', planId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new UserError('Plan not found', 404);
  return data as Row;
}

async function wiki(plan: Row, path?: string) {
  const project = plan.ado_project || DEFAULT_PROJECT;
  const w = await ado(`${ADO}/${p(project)}/_apis/wiki/wikis?api-version=7.1`);
  const wikis = (w.value ?? []) as Row[];
  if (!wikis.length) return { wikis: [], pages: [], page: null };
  const wk = wikis[0];
  if (path) {
    const pg = await ado(`${ADO}/${p(project)}/_apis/wiki/wikis/${p(wk.id)}/pages?path=${p(path)}&includeContent=true&api-version=7.1`);
    return { wikis: wikis.map((x) => x.name), page: { path: pg.path, content: pg.content ?? '', url: pg.remoteUrl ?? null } };
  }
  const tree = await ado(`${ADO}/${p(project)}/_apis/wiki/wikis/${p(wk.id)}/pages?path=/&recursionLevel=full&api-version=7.1`);
  const pages: { path: string; url: string | null }[] = [];
  const walk = (n: Row) => { if (n.path && n.path !== '/') pages.push({ path: n.path, url: n.remoteUrl ?? null }); for (const c of (n.subPages ?? []) as Row[]) walk(c); };
  walk(tree);
  return { wikis: wikis.map((x) => x.name), wikiUrl: wk.remoteUrl ?? null, pages, page: null };
}

async function backlink(plan: Row) {
  if (!plan.ado_team) throw new UserError('Link an ADO team first.');
  const project = plan.ado_project || DEFAULT_PROJECT;
  const url = `${ADO}/_apis/projects/${p(project)}/teams/${p(plan.ado_team)}?api-version=7.1`;
  const t = await ado(url);
  const link = `${BACKLINK_PREFIX} ${APP_URL}/project-plans/${plan.id}`;
  const kept = String(t.description ?? '').split('\n').filter((l) => !l.trim().startsWith(BACKLINK_PREFIX)).join('\n').trim();
  const description = kept ? `${kept}\n${link}` : link;
  await ado(url, { method: 'PATCH', body: JSON.stringify({ description }) });
  await svc.from('delivery_projects').update({ ado_backlink_at: new Date().toISOString() }).eq('id', plan.id);
  return { team: plan.ado_team, description };
}

// @ts-expect-error Deno runtime
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);
  try {
    const b = (await req.json().catch(() => ({}))) as Row;
    const secret = req.headers.get('x-cron-secret');
    let cron = false;
    let canEdit = false;
    let partner = false;
    let email: string | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let user: any = null;
    if (secret) {
      const { data } = await svc.rpc('delivery_cron_secret_ok', { p_secret: secret });
      if (data !== true) return reply({ error: 'Bad cron secret' }, 401);
      cron = true; canEdit = true;
    } else {
      const auth = req.headers.get('Authorization');
      if (!auth) return reply({ error: 'Sign in required' }, 401);
      user = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
      const [{ data: u }, { data: canView }, { data: edit }, { data: isPartner }] = await Promise.all([
        user.auth.getUser(),
        user.rpc('has_tab', { p_tab_key: 'project-plans', p_verb: 'view' }),
        user.rpc('has_tab', { p_tab_key: 'project-plans', p_verb: 'edit' }),
        user.rpc('is_partner'),
      ]);
      if (!u?.user) return reply({ error: 'Sign in required' }, 401);
      if (canView !== true) return reply({ error: 'You need access to Project Plans for this.' }, 403);
      canEdit = edit === true;
      partner = isPartner !== false;
      email = u.user.email ?? null;
    }
    /** The plan, only if this person can see it (row-level security decides). */
    const planFor = async (): Promise<Row> => {
      if (!b.planId) throw new UserError('planId required');
      if (user) {
        const { data } = await user.from('delivery_projects').select('id').eq('id', b.planId).maybeSingle();
        if (!data) throw new UserError('Plan not found', 404);
      }
      return loadPlan(b.planId);
    };
    const needEdit = () => { if (!canEdit) throw new UserError('You need edit access to Project Plans for this.', 403); };

    switch (b.action) {
      case 'probe': {
        if (!env('ADO_PAT')) return reply({ ok: false, connected: false, help: NO_PAT });
        const teams = await listTeams(DEFAULT_PROJECT);
        return reply({ ok: true, connected: true, org: ORG, teams: teams.length });
      }
      case 'options': {
        if (partner) throw new UserError('Not available for partner accounts.', 403);
        const project = (b.project as string) || DEFAULT_PROJECT;
        const [teams, areas] = await Promise.all([listTeams(project), listAreas(project)]);
        return reply({ ok: true, project, teams: teams.map((t) => t.name), areas });
      }
      case 'sync': {
        const r: Row = await syncPlan(await planFor());
        if (r.error) throw new UserError(r.error, 502);
        return reply({ ok: true, plans: 1, items: r.items ?? 0, results: [r] });
      }
      case 'cron': {
        if (!cron) throw new UserError('Not allowed', 403);
        const { data, error } = await svc.from('delivery_projects').select('id, name, ado_project, ado_team, ado_area_path').not('ado_team', 'is', null);
        if (error) throw new Error(error.message);
        const results: Row[] = [];
        for (const plan of (data ?? []) as Row[]) results.push(await syncPlan(plan));
        return reply({ ok: true, plans: results.length, items: results.reduce((s, r) => s + (r.items ?? 0), 0), results });
      }
      case 'push': {
        needEdit();
        const plan = await planFor();
        const ids = Array.isArray(b.storyIds) ? b.storyIds.map(String) : null;
        return reply({ ok: true, ...(await push(plan, ids, email, b.dryRun === true, Array.isArray(b.createEpics) ? b.createEpics.map(String) : [])) });
      }
      case 'push-preview': {
        needEdit();
        const ids = Array.isArray(b.storyIds) ? b.storyIds.map(String) : null;
        return reply({ ok: true, ...(await pushPreview(await planFor(), ids)) });
      }
      case 'story-status': {
        const plan = await planFor();
        return reply({ ok: true, stories: await refreshStories(plan) });
      }
      case 'item':
        return reply({ ok: true, ...(await readItem(await planFor(), b)) });
      case 'wiki':
        return reply({ ok: true, ...(await wiki(await planFor(), b.path || undefined)) });
      case 'backlink':
        needEdit();
        return reply({ ok: true, ...(await backlink(await planFor())) });
      default:
        throw new UserError(`Unknown action "${b.action}".`);
    }
  } catch (e) {
    const status = e instanceof UserError ? e.status : 500;
    const msg = (e as Error).message || String(e);
    console.error('[ado-sync]', msg);
    return reply({ error: msg }, status);
  }
});
