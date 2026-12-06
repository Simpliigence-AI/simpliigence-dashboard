/**
 * code-dive-notify — emails the person a "Deep Dive from code" is waiting for.
 *
 * Called by the ADLC worker after every step (and once at its start, to catch up). It reads the
 * deep dive's current state and sends at most one email per state and version:
 *   ba_gate        -> the BA: decide the incident (readiness verdict included)
 *   scope          -> the architect / tech lead: name what the incident touches
 *   architect_gate -> the architect / tech lead: decide the fix approach
 *   developer      -> the developer (BA and architect copied): handed over
 *   rejected       -> the BA, the architect and the person who started it
 *   error          -> the person who started it and the BA: a step failed
 * Each email sent is recorded in ticket_code_dive_events (kind 'report', data.notification), which
 * is also how repeats are prevented.
 *
 * Auth: deployed with verify_jwt off (the worker may hold a new-style secret key, which is not a
 * JWT). The caller proves access by reading the deep dive with its own key; only a key that can
 * read ticket_code_dives (service level or an authorized user) gets an email sent.
 *
 * Mail goes out through Microsoft Graph as CODE_DIVE_SENDER, else GRAPH_SENDER_MAILBOX.
 */
import { createClient } from 'npm:@supabase/supabase-js@2';

const env = (n: string) => Deno.env.get(n);
const SUPABASE_URL = env('SUPABASE_URL')!;
const SERVICE_KEY = env('SUPABASE_SERVICE_ROLE_KEY')!;
const SENDER = env('CODE_DIVE_SENDER') || env('GRAPH_SENDER_MAILBOX');
const SENDER_NAME = env('CODE_DIVE_SENDER_NAME') || 'Delivery Cockpit';
const APP_URL = env('DASHBOARD_URL') || 'https://simpliigence-ai.github.io/simpliigence-dashboard';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function graphToken(): Promise<string> {
  const r = await fetch(`https://login.microsoftonline.com/${env('GRAPH_TENANT_ID')}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env('GRAPH_CLIENT_ID')!, client_secret: env('GRAPH_CLIENT_SECRET')!,
      scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
  });
  if (!r.ok) throw new Error(`Graph token failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).access_token;
}

