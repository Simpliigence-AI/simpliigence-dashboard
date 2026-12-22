/**
 * Supabase Edge Function: delivery-ai
 *
 * The AI helpers Governance had, for Project Plans. One function, several
 * actions. Runs as the caller: reads and writes go through a Supabase client
 * that carries the caller's JWT, so RLS on the 'project-plans' tab applies.
 *
 * Actions (body.action):
 *   sow-parse      { projectId, documentId }  → scope, plan and heatmap proposal from a SOW (preview only)
 *   heatmap        { projectId }              → feature list from the scope (preview only)
 *   draft-cr       { requestId }              → change-request title, description, impact
 *   decline-reply  { requestId }              → email to the client explaining it's out of scope
 *   checkin-draft  { projectId }              → this week's check-in text from the last 7 days
 *   summary        { projectId }              → health (green/amber/red) + exec summary, saved on the project
 *   generate-doc   { projectId, kind, instructions?, sourceIds? } → user stories / test cases /
 *                                                process flows / status report as Markdown, saved to
 *                                                Documents; reads the project's documents (all, or sourceIds)
 *   job-start      { job, ...args }            → runs a long AI step in the background (delivery_ai_jobs row,
 *                                                polled by the browser). Jobs: stories-review (document review),
 *                                                stories-outline (epics + story titles), stories-write (full
 *                                                detail for up to 6 titles), story-design.
 *   stories-save   { projectId, context?, refine?, review, epics, sources, stories } → new version saved,
 *                                                previous one archived (User Stories tab)
 *   story-design   { storyId, notes? }        → solution design for one story, saved on the story
 *   stories-export { setId }                  → the story set as a Markdown User Stories document
 *
 * Required secret: ANTHROPIC_API_KEY
 */

// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference lib="deno.ns" />

// @ts-expect-error Deno runtime
const env = (name: string) => Deno.env.get(name);

// @ts-expect-error esm.sh
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const ANTHROPIC_API_KEY = env('ANTHROPIC_API_KEY');
const SUPABASE_URL = env('SUPABASE_URL')!;
const SUPABASE_ANON_KEY = env('SUPABASE_ANON_KEY')!;
const MODEL = 'claude-sonnet-4-6';
const BUCKET = 'delivery-documents';
const MAX_DOC_BYTES = 20 * 1024 * 1024;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Content-Type': 'application/json',
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });
class UserError extends Error { constructor(m: string, public status = 400) { super(m); } }

const HOUSE = `You work for Simpliigence, a Salesforce and AI consulting firm that runs fixed-scope client implementations (Sales Cloud, Service Cloud, CPQ, Experience Cloud, integrations, data migration, AI agents). Write in plain, direct business English. No filler, no hype, no emojis.`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter((s) => s.trim()) : []);
const bullets = (xs: string[], max = 200) => (xs.length ? xs.slice(0, max).map((x, i) => `${i + 1}. ${x}`).join('\n') : '(none)');
const today = () => new Date().toISOString().slice(0, 10);

