/**
 * Supabase Edge Function: delivery-mail-docs
 *
 * Files attached to project email become project documents, so nobody has to
 * save an attachment and upload it. Runs hourly after delivery-extract.
 *
 * Mailboxes: check-in owners, the core calendar mailboxes, and every project
 * PM / BA (read automatically once they are named on a project's Admin tab).
 * Only mail that carries attachments is listed, and only mail matched to a
 * project (client domain, keyword or name) is opened. Kept: PDF, Word, Excel,
 * PowerPoint, CSV, text. Skipped: inline images, signatures, calendar files,
 * anything under 5 KB or over 20 MB, and a file the project already has (same
 * name and size, from any source).
 *
 * The file goes to the delivery-documents bucket and a delivery_documents row
 * (source 'email', text_status 'pending'); the existing text job reads it.
 *
 * Actions: run { days?, projectId? }. `days` looks back that far once (first
 * run and manual backfill); otherwise it continues from the last clean run.
 * Auth: X-Cron-Secret (pg_cron) or a signed-in user with Project Plans edit.
 * A failing run emails delivery_settings.extract_alert_to once per change.
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference lib="deno.ns" />

// @ts-expect-error npm specifier
import { createClient } from 'npm:@supabase/supabase-js@2';

// @ts-expect-error Deno runtime
const env = (name: string) => Deno.env.get(name);
const SUPABASE_URL = env('SUPABASE_URL')!;
const svc = createClient(SUPABASE_URL, env('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const GRAPH = 'https://graph.microsoft.com/v1.0';
const BUCKET = 'delivery-documents';
const FIRST_RUN_DAYS = 14;
const MAX_FILES_PER_RUN = 30;
const MIN_BYTES = 5_000, MAX_BYTES = 20_000_000;
const KEEP = /\.(pdf|docx?|xlsx?|pptx?|csv|txt|rtf)$/i;
const BUDGET_MS = 110_000;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Content-Type': 'application/json',
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
let started = Date.now();
const timeLeft = () => BUDGET_MS - (Date.now() - started);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const safeName = (s: string) => s.replace(/[^\w.\- ()]+/g, '_').slice(0, 120);
async function sha(s: string): Promise<string> {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function authorised(req: Request): Promise<boolean> {
  const fromCron = req.headers.get('x-cron-secret');
  if (fromCron) {
    const { data } = await svc.rpc('delivery_cron_secret_ok', { p_secret: fromCron });
    if (data === true) return true;
  }
  const auth = req.headers.get('Authorization');
  if (!auth) return false;
  const user = createClient(SUPABASE_URL, env('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } } });
  const { data } = await user.rpc('tab_permission', { p_tab_key: 'project-plans' });
  const row = Array.isArray(data) ? data[0] : data;
  return !!row?.can_edit;
}

let cached: { token: string; exp: number } | null = null;
async function graphToken(): Promise<string> {
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const t = env('GRAPH_TENANT_ID'), c = env('GRAPH_CLIENT_ID'), s = env('GRAPH_CLIENT_SECRET');
  if (!t || !c || !s) throw new Error('Microsoft Graph settings are missing');
  const r = await fetch(`https://login.microsoftonline.com/${t}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c, client_secret: s, scope: 'https://graph.microsoft.com/.default' }),
  });
  if (!r.ok) throw new Error(`Microsoft sign-in failed (${r.status})`);
  const j = await r.json() as { access_token: string; expires_in: number };
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return j.access_token;
}
async function graphRaw(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await graphToken();
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(path.startsWith('http') ? path : `${GRAPH}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
    if ((r.status === 429 || r.status === 503) && attempt < 3) {
      await new Promise((ok) => setTimeout(ok, Math.min(10, Number(r.headers.get('retry-after')) || 2 ** attempt) * 1000));
      continue;
    }
    return r;
  }
}
async function graph(path: string, init: RequestInit = {}): Promise<Row> {
  const r = await graphRaw(path, init);
  const body = await r.text();
  if (!r.ok) {
    let msg = body.slice(0, 300);
    try { msg = JSON.parse(body).error?.message ?? msg; } catch { /* keep */ }
    throw new Error(`Graph ${r.status}: ${msg}`);
  }
  return body ? JSON.parse(body) : {};
}

