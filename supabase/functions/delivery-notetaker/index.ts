/**
 * Supabase Edge Function: delivery-notetaker
 *
 * A project's PM and BA connect their own meeting notetaker on the project's
 * Admin tab. Their meeting notes are then attached to the right project as
 * Meeting documents (with the full text readable by the AI), so user stories,
 * issues and sign-offs no longer depend on someone uploading a recording.
 *
 *   Granola   The person pastes their Granola API key. It is checked against
 *             Granola, kept in Vault, and their notes are pulled every hour.
 *   Read AI   The person gets a private webhook address to paste into Read AI
 *             (Integrations → Webhooks). Read AI posts each finished meeting.
 *
 * A note is attached only when it matches a project its owner is PM or BA on
 * (client attendees, project keywords in the title, or the project's calendar
 * invite at that time). Everything else — internal or personal meetings — is
 * ignored and never stored.
 *
 * Actions (body.action):
 *   connect    { provider: 'granola', apiKey } | { provider: 'read_ai' }   signed-in person, for themselves
 *   disconnect {}                                                           signed-in person, for themselves
 *   sync       {}            own notes now; from pg_cron (X-Cron-Secret) everyone's
 * Webhook: POST ?hook=<token>  (Read AI)
 *
 * A connection that stops working is marked on the Admin tab and emailed to
 * the person and to delivery_settings.extract_alert_to, once per failure.
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference lib="deno.ns" />

// @ts-expect-error npm specifier
import { createClient } from 'npm:@supabase/supabase-js@2';

// @ts-expect-error Deno runtime
const env = (name: string) => Deno.env.get(name);
const SUPABASE_URL = env('SUPABASE_URL')!;
const SERVICE_KEY = env('SUPABASE_SERVICE_ROLE_KEY')!;
const ANON_KEY = env('SUPABASE_ANON_KEY')!;
const GRANOLA = 'https://public-api.granola.ai/v1';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const FIRST_SYNC_DAYS = 30;
const MAX_NOTES_PER_RUN = 40;
const MAX_BODY_CHARS = 200_000;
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
const svc = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
let started = Date.now();
const timeLeft = () => BUDGET_MS - (Date.now() - started);
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const nowIso = () => new Date().toISOString();

async function sha(s: string): Promise<string> {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

class UserError extends Error {}

// ── Who is calling ──────────────────────────────────────────────────────
async function caller(req: Request): Promise<{ cron: boolean; email: string | null }> {
  const secret = req.headers.get('x-cron-secret');
  if (secret) {
    const { data } = await svc.rpc('delivery_cron_secret_ok', { p_secret: secret });
    if (data === true) return { cron: true, email: null };
  }
  const auth = req.headers.get('Authorization');
  if (!auth) return { cron: false, email: null };
  const user = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } } });
  const { data: u } = await user.auth.getUser();
  const email = u?.user?.email?.toLowerCase() ?? null;
  if (!email) return { cron: false, email: null };
  const [{ data: ok }, { data: partner }] = await Promise.all([user.rpc('is_authorized_user'), user.rpc('is_partner')]);
  if (ok !== true || partner === true || !email.endsWith('@simpliigence.com')) return { cron: false, email: null };
  return { cron: false, email };
}

// ── Connection rows ─────────────────────────────────────────────────────
async function setConn(email: string, patch: Row) {
  const { error } = await svc.from('delivery_user_connections').upsert({ email, ...patch, updated_at: nowIso() }, { onConflict: 'email' });
  if (error) throw new Error(error.message);
}

// ── Failure alerts (once per change, like delivery-extract) ─────────────
async function alertFailure(email: string, provider: string, message: string) {
  const key = `notetaker_error:${email}`;
  const { data: prev } = await svc.from('delivery_settings').select('value').eq('key', key).maybeSingle();
  if ((prev?.value ?? '') === message) return;
  await svc.from('delivery_settings').upsert({ key, value: message, updated_at: nowIso() });
  if (!message) return;
  const t = env('GRAPH_TENANT_ID'), c = env('GRAPH_CLIENT_ID'), s = env('GRAPH_CLIENT_SECRET'), from = env('GRAPH_SENDER_MAILBOX');
  if (!t || !c || !s || !from) return;
  const { data: to } = await svc.from('delivery_settings').select('value').eq('key', 'extract_alert_to').maybeSingle();
  const admin = to?.value || 'raghu@simpliigence.com';
  const tok = await fetch(`https://login.microsoftonline.com/${t}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c, client_secret: s, scope: 'https://graph.microsoft.com/.default' }),
  });
  if (!tok.ok) return;
  const { access_token } = await tok.json() as { access_token: string };
  const who = provider === 'granola' ? 'Granola' : 'Read AI';
  const html = `<p>Delivery Cockpit can no longer pull meeting notes from ${who} for <b>${email}</b>:</p><p>${message.replace(/</g, '&lt;')}</p><p>Until this is fixed, that person's client meetings are not being attached to their projects. To fix it, open any project they are PM or BA on → <b>Admin</b> → Notetaker → Reconnect.</p><p>You get this once per failure, not every hour.</p>`;
  await fetch(`${GRAPH}/users/${encodeURIComponent(from)}/sendMail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        subject: `Delivery Cockpit: ${who} notes stopped for ${email}`,
        body: { contentType: 'HTML', content: html },
        toRecipients: [...new Set([admin, email])].map((a) => ({ emailAddress: { address: a } })),
      },
      saveToSentItems: false,
    }),
  }).catch(() => { /* alert is best-effort */ });
}