async function claude(opts: {
  system: string; content: unknown[]; maxTokens?: number;
  tool?: { name: string; description: string; input_schema: unknown };
}): Promise<{ text: string; input: Row | null }> {
  if (!ANTHROPIC_API_KEY) throw new UserError('ANTHROPIC_API_KEY secret is not set on this Supabase project', 500);
  const body: Row = {
    model: MODEL,
    max_tokens: opts.maxTokens ?? 2048,
    system: [{ type: 'text', text: `${HOUSE}\n\n${opts.system}`, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: opts.content }],
  };
  if (opts.tool) { body.tools = [opts.tool]; body.tool_choice = { type: 'tool', name: opts.tool.name }; }
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new UserError(`Claude API failed: ${(await r.text()).slice(0, 300)}`, 502);
  const j = (await r.json()) as { content?: Array<{ type: string; text?: string; input?: Row }> };
  const text = (j.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').trim();
  const input = (j.content ?? []).find((b) => b.type === 'tool_use')?.input ?? null;
  return { text, input };
}

/** Everything about a project an AI prompt might need, as one text block. */
async function projectContext(db: Db, projectId: string, opts: { audit?: boolean } = {}): Promise<{ project: Row; text: string }> {
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const [p, t, f, i, q, c, a] = await Promise.all([
    db.from('delivery_projects').select('*').eq('id', projectId).maybeSingle(),
    db.from('delivery_tasks').select('name, phase, start_date, end_date, percent, status, assignee').eq('project_id', projectId).order('sort_order'),
    db.from('delivery_features').select('name, description, completion_state, demo_state').eq('project_id', projectId).order('order_index'),
    db.from('delivery_issues').select('description, owner, due_date, criticality, state').eq('project_id', projectId),
    db.from('delivery_requests').select('text, verdict, state, impact_hours, received_at').eq('project_id', projectId).order('received_at', { ascending: false }).limit(30),
    db.from('delivery_change_requests').select('title, state, impact_days, impact_hours, created_at').eq('project_id', projectId),
    opts.audit
      ? db.from('delivery_audit').select('at, actor, action, payload').eq('project_id', projectId).gte('at', since).order('at').limit(300)
      : Promise.resolve({ data: [] }),
  ]);
  if (p.error || !p.data) throw new UserError('Project not found or no access', 404);
  const prj = p.data as Row;
  const late = (x: Row) => x.status !== 'done' && (x.percent ?? 0) < 100 && x.end_date && x.end_date < today();
  const tasks = (t.data ?? []) as Row[];
  const lines = [
    `Project: ${prj.name}${prj.client ? ` — client ${prj.client}` : ''}. Status ${prj.status}. Start ${prj.start_date ?? '?'}, end ${prj.current_end ?? prj.planned_end ?? '?'}${prj.planned_end && prj.current_end && prj.planned_end !== prj.current_end ? ` (baseline ${prj.planned_end})` : ''}. Today ${today()}.`,
    `Team: PM ${prj.pm ?? '—'}, delivery lead ${prj.delivery_lead ?? '—'}, architect ${prj.architect ?? '—'}, client sponsor ${prj.sponsor ?? '—'}.`,
    '',
    `In scope:\n${bullets(list(prj.frozen_requirements))}`,
    `Excluded:\n${bullets(list(prj.frozen_exclusions))}`,
    '',
    `Plan (${tasks.length} tasks; ${tasks.filter((x) => x.status === 'done' || (x.percent ?? 0) >= 100).length} done; ${tasks.filter(late).length} late):`,
    ...tasks.slice(0, 150).map((x) => `- [${x.phase ?? 'Unphased'}] ${x.name}: ${x.start_date ?? '?'} → ${x.end_date ?? '?'}, ${x.percent ?? 0}%${late(x) ? ' LATE' : ''}${x.assignee ? `, ${x.assignee}` : ''}`),
    '',
    `Features (heatmap):`,
    ...((f.data ?? []) as Row[]).map((x) => `- ${x.name}: ${x.completion_state}, ${x.demo_state}`),
    '',
    `Open issues:`,
    ...((i.data ?? []) as Row[]).filter((x) => x.state === 'open').map((x) => `- [${x.criticality}] ${x.description}${x.owner ? ` (owner ${x.owner})` : ''}${x.due_date ? `, due ${x.due_date}` : ''}`),
    '',
    `Client requests (latest first):`,
    ...((q.data ?? []) as Row[]).map((x) => `- ${String(x.received_at).slice(0, 10)} [${x.verdict ?? 'unchecked'} / ${x.state}] ${String(x.text).slice(0, 200)}`),
    '',
    `Change requests:`,
    ...((c.data ?? []) as Row[]).map((x) => `- ${x.title}: ${x.state}${x.impact_days ? `, +${x.impact_days} days` : ''}${x.impact_hours ? `, ${x.impact_hours} hrs` : ''}`),
  ];
  if (opts.audit) {
    lines.push('', 'Changes in the last 7 days (audit log):',
      ...((a.data ?? []) as Row[]).map((x) => `- ${String(x.at).slice(0, 16)} ${x.actor}: ${x.action} ${x.payload?.label ?? ''}${x.payload?.fields ? ` (${x.payload.fields.join(', ')})` : ''}`));
  }
  return { project: prj, text: lines.join('\n') };
}

async function docBlock(db: Db, doc: Row): Promise<unknown> {
  const name = String(doc.name).toLowerCase();
  // Word, PowerPoint, SharePoint files: use the text pulled out by delivery-sharepoint (migration 037).
  if (!doc.storage_path || !/\.(pdf|md|txt|csv)$/.test(name)) {
    const { data: t } = await db.from('delivery_document_text').select('body').eq('document_id', doc.id).maybeSingle();
    if (t?.body) return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: t.body }, title: doc.name };
    if (doc.text_status === 'pending' || doc.text_status === 'reading') throw new UserError(`${doc.name} is still being read. Try again in a minute.`);
  }
  if (!doc.storage_path) throw new UserError(`${doc.name} has no readable text${doc.text_error ? ` (${doc.text_error})` : ''}.`);
  const { data, error } = await db.storage.from(BUCKET).download(doc.storage_path);
  if (error || !data) throw new UserError(`Could not read ${doc.name}: ${error?.message ?? 'no data'}`);
  if (data.size > MAX_DOC_BYTES) throw new UserError(`${doc.name} is too large to read (over 20 MB).`);
  if (name.endsWith('.pdf')) {
    return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: toBase64(await data.arrayBuffer()) }, title: doc.name };
  }
  if (/\.(md|txt|csv)$/.test(name)) {
    return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: await data.text() }, title: doc.name };
  }
  throw new UserError(`${doc.name} has no readable text${doc.text_error ? ` (${doc.text_error})` : ''}. Upload it as a PDF or Word file.`);
}

// ── Actions ─────────────────────────────────────────────────────────────

async function sowParse(db: Db, b: Row) {
  const { data: doc } = await db.from('delivery_documents').select('*').eq('id', b.documentId).maybeSingle();
  if (!doc || doc.project_id !== b.projectId) throw new UserError('Document not found on this project.', 404);
  const block = await docBlock(db, doc);
  const { input } = await claude({
    maxTokens: 8000,
    system: `Read the attached Statement of Work and extract what a delivery team needs to run the project.
- requirements: every deliverable or capability that is in scope, one per item, specific enough to judge a client request against ("Up to 50 custom reports covering pipeline, forecast and revenue", not "Reporting"). Keep the SOW's numbers and limits.
- exclusions: everything explicitly out of scope, deferred, or the client's responsibility.
- phases: the delivery plan as ordered phases, each with tasks. start_week is weeks from project start (0 = first week); duration_weeks at least 1. If the SOW gives a timeline, follow it; otherwise propose a realistic Salesforce delivery plan (discovery, design, build sprints, testing/UAT, training, go-live, hypercare) sized to the scope.
- features: 8–25 client-visible features or modules for a build/demo heatmap.
- milestones: named dates or weeks the SOW commits to (go-live, UAT start), if any.
Call record_sow once.`,
    content: [block, { type: 'text', text: 'Extract the scope, plan and features from this SOW.' }],
    tool: {
      name: 'record_sow',
      description: 'Record what the SOW contains.',
      input_schema: {
        type: 'object',
        properties: {
          requirements: { type: 'array', items: { type: 'string' } },
          exclusions: { type: 'array', items: { type: 'string' } },
          phases: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                tasks: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { name: { type: 'string' }, start_week: { type: 'integer', minimum: 0 }, duration_weeks: { type: 'integer', minimum: 1 } },
                    required: ['name', 'start_week', 'duration_weeks'],
                  },
                },
              },
              required: ['name', 'tasks'],
            },
          },
          features: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' } }, required: ['name'] } },
          milestones: { type: 'array', items: { type: 'string' } },
          total_weeks: { type: 'integer' },
        },
        required: ['requirements', 'exclusions', 'phases', 'features'],
      },
    },
  });
  if (!input) throw new UserError('Claude did not return a result. Try again.', 502);
  return { proposal: input, document: doc.name };
}