interface Target { id: string; name: string; account: string | null; domains: string[]; keywords: string[] }
async function loadTargets(): Promise<Target[]> {
  const [p, a] = await Promise.all([
    svc.from('delivery_projects').select('id,name,client,calendar_keywords,client_domains,account_id').in('status', ['active', 'on_hold']),
    svc.from('delivery_accounts').select('id,name'),
  ]);
  const acct = new Map(((a.data ?? []) as Row[]).map((r) => [r.id, r.name]));
  return ((p.data ?? []) as Row[]).map((r) => ({
    id: r.id, name: r.name, account: acct.get(r.account_id) ?? r.client ?? null,
    domains: (r.client_domains ?? []).map((d: string) => d.toLowerCase()),
    keywords: (r.calendar_keywords ?? []).map((k: string) => k.toLowerCase()).filter((k: string) => k.length >= 3),
  }));
}
/** Same rule as delivery-extract: client domain 3, keyword 3, account name 2, project name 2. Ties stay unmatched. */
function matchEmail(targets: Target[], subject: string, addrs: string[]): Target | null {
  const subj = ` ${norm(subject)} `;
  const domains = new Set(addrs.map((x) => x.split('@')[1]?.toLowerCase()).filter(Boolean));
  let best: Target | null = null, top = 0, tie = false;
  for (const t of targets) {
    let s = 0;
    if (t.domains.some((d) => domains.has(d))) s += 3;
    if (t.keywords.some((k) => subj.includes(` ${norm(k)} `))) s += 3;
    const hasAccount = !!t.account && subj.includes(` ${norm(t.account)} `);
    if (hasAccount) s += 2;
    const tail = norm(t.name.split('—').pop() ?? '');
    if (tail.length > 3 && subj.includes(` ${tail} `) && hasAccount) s += 2;
    if (s > top) { best = t; top = s; tie = false; } else if (s === top && s > 0) tie = true;
  }
  return top >= 2 && !tie ? best : null;
}

async function mailboxes(): Promise<string[]> {
  const [p, cal, mem] = await Promise.all([
    svc.from('delivery_projects').select('checkin_owner').in('status', ['active', 'on_hold']),
    svc.from('delivery_calendar_mailboxes').select('email').eq('kind', 'core'),
    svc.from('delivery_project_members').select('email, delivery_projects!inner(status)').in('delivery_projects.status', ['active', 'on_hold']),
  ]);
  const set = new Set<string>();
  for (const r of (p.data ?? []) as Row[]) if (r.checkin_owner) set.add(String(r.checkin_owner).toLowerCase());
  for (const r of (cal.data ?? []) as Row[]) if (r.email) set.add(String(r.email).toLowerCase());
  const members = [...new Set(((mem.data ?? []) as Row[]).map((r) => String(r.email).toLowerCase()))];
  if (members.length) {
    const { data: on } = await svc.from('delivery_user_connections').select('email').eq('outlook_enabled', true).in('email', members);
    for (const r of (on ?? []) as Row[]) set.add(String(r.email).toLowerCase());
  }
  return [...set];
}

function guessType(name: string, subject: string): string {
  const s = `${subject} ${name}`.toLowerCase();
  if (/transcript|recording|minutes|\bmom\b|meeting notes/.test(s)) return 'Meeting';
  if (/\bsow\b|statement of work|order form|proposal|contract|\bmsa\b/.test(s)) return 'SOW';
  if (/user.?stor|backlog|epic/.test(s)) return 'User Stories';
  if (/test|uat|\bqa\b/.test(s)) return 'Test Cases';
  if (/process|flow|swimlane/.test(s)) return 'Process Flows';
  if (/requirement|\bbrd\b|\bfrd\b|discovery|scope/.test(s)) return 'Requirements';
  if (/design|architecture|solution|data model|erd|mapping|integration/.test(s)) return 'Design';
  if (/status|report|steer/.test(s)) return 'Status';
  return 'Other';
}