// ── A meeting note, whatever it came from ───────────────────────────────
interface Note {
  extId: string;          // granola:not_… | readai:<session>
  provider: 'granola' | 'read_ai';
  title: string;
  ownerEmail: string | null;
  at: string;             // meeting start
  people: { name: string | null; email: string | null }[];
  summary: string;
  transcript: string;
  url: string | null;
}

interface Proj { id: string; name: string; account: string | null; domains: string[]; keywords: string[] }

async function projectsFor(emails: string[]): Promise<Proj[]> {
  const list = [...new Set(emails.filter(Boolean).map((e) => e.toLowerCase()))];
  if (!list.length) return [];
  const { data: mem } = await svc.from('delivery_project_members').select('project_id').in('email', list);
  const ids = [...new Set(((mem ?? []) as Row[]).map((r) => r.project_id))];
  if (!ids.length) return [];
  const [{ data: p }, { data: a }] = await Promise.all([
    svc.from('delivery_projects').select('id,name,client,calendar_keywords,client_domains,account_id,status').in('id', ids).in('status', ['active', 'on_hold']),
    svc.from('delivery_accounts').select('id,name'),
  ]);
  const acct = new Map(((a ?? []) as Row[]).map((r) => [r.id, r.name]));
  return ((p ?? []) as Row[]).map((r) => ({
    id: r.id, name: r.name, account: acct.get(r.account_id) ?? r.client ?? null,
    domains: (r.client_domains ?? []).map((d: string) => d.toLowerCase()),
    keywords: (r.calendar_keywords ?? []).map((k: string) => k.toLowerCase()).filter((k: string) => k.length >= 3),
  }));
}

/**
 * Which of the owner's projects is this meeting about?
 * Client attendee 3 · keyword in title 3 · project's calendar invite at that time 4 ·
 * account name in title 2 · workstream name in title 2. Needs 3 (2 when the
 * person has a single project); a tie stays unmatched.
 */