async function heatmap(db: Db, b: Row) {
  const { text } = await projectContext(db, b.projectId);
  const { input } = await claude({
    maxTokens: 3000,
    system: 'From the project scope and plan, list 8–25 client-visible features or modules for a build/demo heatmap. Group related requirements; skip project-management items (status reports, steering meetings). Call record_features once.',
    content: [{ type: 'text', text }],
    tool: {
      name: 'record_features', description: 'Record heatmap features.',
      input_schema: { type: 'object', properties: { features: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' } }, required: ['name'] } } }, required: ['features'] },
    },
  });
  return { features: input?.features ?? [] };
}

async function loadRequest(db: Db, id: string): Promise<Row> {
  const { data } = await db.from('delivery_requests').select('*').eq('id', id).maybeSingle();
  if (!data) throw new UserError('Request not found or no access', 404);
  return data;
}

async function draftCr(db: Db, b: Row) {
  const r = await loadRequest(db, b.requestId);
  const { text } = await projectContext(db, r.project_id);
  const { input } = await claude({
    maxTokens: 2000,
    system: `Draft a change request for the client request below. It goes to the client sponsor for approval, so write it for them.
- title: short, specific (max 80 chars).
- description: what will be delivered, assumptions, what is not included, and dependencies. 4–10 short lines, plain text with "- " bullets allowed.
- impact_hours: build + test effort. impact_days: calendar delay to the plan.
- milestone_shift: one sentence on what moves (e.g. "Go-live moves from 14 Nov to 28 Nov").
Use the scope review below if present. Call record_cr once.`,
    content: [{ type: 'text', text: `${text}\n\n---\nClient request${r.requester ? ` from ${r.requester}` : ''} (${String(r.received_at).slice(0, 10)}):\n${r.text}\n\nScope review: ${r.verdict ?? 'not checked'}. ${r.matched ?? ''} ${r.detail ?? ''}\nEarlier estimate: ${r.impact_hours ?? '?'} hrs, +${r.impact_days ?? '?'} days.` }],
    tool: {
      name: 'record_cr', description: 'Record the change request draft.',
      input_schema: {
        type: 'object',
        properties: { title: { type: 'string' }, description: { type: 'string' }, impact_hours: { type: 'integer', minimum: 0 }, impact_days: { type: 'integer', minimum: 0 }, milestone_shift: { type: 'string' } },
        required: ['title', 'description', 'impact_hours', 'impact_days', 'milestone_shift'],
      },
    },
  });
  if (!input) throw new UserError('Claude did not return a draft. Try again.', 502);
  return { draft: input };
}

async function declineReply(db: Db, b: Row) {
  const r = await loadRequest(db, b.requestId);
  const { text } = await projectContext(db, r.project_id);
  const { input } = await claude({
    maxTokens: 1500,
    system: `Write a short email from the Simpliigence project manager to the client replying to the request below. Be warm and firm: acknowledge the ask, say plainly that it sits outside the signed scope (cite the scope item or exclusion), and offer the route forward — a change request with an estimate, or parking it for a later phase. If the verdict is "amber", ask the specific clarifying questions instead of declining. Address the requester by first name if known. No sign-off or signature (Outlook adds it). 90–160 words. Call record_email once.`,
    content: [{ type: 'text', text: `${text}\n\n---\nClient request${r.requester ? ` from ${r.requester}` : ''}:\n${r.text}\n\nScope review: ${r.verdict ?? 'not checked'}. Matched: ${r.matched ?? '—'}. ${r.detail ?? ''}\nEstimate: ${r.impact_hours ?? '?'} hrs, +${r.impact_days ?? '?'} days.` }],
    tool: {
      name: 'record_email', description: 'Record the email.',
      input_schema: { type: 'object', properties: { subject: { type: 'string' }, body: { type: 'string' } }, required: ['subject', 'body'] },
    },
  });
  if (!input) throw new UserError('Claude did not return a draft. Try again.', 502);
  return { email: input };
}

async function checkinDraft(db: Db, b: Row) {
  const { text } = await projectContext(db, b.projectId, { audit: true });
  const { input } = await claude({
    maxTokens: 2000,
    system: `Draft this week's status check-in for the PM to review. Use only facts in the context — plan progress, tasks completed or moved, heatmap changes, issues, client requests and change requests, and the last 7 days of the audit log. Each field is 2–6 short "- " bullet lines; write "- Nothing this week" if there is genuinely nothing. Fields: activities_build (configuration/development), activities_testing (QA/UAT), activities_demos (demos and client sessions), activities_pm (governance, risks, decisions, CRs), upcoming_focus (next week). Call record_checkin once.`,
    content: [{ type: 'text', text }],
    tool: {
      name: 'record_checkin', description: 'Record the check-in draft.',
      input_schema: {
        type: 'object',
        properties: { activities_build: { type: 'string' }, activities_testing: { type: 'string' }, activities_demos: { type: 'string' }, activities_pm: { type: 'string' }, upcoming_focus: { type: 'string' } },
        required: ['activities_build', 'activities_testing', 'activities_demos', 'activities_pm', 'upcoming_focus'],
      },
    },
  });
  if (!input) throw new UserError('Claude did not return a draft. Try again.', 502);
  return { draft: input };
}

async function summary(db: Db, b: Row) {
  const { text } = await projectContext(db, b.projectId, { audit: true });
  const { input } = await claude({
    maxTokens: 1500,
    system: `Write an executive summary of this project for the Simpliigence leadership team.
- health: green (on track), amber (at risk — slipping, open high issues or unresolved scope), red (off track — late milestones, critical issues, or disputed scope).
- summary: 4–7 short Markdown lines: where it stands, what moved this week, top risks with owners, scope/CR position with hours, and the one decision needed (if any). Be specific; use dates and numbers.
Call record_summary once.`,
    content: [{ type: 'text', text }],
    tool: {
      name: 'record_summary', description: 'Record the summary.',
      input_schema: { type: 'object', properties: { health: { type: 'string', enum: ['green', 'amber', 'red'] }, summary: { type: 'string' } }, required: ['health', 'summary'] },
    },
  });
  if (!input) throw new UserError('Claude did not return a summary. Try again.', 502);
  const { data, error } = await db.from('delivery_projects')
    .update({ summary: input.summary, health: input.health, summary_at: new Date().toISOString() })
    .eq('id', b.projectId).select().single();
  if (error || !data) throw new UserError('Could not save the summary — you may only have view access.', 403);
  return { project: data };
}

/**
 * The project's own documents as prompt text: SOW, requirements, meeting
 * transcripts, designs — uploads and SharePoint files alike (text pulled out
 * by delivery-sharepoint). `ids` limits it to the PM's picks. The character
 * budget is shared fairly: short documents go in whole, long ones are cut.
 */
const SOURCE_BUDGET = 250_000;
const TYPE_RANK: Record<string, number> = { SOW: 0, Requirements: 1, Meeting: 2, Design: 3, 'Process Flows': 4, 'User Stories': 5, 'Test Cases': 6, Status: 7 };
async function sourceDocs(db: Db, projectId: string, opts: { ids?: string[] | null; excludeGenerator?: string }) {
  const [{ data: docs }, { data: texts }] = await Promise.all([
    db.from('delivery_documents').select('id, name, doc_type, state, sp_path, modified_at, created_at, generator, supersedes_id').eq('project_id', projectId),
    db.from('delivery_document_text').select('document_id, body').eq('project_id', projectId),
  ]);
  const body = new Map(((texts ?? []) as Row[]).map((t) => [t.document_id, String(t.body)]));
  const all = (docs ?? []) as Row[];
  const superseded = new Set(all.map((d) => d.supersedes_id).filter(Boolean));
  let pick = all.filter((d) => body.has(d.id));
  if (opts.ids) { const want = new Set(opts.ids); pick = pick.filter((d) => want.has(d.id)); }
  else pick = pick.filter((d) => !superseded.has(d.id) && (!opts.excludeGenerator || d.generator !== opts.excludeGenerator));
  pick.sort((a, b) => (a.state === 'frozen' ? -1 : 0) - (b.state === 'frozen' ? -1 : 0)
    || (TYPE_RANK[a.doc_type] ?? 9) - (TYPE_RANK[b.doc_type] ?? 9)
    || String(b.modified_at ?? b.created_at).localeCompare(String(a.modified_at ?? a.created_at)));
  // Fair share: smallest first, each gets what it needs up to an even split of what's left.
  const sizes = pick.map((d) => body.get(d.id)!.length);
  const order = pick.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  const allow = new Array(pick.length).fill(0);
  let left = SOURCE_BUDGET;
  order.forEach((i, k) => { const share = Math.floor(left / (order.length - k)); allow[i] = Math.min(sizes[i], share); left -= allow[i]; });
  const used: Row[] = [];
  const blocks = pick.map((d, i) => {
    if (allow[i] < 200) return '';
    const t = body.get(d.id)!;
    const cut = allow[i] < t.length;
    used.push({ id: d.id, name: d.name, chars: allow[i], truncated: cut });
    const attrs = [`name="${d.name}"`, `type="${d.doc_type ?? 'Other'}"`, d.state === 'frozen' ? 'frozen="yes"' : '', d.sp_path ? `folder="${d.sp_path}"` : '', `updated="${String(d.modified_at ?? d.created_at).slice(0, 10)}"`].filter(Boolean).join(' ');
    return `<document ${attrs}>\n${cut ? `${t.slice(0, allow[i])}\n…[cut for length]` : t}\n</document>`;
  }).filter(Boolean);
  return { text: blocks.length ? `\n\nSource documents (${blocks.length}):\n${blocks.join('\n\n')}` : '', used };
}

const DOC_KINDS: Record<string, { label: string; docType: string; prompt: string }> = {
  user_stories: {
    label: 'User Stories', docType: 'User Stories',
    prompt: 'Write Salesforce user stories covering every in-scope requirement. Group by epic (## heading per epic). Each story: ### ID and title, "As a <role>, I want … so that …", acceptance criteria as a Given/When/Then bullet list, and Salesforce notes (objects, automation, security). Number stories US-001, US-002…',
  },
  test_cases: {
    label: 'Test Cases', docType: 'Test Cases',
    prompt: 'Write UAT test cases covering every in-scope requirement and the main negative paths. Group by feature (## heading). Use a Markdown table per group with columns: ID (TC-001…), Scenario, Preconditions, Steps, Expected result, Requirement.',
  },
  process_flows: {
    label: 'Process Flows', docType: 'Process Flows',
    prompt: 'Document the to-be business processes the scope implies. For each process: ## name, purpose, actors, trigger, numbered steps showing who does what in Salesforce, decision points, automation, and a Mermaid flowchart in a ```mermaid block.',
  },
  status_report: {
    label: 'Status Report', docType: 'Status Report',
    prompt: 'Write this week\'s client-facing status report: overall RAG with one-line reason, progress this week, next week, milestones table (milestone, planned, forecast, status), risks and issues table (item, impact, owner, due), scope and change requests, decisions needed from the client. Use facts from the context only.',
  },
};

async function generateDoc(db: Db, b: Row, email: string | null) {
  const kind = DOC_KINDS[b.kind];
  if (!kind) throw new UserError(`Unknown document type "${b.kind}".`);
  const { project, text } = await projectContext(db, b.projectId, { audit: b.kind === 'status_report' });
  const { data: prev } = await db.from('delivery_documents').select('id, version, storage_path')
    .eq('project_id', b.projectId).eq('generator', b.kind).order('created_at', { ascending: false }).limit(1);
  // Regenerating: give Claude the previous version and the reviewers' open comments.
  let revision = '';
  let feedbackIds: string[] = [];
  if (prev?.[0]) {
    const [{ data: fb }, file] = await Promise.all([
      db.from('delivery_document_feedback').select('id, body, author').eq('document_id', prev[0].id).eq('state', 'open'),
      prev[0].storage_path && /\.(md|txt)$/i.test(prev[0].storage_path) ? db.storage.from(BUCKET).download(prev[0].storage_path) : Promise.resolve({ data: null }),
    ]);
    feedbackIds = (fb ?? []).map((f: Row) => f.id);
    const prevText = file?.data ? (await file.data.text()).slice(0, 60000) : '';
    if (prevText) revision += `\n\nPrevious version (${prev[0].version}) — revise it rather than starting over:\n<<<\n${prevText}\n>>>`;
    if (fb?.length) revision += `\n\nReviewer comments to apply in this version (every one must be addressed):\n${fb.map((f: Row) => `- ${f.body}${f.author ? ` (${f.author})` : ''}`).join('\n')}`;
  }
  const sources = await sourceDocs(db, b.projectId, { ids: Array.isArray(b.sourceIds) ? b.sourceIds : null, excludeGenerator: b.kind });
  const grounding = sources.used.length
    ? `\nBase the document on the source documents (SOW, requirements, meeting transcripts, designs) as well as the project data. Frozen documents are the agreed scope; where sources disagree, follow the newest frozen one and flag the conflict in a short "Open questions" section at the end. Never invent requirements that no source or scope item supports.${b.kind === 'status_report' ? '' : ' After each story, test case group or process, add a line "Source: <document name(s)>".'}`
    : '';
  const { text: md } = await claude({
    maxTokens: 8000,
    system: `${kind.prompt}${grounding}\nOutput only the Markdown document, starting with a # title line. No preamble. Stay under about 4,500 words — group or summarise rather than stop mid-document.`,
    content: [{ type: 'text', text: `${text}${sources.text}${b.instructions ? `\n\nExtra instructions from the PM:\n${b.instructions}` : ''}${revision}` }],
  });
  if (!md) throw new UserError('Claude returned an empty document. Try again.', 502);

  const lastV = prev?.[0]?.version ? parseInt(String(prev[0].version).replace(/\D/g, ''), 10) || 0 : 0;
  const version = `v${lastV + 1}`;
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const stamp = b.kind === 'status_report' ? ` — w/e ${today()}` : '';
  const name = `${kind.label} ${version} — ${project.name}${stamp}.md`;
  const path = `${b.projectId}/${id}/${kind.label.replace(/\s+/g, '_')}_${version}.md`;
  const bytes = new TextEncoder().encode(md);
  const up = await db.storage.from(BUCKET).upload(path, new Blob([bytes], { type: 'text/markdown' }), { contentType: 'text/markdown', upsert: false });
  if (up.error) throw new UserError(`Could not save the document: ${up.error.message}`, 403);
  const { data: doc, error } = await db.from('delivery_documents').insert({
    id, project_id: b.projectId, name, doc_type: kind.docType, source: 'generated', generator: b.kind, version, state: 'draft',
    storage_path: path, mime_type: 'text/markdown', size_bytes: bytes.length, modified_at: new Date().toISOString(),
    supersedes_id: prev?.[0]?.id ?? null, added_by: email,
  }).select().single();
  if (error || !doc) {
    await db.storage.from(BUCKET).remove([path]);
    throw new UserError('Could not save the document — you may only have view access.', 403);
  }
  if (feedbackIds.length) {
    await db.from('delivery_document_feedback').update({ state: 'resolved' }).in('id', feedbackIds);
  }
  return { document: doc, addressed: feedbackIds.length, sources: sources.used };
}

// ── User stories (User Stories tab) ─────────────────────────────────────

/** Like claude(), but with a cached shared context block and a fixed tool set, so
 *  the outline call and the per-epic calls share one prompt cache entry. */
async function claudeCached(opts: { system: string; shared: string; ask: string; tools: Row[]; tool: string; maxTokens: number }): Promise<Row | null> {
  if (!ANTHROPIC_API_KEY) throw new UserError('ANTHROPIC_API_KEY secret is not set on this Supabase project', 500);
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: opts.maxTokens,
      tools: opts.tools,
      tool_choice: { type: 'tool', name: opts.tool },
      system: [{ type: 'text', text: `${HOUSE}\n\n${opts.system}` }],
      messages: [{ role: 'user', content: [
        { type: 'text', text: opts.shared, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: opts.ask },
      ] }],
    }),
  });
  if (!r.ok) throw new UserError(`Claude API failed: ${(await r.text()).slice(0, 300)}`, 502);
  const j = (await r.json()) as { content?: Array<{ type: string; input?: Row }>; stop_reason?: string };
  // Cut-off stories are caught one by one in the browser; a cut-off review or outline would lose scope silently.
  if (j.stop_reason === 'max_tokens' && opts.tool !== 'record_stories') throw new UserError('This project is too large for one pass. Select fewer documents, or use the context box to limit it to one phase.', 502);
  return (j.content ?? []).find((b) => b.type === 'tool_use')?.input ?? null;
}