async function setting(key: string): Promise<string | null> {
  const { data } = await svc.from('delivery_settings').select('value').eq('key', key).maybeSingle();
  return data?.value ?? null;
}
const saveSetting = (key: string, value: string) => svc.from('delivery_settings').upsert({ key, value, updated_at: new Date().toISOString() });

async function alertOnChange(errors: Record<string, string>) {
  const sig = Object.keys(errors).sort().join(',');
  if (((await setting('mail_docs_error_sig')) ?? '') === sig) return;
  await saveSetting('mail_docs_error_sig', sig);
  const from = env('GRAPH_SENDER_MAILBOX');
  if (!sig || !from) return;
  const to = (await setting('extract_alert_to')) || 'raghu@simpliigence.com';
  const html = `<p>Delivery Cockpit could not pull attachments from project email:</p><ul>${Object.entries(errors).map(([k, v]) => `<li><b>${k}</b>: ${v.replace(/</g, '&lt;')}</li>`).join('')}</ul><p>Other mailboxes kept running. You get this once when the set of failures changes, not every hour.</p>`;
  await graph(`/users/${encodeURIComponent(from)}/sendMail`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { subject: 'Delivery Cockpit: email attachments not being pulled', body: { contentType: 'HTML', content: html }, toRecipients: [{ emailAddress: { address: to } }] }, saveToSentItems: false }),
  });
}