async function matchProject(note: Note, cands: Proj[]): Promise<{ project: Proj | null; why: string }> {
  if (!cands.length) return { project: null, why: 'not PM or BA on any active project' };
  const title = ` ${norm(note.title)} `;
  const domains = new Set(note.people.map((p) => p.email?.split('@')[1]?.toLowerCase()).filter(Boolean) as string[]);
  const score = new Map<string, { s: number; why: string[] }>(cands.map((c) => [c.id, { s: 0, why: [] }]));
  for (const c of cands) {
    const e = score.get(c.id)!;
    if (c.domains.some((d) => domains.has(d))) { e.s += 3; e.why.push('client attendee'); }
    if (c.keywords.some((k) => title.includes(` ${norm(k)} `))) { e.s += 3; e.why.push('keyword in title'); }
    if (c.account && norm(c.account).length > 2 && title.includes(` ${norm(c.account)} `)) { e.s += 2; e.why.push('account in title'); }
    const tail = norm(c.name.split('—').pop() ?? '');
    if (tail.length > 3 && title.includes(` ${tail} `)) { e.s += 2; e.why.push('workstream in title'); }
  }
  const t = new Date(note.at).getTime();
  if (Number.isFinite(t)) {
    const { data: ev } = await svc.from('delivery_calendar_events').select('project_id,subject')
      .in('project_id', cands.map((c) => c.id)).eq('is_cancelled', false)
      .gte('start_at', new Date(t - 20 * 60_000).toISOString()).lte('start_at', new Date(t + 20 * 60_000).toISOString());
    const hit = new Set<string>();
    for (const r of (ev ?? []) as Row[]) {
      if (hit.has(r.project_id)) continue;
      hit.add(r.project_id);
      const e = score.get(r.project_id);
      if (e) { e.s += 4; e.why.push('project invite at that time'); if (norm(r.subject ?? '') === norm(note.title)) e.s += 2; }
    }
  }
  let best: Proj | null = null, top = 0, tie = false;
  for (const c of cands) {
    const s = score.get(c.id)!.s;
    if (s > top) { best = c; top = s; tie = false; } else if (s === top && s > 0) tie = true;
  }
  const need = cands.length === 1 ? 2 : 3;
  if (!best || top < need) return { project: null, why: 'no client attendee, project keyword or project invite' };
  if (tie) return { project: null, why: 'matches more than one project equally' };
  return { project: best, why: score.get(best.id)!.why.join(', ') };
}

/** Store the note as a Meeting document on its project. Returns the project name, or null when it matched nothing. */
async function attach(note: Note, hintEmail: string): Promise<{ project: string | null; why: string; created: boolean }> {
  const owner = (note.ownerEmail ?? hintEmail).toLowerCase();
  const m = await matchProject(note, await projectsFor([owner]));
  if (!m.project) return { project: null, why: m.why, created: false };
  const when = new Date(note.at);
  const day = Number.isFinite(when.getTime()) ? when.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' }) : '';
  const names = note.people.map((p) => p.name || p.email).filter(Boolean).slice(0, 25).join(', ');
  const body = [
    `# ${note.title}`,
    [day, names && `Attendees: ${names}`, `Notes by ${owner} (${note.provider === 'granola' ? 'Granola' : 'Read AI'})`].filter(Boolean).join(' · '),
    note.summary && `## Summary\n${note.summary}`,
    note.transcript && `## Transcript\n${note.transcript}`,
  ].filter(Boolean).join('\n\n').slice(0, MAX_BODY_CHARS);
  if (body.length < 80) return { project: null, why: 'the note is empty', created: false };

  const row = {
    name: `${note.title}${day ? ` — ${day}` : ''}`.slice(0, 240), doc_type: 'Meeting', source: 'notetaker', version: 'v1', state: 'review',
    web_url: note.url, mime_type: 'text/markdown', size_bytes: body.length, modified_at: Number.isFinite(when.getTime()) ? when.toISOString() : nowIso(),
    added_by: owner, text_status: 'ok', text_error: null, text_chars: body.length, updated_at: nowIso(),
  };
  const { data: old } = await svc.from('delivery_documents').select('id').eq('project_id', m.project.id).eq('external_ref', note.extId).maybeSingle();
  let id = old?.id as string | undefined;
  if (id) {
    const { error } = await svc.from('delivery_documents').update(row).eq('id', id);
    if (error) throw new Error(error.message);
  } else {
    id = `nt${(await sha(`${m.project.id}:${note.extId}`)).slice(0, 14)}`;
    const { error } = await svc.from('delivery_documents').insert({ id, project_id: m.project.id, external_ref: note.extId, ...row });
    if (error) throw new Error(error.message);
  }
  const { error: te } = await svc.from('delivery_document_text').upsert({ document_id: id, project_id: m.project.id, body, extracted_at: nowIso() });
  if (te) throw new Error(te.message);
  return { project: m.project.name, why: m.why, created: !old };
}