const STORY_SYSTEM = `You are the lead business analyst and Salesforce solution architect on this project. You read every project document (SOW, requirements, meeting transcripts, designs, process flows, emails) and turn them into user stories a Salesforce team can build and test without coming back with questions.
Rules:
- Frozen documents and the in-scope list are the agreed scope. Never invent requirements no source supports; anything excluded stays out.
- Where sources disagree, follow the newest frozen source and record the conflict.
- Context notes from the PM override older document content.
- Stories are small enough to build in one sprint (1–8 points), independent where possible, and testable.
- Acceptance criteria are concrete Given/When/Then lines covering the happy path, validation and negative paths, permissions, and edge cases. Name fields, values, record types, profiles/permission sets and limits from the sources.
- Salesforce notes name the objects, fields, automation (Flow/Apex/triggers), UI (Lightning pages, LWC, layouts), security and integration touchpoints.`;

const STORY_PROPS = {
  key: { type: 'string', description: 'Previous story key (e.g. US-004) if this story continues one from the previous version; otherwise "NEW".' },
  title: { type: 'string' },
  role: { type: 'string', description: 'The user role, e.g. "Sales Rep".' },
  want: { type: 'string', description: 'I want … (without "I want").' },
  so_that: { type: 'string', description: 'so that … (without "so that").' },
  description: { type: 'string', description: '2–5 sentences: business context, current vs to-be, rules and data involved.' },
  acceptance_criteria: { type: 'array', items: { type: 'string' }, description: '4–10 lines, each "Given … When … Then …".' },
  priority: { type: 'string', enum: ['must', 'should', 'could', 'wont'] },
  story_points: { type: 'integer', enum: [1, 2, 3, 5, 8, 13] },
  sf_notes: { type: 'string', description: 'Objects/fields, automation, UI, security, integration.' },
  dependencies: { type: 'string', description: 'Other story keys or prerequisites; empty if none.' },
  sources: { type: 'array', items: { type: 'string' }, description: 'Document names this story comes from.' },
  sow_ref: { type: 'string', description: 'The in-scope item number and text it covers, e.g. "3. Lead capture from web forms". Empty if none.' },
  unchanged: { type: 'boolean', description: 'True only if this continues a previous story with no material change.' },
};
const STORY_TOOLS = [
  {
    name: 'record_findings',
    description: 'Record the document review.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '3–6 sentences: what the documents say the project delivers, and what changed since the previous version if any.' },
        gaps: { type: 'array', items: { type: 'string' }, description: 'Requirements that are unclear or missing detail needed to build.' },
        conflicts: { type: 'array', items: { type: 'string' }, description: 'Places where documents disagree, naming both.' },
        open_questions: { type: 'array', items: { type: 'string' }, description: 'Questions to put to the client.' },
        uncovered_scope: { type: 'array', items: { type: 'string' }, description: 'In-scope items with no supporting detail in any document.' },
      },
      required: ['summary', 'gaps', 'conflicts', 'open_questions', 'uncovered_scope'],
    },
  },
  {
    name: 'record_outline',
    description: 'Record the epics and the story titles in each.',
    input_schema: {
      type: 'object',
      properties: {
        epics: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string', description: 'One sentence.' },
              feature_id: { type: 'string', description: 'id of the matching heatmap feature, or "" if none fits.' },
              stories: {
                type: 'array',
                description: 'Every story this epic needs, one line each.',
                items: {
                  type: 'object',
                  properties: {
                    key: { type: 'string', description: 'Previous story key (e.g. US-004) if it continues a story from the previous version, else "NEW".' },
                    title: { type: 'string', description: 'Short story title, specific enough that no two stories overlap.' },
                  },
                  required: ['key', 'title'],
                },
              },
            },
            required: ['name', 'description', 'feature_id', 'stories'],
          },
        },
      },
      required: ['epics'],
    },
  },
  {
    name: 'record_stories',
    description: 'Record the user stories for one epic.',
    input_schema: {
      type: 'object',
      properties: { stories: { type: 'array', items: { type: 'object', properties: STORY_PROPS, required: ['key', 'title', 'role', 'want', 'so_that', 'description', 'acceptance_criteria', 'priority', 'story_points', 'sf_notes', 'sources'] } } },
      required: ['stories'],
    },
  },
];