async function run(days: number | null, onlyProject: string | null) {
  const last = await setting('mail_docs_last_ok');
  const floor = Date.now() - (days ? Math.min(Math.max(days, 1), 180) : FIRST_RUN_DAYS) * 864e5;
  const since = new Date(days || !last ? floor : Math.max(Date.now() - 21 * 864e5, new Date(last).getTime() - 15 * 60_000));
  const startedAt = new Date().toISOString();
  const targets = await loadTargets();
  const boxes = await mailboxes();
  const stats: Row = { mailboxes: boxes.length, listed: 0, matched: 0, added: 0, duplicates: 0, skipped: 0, partial: false, byProject: {} as Record<string, number> };
  const errors: Record<string, string> = {};
  const doneRefs: string[] = [];

  for (const box of boxes) {
    if (timeLeft() < 30_000 || stats.added >= MAX_FILES_PER_RUN) { stats.partial = true; break; }
    try {
      let next: string | null = `/users/${encodeURIComponent(box)}/messages?$filter=receivedDateTime ge ${since.toISOString()} and hasAttachments eq true&$orderby=receivedDateTime desc&$top=50&$select=id,internetMessageId,subject,from,toRecipients,ccRecipients,receivedDateTime`;
      const headers: Row[] = [];
      for (let pages = 0; next && pages < 6; pages++) {
        const page: Row = await graph(next);
        headers.push(...((page.value ?? []) as Row[]));
        next = page['@odata.nextLink'] ?? null;
      }
      stats.listed += headers.length;
      const refs = headers.map((h) => h.internetMessageId ?? h.id);
      const seen = new Set<string>();
      for (let i = 0; i < refs.length; i += 200) {
        const { data } = await svc.from('extraction_seen').select('ref').eq('source', 'mail_doc').in('ref', refs.slice(i, i + 200));
        for (const r of (data ?? []) as Row[]) seen.add(r.ref);
      }
      for (const h of headers) {
        const ref = h.internetMessageId ?? h.id;
        if (seen.has(ref)) continue;
        seen.add(ref);
        if (timeLeft() < 25_000 || stats.added >= MAX_FILES_PER_RUN) { stats.partial = true; break; }
        const addrs = [h.from, ...(h.toRecipients ?? []), ...(h.ccRecipients ?? [])].map((x: Row) => String(x?.emailAddress?.address ?? '').toLowerCase()).filter(Boolean);
        const t = matchEmail(targets, h.subject ?? '', addrs);
        if (!t) { doneRefs.push(ref); continue; }
        if (onlyProject && t.id !== onlyProject) continue; // another project's mail: leave it for the full run
        stats.matched++;
        const list = await graph(`/users/${encodeURIComponent(box)}/messages/${h.id}/attachments?$select=id,name,contentType,size,isInline`);
        for (const a of (list.value ?? []) as Row[]) {
          const name = String(a.name ?? '').trim();
          const size = Number(a.size ?? 0);
          if (a['@odata.type'] !== '#microsoft.graph.fileAttachment' || a.isInline || !KEEP.test(name) || size < MIN_BYTES || size > MAX_BYTES) { stats.skipped++; continue; }
          // Graph reports the encoded size; the stored file is ~3/4 of it, so compare within a band.
          const ext = `mail:${(await sha(`${name.toLowerCase()}:${Math.round(size / 2048)}`)).slice(0, 24)}`;
          const { data: dupes } = await svc.from('delivery_documents').select('id, size_bytes, external_ref').eq('project_id', t.id).or(`external_ref.eq.${ext},name.eq.${JSON.stringify(name)}`).limit(5);
          if (((dupes ?? []) as Row[]).some((d) => d.external_ref === ext || !d.size_bytes || Math.abs(Number(d.size_bytes) - size) < size * 0.35)) { stats.duplicates++; continue; }
          const file = await graphRaw(`/users/${encodeURIComponent(box)}/messages/${h.id}/attachments/${a.id}/$value`);
          if (!file.ok) throw new Error(`Graph ${file.status} downloading ${name}`);
          const bytes = new Uint8Array(await file.arrayBuffer());
          const id = `em${(await sha(`${t.id}:${ext}`)).slice(0, 14)}`;
          const path = `${t.id}/${id}/${safeName(name)}`;
          const up = await svc.storage.from(BUCKET).upload(path, bytes, { contentType: a.contentType || undefined, upsert: true });
          if (up.error) throw new Error(`storage: ${up.error.message}`);
          const { error } = await svc.from('delivery_documents').insert({
            id, project_id: t.id, name, doc_type: guessType(name, h.subject ?? ''), source: 'email', version: 'v1', state: 'review',
            storage_path: path, mime_type: a.contentType ?? null, size_bytes: bytes.length, modified_at: h.receivedDateTime,
            added_by: h.from?.emailAddress?.name || h.from?.emailAddress?.address || box, text_status: 'pending', external_ref: ext,
          });
          if (error) {
            await svc.storage.from(BUCKET).remove([path]);
            if (String(error.message).includes('duplicate')) { stats.duplicates++; continue; }
            throw new Error(error.message);
          }
          stats.added++;
          stats.byProject[t.name] = (stats.byProject[t.name] ?? 0) + 1;
          if (stats.added >= MAX_FILES_PER_RUN) break;
        }
        // A message cut short by the per-run cap is read again next hour; the duplicate check keeps it clean.
        if (stats.added < MAX_FILES_PER_RUN) doneRefs.push(ref); else stats.partial = true;
      }
    } catch (e) {
      errors[box] = String((e as Error).message ?? e).slice(0, 200);
    }
  }
  for (let i = 0; i < doneRefs.length; i += 500) {
    await svc.from('extraction_seen').upsert(doneRefs.slice(i, i + 500).map((ref) => ({ source: 'mail_doc', ref })), { onConflict: 'source,ref', ignoreDuplicates: true });
  }
  const ok = !Object.keys(errors).length && !stats.partial;
  // Only a clean, complete pass moves the window on.
  if (ok && !onlyProject) await saveSetting('mail_docs_last_ok', startedAt);
  await saveSetting('mail_docs_last_run', JSON.stringify({ at: startedAt, since: since.toISOString(), ok, ...stats, errors }));
  await alertOnChange(errors).catch(() => { /* best-effort */ });
  return { ok, since: since.toISOString(), ...stats, errors };
}

// @ts-expect-error Deno runtime
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  started = Date.now();
  try {
    if (!(await authorised(req))) return reply({ error: 'Not authorised' }, 401);
    const body = await req.json().catch(() => ({})) as Row;
    return reply(await run(body.days ? Number(body.days) : null, body.projectId ? String(body.projectId) : null));
  } catch (e) {
    return reply({ error: String((e as Error).message ?? e) }, 500);
  }
});