// ── Granola ─────────────────────────────────────────────────────────────
class GranolaAuthError extends Error {}
async function granola(key: string, path: string): Promise<{ status: number; body: Row }> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${GRANOLA}${path}`, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } });
    if (r.status === 429 && attempt < 3) { await sleep(Math.min(8, Number(r.headers.get('retry-after')) || 2 ** attempt) * 1000); continue; }
    if (r.status === 401 || r.status === 403) throw new GranolaAuthError(r.status === 401 ? 'Granola did not accept this API key.' : 'Granola refused this API key for notes (its workspace may have API access turned off).');
    const text = await r.text();
    let body: Row = {};
    try { body = text ? JSON.parse(text) : {}; } catch { /* non-JSON error body */ }
    if (!r.ok && r.status !== 413 && r.status !== 404) throw new Error(`Granola ${r.status}: ${String(body?.message ?? body?.error ?? text).slice(0, 200)}`);
    return { status: r.status, body };
  }
}

function transcriptText(items: Row[], ownerName: string): string {
  const out: string[] = [];
  let last = '';
  for (const it of items) {
    const who = it?.speaker?.name || (it?.speaker?.attribution === 'me' || it?.speaker?.source === 'microphone' ? ownerName : it?.speaker?.diarization_label || 'Other speaker');
    const text = String(it?.text ?? '').trim();
    if (!text) continue;
    if (who === last) out[out.length - 1] += ` ${text}`; else { out.push(`${who}: ${text}`); last = who; }
  }
  return out.join('\n');
}

async function granolaNote(key: string, id: string): Promise<Note | null> {
  let { status, body } = await granola(key, `/notes/${id}?include=transcript`);
  let items: Row[] = [];
  if (status === 413) {
    ({ status, body } = await granola(key, `/notes/${id}`));
    let cursor: string | null = null;
    for (let page = 0; page < 8; page++) {
      const t = await granola(key, `/notes/${id}/transcript${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (t.status !== 200) break;
      items.push(...((t.body.transcript ?? t.body.items ?? []) as Row[]));
      cursor = t.body.hasMore ? t.body.cursor : null;
      if (!cursor) break;
      await sleep(220);
    }
  } else {
    items = (body.transcript ?? []) as Row[];
  }
  if (status !== 200 || !body?.id) return null;
  const ev = body.calendar_event ?? {};
  const people = new Map<string, { name: string | null; email: string | null }>();
  for (const a of (body.attendees ?? []) as Row[]) if (a?.email) people.set(String(a.email).toLowerCase(), { name: a.name ?? null, email: String(a.email).toLowerCase() });
  for (const a of (ev.invitees ?? []) as Row[]) if (a?.email && !people.has(String(a.email).toLowerCase())) people.set(String(a.email).toLowerCase(), { name: null, email: String(a.email).toLowerCase() });
  if (ev.organiser && !people.has(String(ev.organiser).toLowerCase())) people.set(String(ev.organiser).toLowerCase(), { name: null, email: String(ev.organiser).toLowerCase() });
  return {
    extId: `granola:${body.id}`, provider: 'granola',
    title: String(body.title || ev.event_title || 'Untitled meeting').trim(),
    ownerEmail: body.owner?.email ? String(body.owner.email).toLowerCase() : null,
    at: ev.scheduled_start_time || body.created_at,
    people: [...people.values()],
    summary: String(body.summary_markdown || body.summary_text || '').trim(),
    transcript: transcriptText(items, body.owner?.name || 'Me'),
    url: body.web_url ?? null,
  };
}

async function seenRefs(refs: string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  for (let i = 0; i < refs.length; i += 200) {
    const { data } = await svc.from('extraction_seen').select('ref').eq('source', 'granola').in('ref', refs.slice(i, i + 200));
    for (const r of (data ?? []) as Row[]) seen.add(r.ref);
  }
  return seen;
}