async function currentSet(db: Db, projectId: string) {
  const { data: set } = await db.from('delivery_story_sets').select('*').eq('project_id', projectId).eq('state', 'current').maybeSingle();
  if (!set) return { set: null, stories: [] as Row[] };
  const { data: stories } = await db.from('delivery_user_stories').select('*').eq('set_id', set.id).order('order_index');
  return { set, stories: (stories ?? []) as Row[] };
}

const storyMd = (s: Row) => [
  `### ${s.story_key} ${s.title}`,
  `Epic: ${s.epic ?? '—'} · Priority: ${s.priority ?? '—'} · Points: ${s.story_points ?? '—'}${s.sow_ref ? ` · Scope: ${s.sow_ref}` : ''}`,
  `As a ${s.role ?? 'user'}, I want ${s.want ?? ''} so that ${s.so_that ?? ''}.`,
  s.description ? `\n${s.description}` : '',
  `\nAcceptance criteria:\n${list(s.acceptance_criteria).map((a) => `- ${a}`).join('\n')}`,
  s.sf_notes ? `\nSalesforce notes: ${s.sf_notes}` : '',
  s.dependencies ? `Dependencies: ${s.dependencies}` : '',
  list(s.sources).length ? `Source: ${list(s.sources).join('; ')}` : '',
].filter(Boolean).join('\n');