async function sendMail(token: string, to: string[], cc: string[], subject: string, html: string) {
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(SENDER!)}/sendMail`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ saveToSentItems: true, message: {
      subject, body: { contentType: 'HTML', content: html },
      toRecipients: to.map((address) => ({ emailAddress: { address } })),
      ccRecipients: cc.map((address) => ({ emailAddress: { address } })),
      from: { emailAddress: { address: SENDER, name: SENDER_NAME } },
    } }),
  });
  if (!r.ok) throw new Error(`Graph sendMail rejected (${r.status}): ${(await r.text()).slice(0, 200)}`);
}

type Dive = Record<string, any>;

function plan(d: Dive): { key: string; to: string[]; cc: string[]; what: string; ask: string } | null {
  const uniq = (xs: (string | null | undefined)[]) => [...new Set(xs.filter(Boolean).map((x) => x!.toLowerCase()))];
  if (d.error && !d.pending_action) {
    return { key: `error:${d.updated_at}`, to: uniq([d.created_by, d.ba_email]), cc: [],
      what: 'A step of the deep dive failed', ask: `Open the ticket, read the error and press Retry.<br><br><i>${esc(d.error)}</i>` };
  }
  if (d.pending_action) return null; // the worker is still on it
  switch (d.stage) {
    case 'ba_gate': return { key: `ba_gate:v${d.version}`, to: uniq([d.ba_email]), cc: [],
      what: 'Your BA decision is needed',
      ask: `Readiness: <b>${esc(d.readiness_verdict ?? '—')}</b>. Approve, add or change context, or reject.` };
    case 'scope': return { key: `scope:v${d.version}`, to: uniq([d.architect_email]), cc: [],
      what: 'The BA approved: name the scope for the analysis',
      ask: 'Name the objects, fields, classes or screens the incident touches, then run the analysis.' };
    case 'architect_gate': return { key: `architect_gate:v${d.version}`, to: uniq([d.architect_email]), cc: [],
      what: 'Your architect / tech lead decision is needed',
      ask: 'The impact, investigation and design are ready. Approve, add or change context, or reject.' };
    case 'developer': return { key: `developer:v${d.version}`, to: uniq([d.developer_email ?? d.architect_email]),
      cc: uniq([d.ba_email, d.architect_email]).filter((e) => e !== (d.developer_email ?? '').toLowerCase()),
      what: 'Approved by the BA and the architect / tech lead: handed to you',
      ask: 'The approved fix approach is on the ticket.' };
    case 'rejected': return { key: `rejected:v${d.version}`, to: uniq([d.ba_email, d.architect_email, d.created_by]), cc: [],
      what: 'The deep dive was rejected', ask: 'The reason is in the ticket\'s deep dive history.' };
    default: return null;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const { dive_id } = await req.json();
    if (!dive_id) return json({ error: 'dive_id required' }, 400);
    // The caller proves access by reading the deep dive with its own key.
    const callerKey = req.headers.get('apikey') ?? (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!callerKey) return json({ error: 'Not allowed' }, 401);
    const probe = await fetch(`${SUPABASE_URL}/rest/v1/ticket_code_dives?select=id&id=eq.${encodeURIComponent(dive_id)}`,
      { headers: { apikey: callerKey, ...(callerKey.startsWith('sb_') ? {} : { Authorization: `Bearer ${callerKey}` }) } });
    const seen = probe.ok ? await probe.json() : [];
    if (!Array.isArray(seen) || seen.length !== 1) return json({ error: 'Not allowed' }, 403);

    const db = createClient(SUPABASE_URL, SERVICE_KEY);
    const { data: d } = await db.from('ticket_code_dives').select('*').eq('id', dive_id).single();
    if (!d) return json({ error: 'not found' }, 404);
    const p = plan(d);
    if (!p || p.to.length === 0) return json({ sent: false, reason: 'nothing to send now' });
    const { data: prior } = await db.from('ticket_code_dive_events').select('id')
      .eq('dive_id', dive_id).eq('kind', 'report').eq('data->>notification', p.key).limit(1);
    if (prior && prior.length) return json({ sent: false, reason: 'already sent', key: p.key });
    if (!SENDER) throw new Error('No sender: set CODE_DIVE_SENDER or GRAPH_SENDER_MAILBOX');

    const { data: t } = await db.from('tickets').select('ticket_number, subject, account').eq('id', d.ticket_id).single();
    const subject = `#${t?.ticket_number ?? ''} ${p.what}: ${t?.subject ?? ''}`.slice(0, 250);
    const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1a1f2b">
      <p><b>${esc(p.what)}</b></p>
      <p>Ticket #${esc(t?.ticket_number)} · ${esc(t?.account)}<br>${esc(t?.subject)}</p>
      <p>${p.ask}</p>
      <p><a href="${APP_URL}/concierge">Open Concierge</a>, then ticket #${esc(t?.ticket_number)}, section <i>Deep Dive from code</i>.</p>
      <p style="color:#6b7280;font-size:12px">Sent by the Delivery Cockpit because you are named on this deep dive.</p></div>`;
    await sendMail(await graphToken(), p.to, p.cc, subject, html);
    await db.from('ticket_code_dive_events').insert({
      dive_id, version: d.version, kind: 'report', actor_type: 'system', actor: SENDER, role: 'worker',
      body_md: `Email sent to ${p.to.join(', ')}${p.cc.length ? ` (copy: ${p.cc.join(', ')})` : ''}: ${p.what}`,
      data: { notification: p.key, to: p.to, cc: p.cc },
    });
    return json({ sent: true, key: p.key, to: p.to });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