async function syncGranola(conn: Row): Promise<Row> {
  const email = String(conn.email);
  const { data: key } = await svc.rpc('delivery_notetaker_secret_get', { p_email: email });
  if (!key) {
    await setConn(email, { notetaker_status: 'error', notetaker_last_error: 'The saved API key is missing — reconnect Granola.' });
    await alertFailure(email, 'granola', 'The saved API key is missing.');
    return { email, error: 'no key' };
  }
  const since = conn.notetaker_last_sync_at
    ? new Date(new Date(conn.notetaker_last_sync_at).getTime() - 2 * 3600_000)
    : new Date(Date.now() - FIRST_SYNC_DAYS * 864e5);
  const stats: Row = { listed: 0, attached: 0, updated: 0, unmatched: 0, at: nowIso() };
  const startedAt = nowIso();
  try {
    const list: Row[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 12; page++) {
      const { body } = await granola(String(key), `/notes?updated_after=${encodeURIComponent(since.toISOString())}&page_size=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      list.push(...((body.notes ?? []) as Row[]).filter((n) => !n.deleted_at));
      cursor = body.hasMore ? body.cursor : null;
      if (!cursor) break;
      await sleep(220);
    }
    stats.listed = list.length;
    const refOf = (n: Row) => `${n.id}@${n.updated_at}`;
    const seen = await seenRefs(list.map(refOf));
    const todo = list.filter((n) => !seen.has(refOf(n))).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).slice(0, MAX_NOTES_PER_RUN);
    const done: string[] = [];
    let complete = todo.length === list.filter((n) => !seen.has(refOf(n))).length;
    let lastNoteAt: string | null = null;
    const misses: string[] = [];
    for (const n of todo) {
      if (timeLeft() < 20_000) { complete = false; break; }
      await sleep(220);
      const note = await granolaNote(String(key), n.id);
      if (!note) { done.push(refOf(n)); continue; }
      const res = await attach(note, email);
      if (res.project) {
        if (res.created) stats.attached++; else stats.updated++;
        if (!lastNoteAt || note.at > lastNoteAt) lastNoteAt = note.at;
        done.push(refOf(n));
      } else {
        stats.unmatched++;
        if (misses.length < 5) misses.push(`${note.title} (${res.why})`);
        // A fresh note may match once the project's keywords or team are set; an old one will not.
        if (Date.now() - new Date(n.updated_at).getTime() > 3 * 864e5) done.push(refOf(n));
      }
    }
    for (let i = 0; i < done.length; i += 500) {
      await svc.from('extraction_seen').upsert(done.slice(i, i + 500).map((ref) => ({ source: 'granola', ref })), { onConflict: 'source,ref', ignoreDuplicates: true });
    }
    stats.unmatchedExamples = misses;
    await setConn(email, {
      notetaker_status: 'connected', notetaker_last_error: null, notetaker_stats: stats,
      // Only a complete pass moves the window on; anything left is picked up next hour.
      ...(complete ? { notetaker_last_sync_at: startedAt } : {}),
      ...(lastNoteAt ? { notetaker_last_note_at: lastNoteAt } : {}),
    });
    await alertFailure(email, 'granola', '');
    return { email, ...stats, complete };
  } catch (e) {
    const msg = String((e as Error).message ?? e).slice(0, 300);
    const fatal = e instanceof GranolaAuthError;
    await setConn(email, { notetaker_status: 'error', notetaker_last_error: fatal ? `${msg} Reconnect Granola with a new key.` : msg });
    await alertFailure(email, 'granola', msg);
    return { email, error: msg };
  }
}

// ── Read AI webhook ─────────────────────────────────────────────────────
function readAiNote(p: Row): Note | null {
  const id = p.session_id ?? p.id ?? p.meeting_id;
  if (!id) return null;
  const blocks = (p.transcript?.speaker_blocks ?? p.transcript?.blocks ?? []) as Row[];
  const lines: string[] = [];
  let last = '';
  for (const b of blocks) {
    const who = b?.speaker?.name ?? b?.speaker ?? 'Speaker';
    const text = String(b?.words ?? b?.text ?? '').trim();
    if (!text) continue;
    if (who === last) lines[lines.length - 1] += ` ${text}`; else { lines.push(`${who}: ${text}`); last = String(who); }
  }
  const bullets = (label: string, arr: unknown) => {
    const xs = (Array.isArray(arr) ? arr : []).map((x: Row) => String(x?.text ?? x?.title ?? x ?? '').trim()).filter(Boolean);
    return xs.length ? `### ${label}\n${xs.map((x) => `- ${x}`).join('\n')}` : '';
  };
  const chapters = (Array.isArray(p.chapter_summaries) ? p.chapter_summaries : []).map((c: Row) => `- ${c.title ?? ''}: ${c.description ?? ''}`).join('\n');
  const summary = [String(p.summary ?? '').trim(), chapters && `### Chapters\n${chapters}`, bullets('Action items', p.action_items), bullets('Key questions', p.key_questions), bullets('Topics', p.topics)].filter(Boolean).join('\n\n');
  const toIso = (v: unknown) => {
    if (v == null) return nowIso();
    const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(String(v));
    return Number.isFinite(d.getTime()) ? d.toISOString() : nowIso();
  };
  return {
    extId: `readai:${id}`, provider: 'read_ai',
    title: String(p.title ?? 'Untitled meeting').trim(),
    ownerEmail: p.owner?.email ? String(p.owner.email).toLowerCase() : null,
    at: toIso(p.start_time ?? p.start_time_ms),
    people: ((p.participants ?? []) as Row[]).map((x) => ({ name: x?.name ?? null, email: x?.email ? String(x.email).toLowerCase() : null })),
    summary, transcript: lines.join('\n'), url: p.report_url ?? null,
  };
}

async function webhook(token: string, req: Request) {
  const { data: hook } = await svc.from('delivery_notetaker_hooks').select('email').eq('token_hash', await sha(token)).maybeSingle();
  if (!hook) return reply({ error: 'Unknown webhook address' }, 404);
  const email = String(hook.email);
  const payload = await req.json().catch(() => null) as Row | null;
  if (!payload || typeof payload !== 'object') return reply({ error: 'Expected a JSON body' }, 400);
  const note = readAiNote(payload);
  if (!note) {
    // Read AI's "test" delivery has no meeting in it: the address works, nothing to store.
    await setConn(email, { notetaker_provider: 'read_ai', notetaker_status: 'connected', notetaker_last_error: null, notetaker_last_sync_at: nowIso() });
    return reply({ ok: true, stored: false, reason: 'No meeting in this delivery' });
  }
  // The address belongs to one person; a meeting owned by someone else is still filed under the address owner.
  note.ownerEmail = email;
  try {
    const res = await attach(note, email);
    const { data: cur } = await svc.from('delivery_user_connections').select('notetaker_stats').eq('email', email).maybeSingle();
    const s = { attached: 0, updated: 0, unmatched: 0, ...(cur?.notetaker_stats ?? {}) } as Row;
    if (res.project) { if (res.created) s.attached++; else s.updated++; } else { s.unmatched++; s.unmatchedExamples = [`${note.title} (${res.why})`, ...((s.unmatchedExamples ?? []) as string[])].slice(0, 5); }
    s.at = nowIso();
    await setConn(email, {
      notetaker_provider: 'read_ai', notetaker_status: 'connected', notetaker_last_error: null, notetaker_last_sync_at: nowIso(), notetaker_stats: s,
      ...(res.project ? { notetaker_last_note_at: note.at } : {}),
    });
    await alertFailure(email, 'read_ai', '');
    return reply({ ok: true, stored: !!res.project, project: res.project, reason: res.project ? undefined : res.why });
  } catch (e) {
    const msg = String((e as Error).message ?? e).slice(0, 300);
    await setConn(email, { notetaker_status: 'error', notetaker_last_error: msg });
    await alertFailure(email, 'read_ai', msg);
    return reply({ error: msg }, 500);
  }
}

// ── Actions ─────────────────────────────────────────────────────────────
async function connect(email: string, body: Row) {
  if (body.provider === 'granola') {
    const key = String(body.apiKey ?? '').trim();
    if (key.length < 12 || /\s/.test(key)) throw new UserError('Paste the whole Granola API key (it starts with grn_).');
    try {
      await granola(key, '/notes?page_size=1');
    } catch (e) {
      if (e instanceof GranolaAuthError) throw new UserError(e.message);
      throw e;
    }
    const { error } = await svc.rpc('delivery_notetaker_secret_set', { p_email: email, p_secret: key });
    if (error) throw new Error(error.message);
    await svc.from('delivery_notetaker_hooks').delete().eq('email', email);
    await setConn(email, {
      notetaker_provider: 'granola', notetaker_status: 'connected', notetaker_key_hint: `…${key.slice(-4)}`,
      notetaker_connected_at: nowIso(), notetaker_last_error: null, notetaker_last_sync_at: null, notetaker_stats: {},
    });
    const first = await syncGranola({ email, notetaker_last_sync_at: null });
    return { ok: true, provider: 'granola', first };
  }
  if (body.provider === 'read_ai') {
    const token = [...crypto.getRandomValues(new Uint8Array(24))].map((x) => x.toString(16).padStart(2, '0')).join('');
    await svc.from('delivery_notetaker_hooks').delete().eq('email', email);
    const { error } = await svc.from('delivery_notetaker_hooks').insert({ token_hash: await sha(token), email });
    if (error) throw new Error(error.message);
    await svc.rpc('delivery_notetaker_secret_clear', { p_email: email });
    await setConn(email, {
      notetaker_provider: 'read_ai', notetaker_status: 'waiting', notetaker_key_hint: null,
      notetaker_connected_at: nowIso(), notetaker_last_error: null, notetaker_last_sync_at: null, notetaker_stats: {},
    });
    // Shown once. Asking again issues a new address and retires this one.
    return { ok: true, provider: 'read_ai', webhookUrl: `${SUPABASE_URL}/functions/v1/delivery-notetaker?hook=${token}` };
  }
  throw new UserError('Choose Granola or Read AI.');
}

async function disconnect(email: string) {
  await svc.rpc('delivery_notetaker_secret_clear', { p_email: email });
  await svc.from('delivery_notetaker_hooks').delete().eq('email', email);
  await setConn(email, { notetaker_provider: null, notetaker_status: 'none', notetaker_key_hint: null, notetaker_last_error: null });
  await alertFailure(email, 'granola', '');
  return { ok: true };
}

async function sync(only: string | null) {
  let q = svc.from('delivery_user_connections').select('*').eq('notetaker_provider', 'granola').in('notetaker_status', ['connected', 'error']);
  if (only) q = q.eq('email', only);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const out: Row[] = [];
  for (const c of (data ?? []) as Row[]) {
    if (timeLeft() < 25_000) { out.push({ email: c.email, skipped: 'out of time — next hour' }); continue; }
    out.push(await syncGranola(c));
  }
  return { ok: true, people: out };
}

// @ts-expect-error Deno runtime
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);
  started = Date.now();
  try {
    const hook = new URL(req.url).searchParams.get('hook');
    if (hook) return await webhook(hook, req);
    const who = await caller(req);
    if (!who.cron && !who.email) return reply({ error: 'Not authorised' }, 401);
    const body = await req.json().catch(() => ({})) as Row;
    if (body.action === 'sync') return reply(await sync(who.cron ? null : who.email));
    if (who.cron) return reply({ error: 'Unknown action' }, 400);
    if (body.action === 'connect') return reply(await connect(who.email!, body));
    if (body.action === 'disconnect') return reply(await disconnect(who.email!));
    return reply({ error: 'Unknown action' }, 400);
  } catch (e) {
    return reply({ error: String((e as Error).message ?? e) }, e instanceof UserError ? 400 : 500);
  }
});