/**
 * The shared prompt block for every step of a generation. Built the same way on each
 * request so the steps share one prompt cache entry (5 minutes).
 *
 * Generation runs as several short requests the browser drives, because Supabase cuts a
 * request off at 150 s: stories-review and stories-outline (in parallel), stories-write
 * (full detail for up to 5 titles, run in parallel), stories-save (keys + save). The AI
 * steps run as background jobs (job-start).
 */
async function storyShared(db: Db, b: Row) {
  const { project, text } = await projectContext(db, b.projectId);
  const [{ data: feats }, prev, sources] = await Promise.all([
    db.from('delivery_features').select('id, name, description').eq('project_id', b.projectId).order('order_index'),
    currentSet(db, b.projectId),
    sourceDocs(db, b.projectId, { ids: Array.isArray(b.sourceIds) && b.sourceIds.length ? b.sourceIds : null, excludeGenerator: 'story_set' }),
  ]);
  if (!sources.used.length && !list(project.frozen_requirements).length) {
    throw new UserError('No readable documents or scope on this project yet. Add the SOW and requirements under Documents first.');
  }
  const refine = !!b.refine && prev.stories.length > 0;
  const context = String(b.context ?? '').trim();
  const featureList = ((feats ?? []) as Row[]).map((f) => `- id=${f.id}: ${f.name}${f.description ? ` — ${f.description}` : ''}`).join('\n') || '(none yet)';
  const prevText = refine
    ? `\n\nPrevious version v${prev.set.version} of the user stories (revise it: keep keys for stories that continue, change what the new context or documents require, add and drop stories as needed):\n${prev.stories.map(storyMd).join('\n\n').slice(0, 120_000)}`
    : '';
  const contextText = [prev.set?.context && refine ? `Earlier context notes (v${prev.set.version}):\n${prev.set.context}` : '', context ? `New context from the PM — apply all of it:\n${context}` : ''].filter(Boolean).join('\n\n');
  const shared = `${text}\n\nHeatmap features (map each epic to one of these ids where it fits):\n${featureList}${sources.text}${prevText}${contextText ? `\n\n${contextText}` : ''}`;
  return { shared, feats: (feats ?? []) as Row[], prev, sources, refine, context };
}

async function storiesReview(db: Db, b: Row) {
  const { shared, sources, refine } = await storyShared(db, b);
  const r = await claudeCached({
    system: STORY_SYSTEM, shared, tools: STORY_TOOLS, tool: 'record_findings', maxTokens: 4000,
    ask: `Review all the documents against the scope${refine ? ', the previous version and the new context' : ''}: summary, gaps, conflicts between documents, open questions for the client, and in-scope items no document details. Be specific and brief. Call record_findings once.`,
  });
  if (!r) throw new UserError('Claude did not return a review. Try again.', 502);
  return {
    review: { summary: r.summary, gaps: list(r.gaps), conflicts: list(r.conflicts), open_questions: list(r.open_questions), uncovered_scope: list(r.uncovered_scope), mode: refine ? 'refine' : 'generate' },
    sources: sources.used,
  };
}

async function storiesOutline(db: Db, b: Row) {
  const { shared, feats, refine } = await storyShared(db, b);
  const r = await claudeCached({
    system: STORY_SYSTEM, shared, tools: STORY_TOOLS, tool: 'record_outline', maxTokens: 16000,
    ask: `Break the in-scope work into epics (usually 4–14; one per heatmap feature where possible, plus epics for scope no feature covers). For each epic list every story it needs as a key and a short title — cover the scope fully, with no overlaps between stories or epics.${refine ? ' Reuse the previous key for a story that continues; "NEW" otherwise.' : ' Use "NEW" as every key.'} Call record_outline once.`,
  });
  if (!r?.epics?.length) throw new UserError('Claude did not return an epic breakdown. Try again.', 502);
  const featIds = new Set(feats.map((f) => f.id));
  const epics = (r.epics as Row[]).slice(0, 20).map((e) => ({
    name: String(e.name), description: String(e.description ?? ''), feature_id: featIds.has(e.feature_id) ? e.feature_id : null,
    stories: (Array.isArray(e.stories) ? e.stories : []).filter((x: Row) => x?.title).map((x: Row) => ({ key: String(x.key ?? 'NEW'), title: String(x.title) })),
  })).filter((e) => e.stories.length);
  if (!epics.length) throw new UserError('Claude did not list any stories. Try again.', 502);
  return { epics };
}

/**
 * Background jobs: AI steps that can run past the 150 s request limit. job-start saves a
 * row in delivery_ai_jobs, answers at once with its id, and keeps working; the browser
 * polls the row for the result.
 */
const JOBS: Record<string, (db: Db, b: Row, email: string | null) => Promise<unknown>> = {
  'stories-review': (db, b) => storiesReview(db, b),
  'stories-outline': (db, b) => storiesOutline(db, b),
  'stories-write': (db, b) => storiesWrite(db, b),
  'story-design': (db, b, email) => storyDesign(db, b, email),
};
async function jobStart(db: Db, b: Row, email: string | null) {
  const run = JOBS[b.job];
  if (!run) throw new UserError(`Unknown job "${b.job}".`);
  const { data: job, error } = await db.from('delivery_ai_jobs')
    .insert({ project_id: b.projectId ?? null, action: b.job, created_by: email }).select('id').single();
  if (error || !job) throw new UserError(`Could not start the job — you may only have view access. ${error?.message ?? ''}`, 403);
  const work = run(db, b, email)
    .then((result) => db.from('delivery_ai_jobs').update({ status: 'done', result, finished_at: new Date().toISOString() }).eq('id', job.id))
    .catch((e: Error) => {
      console.error('[delivery-ai job]', b.job, e?.message);
      return db.from('delivery_ai_jobs').update({ status: 'error', error: e?.message ?? String(e), finished_at: new Date().toISOString() }).eq('id', job.id);
    });
  // @ts-expect-error Supabase edge runtime global
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(work); else await work;
  return { jobId: job.id };
}

async function storiesWrite(db: Db, b: Row) {
  const titles = (Array.isArray(b.titles) ? b.titles : []).slice(0, 6) as Row[];
  if (!titles.length || !b.epic) throw new UserError('Nothing to write.');
  const { shared } = await storyShared(db, b);
  const others = list(b.otherTitles).slice(0, 300);
  const out = await claudeCached({
    system: STORY_SYSTEM, shared, tools: STORY_TOOLS, tool: 'record_stories', maxTokens: 8000,
    ask: `Step 2. Write the full user stories for these titles in the epic "${b.epic}" (${b.epicDescription ?? ''}), one story per title, in this order, keeping each key exactly as given:
${titles.map((t) => `- ${t.key}: ${t.title}`).join('\n')}
${others.length ? `Other stories in this version (write only the ones above; don't repeat these):\n${others.map((t) => `- ${t}`).join('\n')}\n` : ''}Call record_stories once.`,
  });
  const stories = (out?.stories ?? []) as Row[];
  if (!stories.length) throw new UserError(`Claude returned no stories for "${b.epic}". Try again.`, 502);
  return { stories };
}

async function storiesSave(db: Db, b: Row, email: string | null) {
  const projectId = String(b.projectId ?? '');
  const [{ data: feats }, prev] = await Promise.all([
    db.from('delivery_features').select('id').eq('project_id', projectId),
    currentSet(db, projectId),
  ]);
  const featIds = new Set(((feats ?? []) as Row[]).map((f) => f.id));
  const refine = !!b.refine && prev.stories.length > 0;
  const prevKeys = new Set(prev.stories.map((s) => s.story_key));
  let next = refine ? Math.max(0, ...prev.stories.map((s) => parseInt(String(s.story_key).replace(/\D/g, ''), 10) || 0)) + 1 : 1;
  const seen = new Set<string>();
  const stories = ((Array.isArray(b.stories) ? b.stories : []) as Row[]).filter((s) => s?.title).map((s) => {
    let key = refine && prevKeys.has(s.key) && !seen.has(s.key) ? String(s.key) : '';
    const unchanged = !!key && !!s.unchanged;
    if (!key) key = `US-${String(next++).padStart(3, '0')}`;
    seen.add(key);
    return { ...s, story_key: key, unchanged, feature_id: featIds.has(s.feature_id) ? s.feature_id : null };
  });
  if (!stories.length) throw new UserError('No stories to save.');
  const review = { ...(b.review ?? {}), epics: Array.isArray(b.epics) ? b.epics : [] };
  const { data: setId, error } = await db.rpc('delivery_save_story_set', {
    p_project_id: projectId, p_context: String(b.context ?? '').trim() || null, p_review: review,
    p_sources: Array.isArray(b.sources) ? b.sources : [], p_stories: stories, p_actor: email,
  });
  if (error) throw new UserError(`Could not save the stories: ${error.message}`, 403);
  return { setId, count: stories.length };
}

async function storyDesign(db: Db, b: Row, email: string | null) {
  const { data: s } = await db.from('delivery_user_stories').select('*').eq('id', b.storyId).maybeSingle();
  if (!s) throw new UserError('Story not found or no access', 404);
  const [{ text }, { data: set }, { data: siblings }, { data: docs }] = await Promise.all([
    projectContext(db, s.project_id),
    db.from('delivery_story_sets').select('context, review').eq('id', s.set_id).maybeSingle(),
    db.from('delivery_user_stories').select('story_key, title, epic, solution_design').eq('set_id', s.set_id).order('order_index'),
    db.from('delivery_documents').select('id, name').eq('project_id', s.project_id),
  ]);
  const wanted = new Set(list(s.sources).map((x) => x.toLowerCase()));
  const ids = ((docs ?? []) as Row[]).filter((d) => wanted.has(String(d.name).toLowerCase())).map((d) => d.id);
  const src = await sourceDocs(db, s.project_id, { ids: ids.length ? ids : null, excludeGenerator: 'story_set' });
  const others = ((siblings ?? []) as Row[]).filter((x) => x.story_key !== s.story_key);
  const { text: md } = await claude({
    maxTokens: 6000,
    system: `${STORY_SYSTEM}

Write a concise solution design for ONE user story, for the Salesforce developer who will build it. Markdown, starting with "# ${s.story_key} ${s.title} — Solution design". Sections:
## Approach (3–5 sentences: the design in plain words and why)
## Data model (table: Object | Field / record type | Type | Notes; new vs existing)
## Automation and logic (Flows / Apex / validation rules, with trigger conditions and order)
## User interface (Lightning pages, layouts, LWC, quick actions, list views)
## Security and access (profiles, permission sets, sharing, field-level security)
## Integration and data (only if relevant)
## Test approach (map each acceptance criterion to how it is tested; Apex test coverage if code)
## Effort (build + test hours by component, total) and Risks / assumptions
Reuse components other stories already design where they overlap and say so. Stay under about 1,200 words. Output only the Markdown.`,
    content: [{ type: 'text', text: `${text}${src.text}${set?.context ? `\n\nPM context notes:\n${set.context}` : ''}\n\nOther stories in this set:\n${others.map((x) => `- ${x.story_key} [${x.epic ?? ''}] ${x.title}${x.solution_design ? ' (designed)' : ''}`).join('\n')}\n\nThe story to design:\n${storyMd(s)}${b.notes ? `\n\nExtra instructions from the user:\n${b.notes}` : ''}${s.solution_design && b.notes ? `\n\nPrevious design (revise it):\n${String(s.solution_design).slice(0, 30000)}` : ''}` }],
  });
  if (!md) throw new UserError('Claude returned an empty design. Try again.', 502);
  const { data, error } = await db.from('delivery_user_stories')
    .update({ solution_design: md, design_at: new Date().toISOString(), design_by: email }).eq('id', s.id).select().single();
  if (error || !data) throw new UserError('Could not save the design — you may only have view access.', 403);
  return { story: data };
}

async function storiesExport(db: Db, b: Row, email: string | null) {
  const { data: set } = await db.from('delivery_story_sets').select('*').eq('id', b.setId).maybeSingle();
  if (!set) throw new UserError('Version not found or no access', 404);
  const [{ data: stories }, { data: project }, { data: prev }] = await Promise.all([
    db.from('delivery_user_stories').select('*').eq('set_id', set.id).order('order_index'),
    db.from('delivery_projects').select('name').eq('id', set.project_id).single(),
    db.from('delivery_documents').select('id').eq('project_id', set.project_id).eq('generator', 'story_set').order('created_at', { ascending: false }).limit(1),
  ]);
  const rows = (stories ?? []) as Row[];
  const epics = [...new Set(rows.map((s) => s.epic ?? 'Other'))];
  const r = (set.review ?? {}) as Row;
  const sec = (h: string, xs: unknown) => (list(xs).length ? `\n## ${h}\n${list(xs).map((x) => `- ${x}`).join('\n')}` : '');
  const md = [
    `# User Stories v${set.version} — ${project?.name ?? ''}`,
    `Generated ${String(set.created_at).slice(0, 10)}${set.created_by ? ` by ${set.created_by}` : ''}. ${rows.length} stories in ${epics.length} epics.`,
    r.summary ? `\n## Document review\n${r.summary}` : '',
    sec('Gaps', r.gaps), sec('Conflicts', r.conflicts), sec('Open questions for the client', r.open_questions), sec('Scope with no supporting detail', r.uncovered_scope),
    ...epics.map((e) => `\n## ${e}\n\n${rows.filter((s) => (s.epic ?? 'Other') === e).map(storyMd).join('\n\n')}`),
  ].filter(Boolean).join('\n');
  const version = `v${set.version}`;
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const path = `${set.project_id}/${id}/User_Stories_${version}.md`;
  const bytes = new TextEncoder().encode(md);
  const up = await db.storage.from(BUCKET).upload(path, new Blob([bytes], { type: 'text/markdown' }), { contentType: 'text/markdown', upsert: false });
  if (up.error) throw new UserError(`Could not save the document: ${up.error.message}`, 403);
  const { data: doc, error } = await db.from('delivery_documents').insert({
    id, project_id: set.project_id, name: `User Stories ${version} — ${project?.name ?? ''}.md`, doc_type: 'User Stories', source: 'generated',
    generator: 'story_set', version, state: 'draft', storage_path: path, mime_type: 'text/markdown', size_bytes: bytes.length,
    modified_at: new Date().toISOString(), supersedes_id: prev?.[0]?.id ?? null, added_by: email,
  }).select().single();
  if (error || !doc) { await db.storage.from(BUCKET).remove([path]); throw new UserError('Could not save the document — you may only have view access.', 403); }
  return { document: doc };
}

// @ts-expect-error Deno
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);
  try {
    const auth = req.headers.get('Authorization');
    if (!auth) return reply({ error: 'Sign in required' }, 401);
    const b = (await req.json().catch(() => ({}))) as Row;
    const db = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { global: { headers: { Authorization: auth } } });
    const { data: u } = await db.auth.getUser();
    const email = u?.user?.email ?? null;

    let out: unknown;
    switch (b.action) {
      case 'sow-parse': out = await sowParse(db, b); break;
      case 'heatmap': out = await heatmap(db, b); break;
      case 'draft-cr': out = await draftCr(db, b); break;
      case 'decline-reply': out = await declineReply(db, b); break;
      case 'checkin-draft': out = await checkinDraft(db, b); break;
      case 'summary': out = await summary(db, b); break;
      case 'generate-doc': out = await generateDoc(db, b, email); break;
      case 'job-start': out = await jobStart(db, b, email); break;
      case 'stories-write': out = await storiesWrite(db, b); break;
      case 'stories-save': out = await storiesSave(db, b, email); break;
      case 'story-design': out = await storyDesign(db, b, email); break;
      case 'stories-export': out = await storiesExport(db, b, email); break;
      default: throw new UserError(`Unknown action "${b.action}".`);
    }
    return reply({ ok: true, ...(out as Row) });
  } catch (e) {
    const status = e instanceof UserError ? e.status : 500;
    const msg = (e as Error).message || String(e);
    console.error('[delivery-ai]', msg);
    return reply({ error: msg }, status);
  }
});
