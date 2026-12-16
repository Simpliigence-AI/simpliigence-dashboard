/**
 * code-dive-notify — emails the person a "Deep Dive from code" is waiting for.
 *
 * Called by the ADLC worker after every step (and once at its start, to catch up). It reads the
 * deep dive's current state and sends at most one email per state and version:
 *   ba_gate        -> the BA: decide the incident (readiness verdict included)
 *   scope          -> the architect / tech lead: name what the incident touches
 *   architect_gate -> the architect / tech lead: decide the fix approach
 *   developer      -> the developer (BA and architect copied): handed over (labelled when the
 *                     architect approved an imported analysis, which the engine never saw)
 *   rejected       -> the BA, the architect and the person who started it
 *   error          -> the person who started it and the BA: a step failed
 * A deep dive started from Deep Dive Analysis (source 'org') moves through the same states without
 * the worker: the cockpit calls this after each change, and the worker calls it for those deep
 * dives every minute. Its emails show the org analysis instead of the engine's readiness or design.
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
// Not DASHBOARD_URL: other functions set that to one of their own pages.
const APP_URL = env('CODE_DIVE_APP_URL') || 'https://simpliigence-ai.github.io/simpliigence-dashboard';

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
  if (d.source === 'org') {
    switch (d.stage) {
      case 'ba_gate': return { key: `ba_gate:v${d.version}:org`, to: uniq([d.ba_email]), cc: [],
        what: 'Your BA decision is needed',
        ask: 'The Deep Dive Analysis of the client\'s org is below. On the ticket you can approve, add or change context (this runs the org analysis again), or reject. Decisions are recorded in the cockpit.' };
      case 'scope': return { key: `scope:v${d.version}`, to: uniq([d.architect_email]), cc: [],
        what: 'The BA approved: take the org analysis or name the scope',
        ask: 'Use the org analysis the BA approved as the design, or name what the incident touches and run the org analysis again.' };
      case 'architect_gate': return { key: `architect_gate:v${d.version}:org`, to: uniq([d.architect_email]), cc: [],
        what: 'Your architect / tech lead decision is needed',
        ask: 'The Deep Dive Analysis of the client\'s org is the design. Approve, add or change context (this runs the org analysis again), or reject.' };
      case 'developer': return { key: `developer:v${d.version}`, to: uniq([d.developer_email ?? d.architect_email]),
        cc: uniq([d.ba_email, d.architect_email]).filter((e) => e !== (d.developer_email ?? '').toLowerCase()),
        what: 'Approved by the BA and the architect / tech lead: handed to you',
        ask: 'Approved on the Deep Dive Analysis of the client\'s org, recorded in the cockpit. The fix approach is on the ticket.' };
      case 'rejected': break;
      default: return null;
    }
  }
  switch (d.stage) {
    case 'ba_gate': return { key: `ba_gate:v${d.version}:full`, to: uniq([d.ba_email]), cc: [],
      what: 'Your BA decision is needed',
      ask: 'The readiness analysis is below. On the ticket you can answer each blocking issue and rerun, approve, change the context or reject.' };
    case 'scope': return { key: `scope:v${d.version}`, to: uniq([d.architect_email]), cc: [],
      what: 'The BA approved: name the scope for the analysis',
      ask: 'Name the objects, fields, classes or screens the incident touches, then run the analysis.' };
    case 'architect_gate': return { key: `architect_gate:v${d.version}:full`, to: uniq([d.architect_email]), cc: [],
      what: 'Your architect / tech lead decision is needed',
      ask: d.imported_analysis_id
        ? 'An existing analysis was taken as the design (not rerun). Approve, add or change context (this runs the engine), or reject.'
        : 'The impact, investigation and design are ready. Approve, add or change context, or reject.' };
    case 'developer': return { key: `developer:v${d.version}`, to: uniq([d.developer_email ?? d.architect_email]),
      cc: uniq([d.ba_email, d.architect_email]).filter((e) => e !== (d.developer_email ?? '').toLowerCase()),
      what: d.imported_analysis_id
        ? 'Approved on an imported analysis by the BA and the architect / tech lead: handed to you'
        : 'Approved by the BA and the architect / tech lead: handed to you',
      ask: d.imported_analysis_id
        ? `The architect / tech lead approved an existing analysis${d.imported_run_id ? ` (run ${esc(String(d.imported_run_id).slice(0, 8))})` : ''} without rerunning it. The approval is recorded in the cockpit only. The fix approach is on the ticket.`
        : 'The approved fix approach is on the ticket.' };
    case 'rejected': return { key: `rejected:v${d.version}`, to: uniq([d.ba_email, d.architect_email, d.created_by]), cc: [],
      what: 'The deep dive was rejected', ask: 'The reason is in the ticket\'s deep dive history.' };
    default: return null;
  }
}

interface Issue { kind: string; issue: string; evidence?: string; question?: string }
interface Report {
  ready?: boolean; blocking?: Issue[];
  assessment?: { summary?: string; ambiguities?: string[]; missing_decisions?: string[];
    acceptance_criteria_gaps?: string[]; questions?: string[]; definition_of_ready_score?: number | null };
}
const KIND: Record<string, string> = {
  ambiguity: 'Ambiguity', missing_decision: 'Missing decision', acceptance_criteria_gap: 'Acceptance criteria gap',
};

/** The readiness analysis as email HTML: every blocking issue with its evidence and question. */
function readinessHtml(r: Report | null, text: string): string {
  if (!r) return text ? `<pre style="white-space:pre-wrap;font-family:Consolas,monospace;font-size:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px">${esc(text)}</pre>` : '';
  const a = r.assessment ?? {};
  const blocking = r.blocking ?? [];
  const rows = blocking.map((b, i) => `
    <tr><td style="vertical-align:top;padding:10px 8px;border-top:1px solid #e2e8f0;font-weight:700;color:#b45309">${i + 1}</td>
    <td style="padding:10px 8px;border-top:1px solid #e2e8f0">
      <div style="font-size:11px;font-weight:700;color:#b45309;text-transform:uppercase;letter-spacing:.03em">${esc(KIND[b.kind] ?? b.kind)}</div>
      <div style="margin:3px 0">${esc(b.issue)}</div>
      <div style="font-size:12px;color:#64748b">${b.evidence === 'absent' ? 'Not stated in the ticket.' : b.evidence ? `From the ticket: “${esc(b.evidence)}”` : ''}</div>
      ${b.question ? `<div style="margin-top:6px;padding:6px 8px;background:#fffbeb;border-left:3px solid #f59e0b"><b>Question:</b> ${esc(b.question)}</div>` : ''}
    </td></tr>`).join('');
  const shown = new Set(blocking.map((b) => b.issue.trim()));
  const list = (title: string, all?: string[]) => { const xs = (all ?? []).filter((x) => !shown.has(x.trim())); return xs.length
    ? `<p style="margin:14px 0 4px;font-weight:700">${title}</p><ul style="margin:0;padding-left:18px">${xs.map((x) => `<li style="margin:2px 0">${esc(x)}</li>`).join('')}</ul>` : ''; };
  const score = a.definition_of_ready_score;
  return `
    <p style="margin:10px 0"><span style="display:inline-block;padding:3px 10px;border-radius:999px;font-weight:700;font-size:12px;${r.ready ? 'background:#dcfce7;color:#166534' : 'background:#fef3c7;color:#92400e'}">${r.ready ? 'READY' : 'NOT READY'}</span>
      <span style="color:#475569;font-size:13px">&nbsp;${blocking.length} blocking issue${blocking.length === 1 ? '' : 's'}${score != null ? ` · score ${score}/100` : ''}</span></p>
    ${a.summary ? `<p style="margin:8px 0"><b>Summary:</b> ${esc(a.summary)}</p>` : ''}
    ${blocking.length ? `<p style="margin:14px 0 4px;font-weight:700">Blocking issues: answer these to make the incident ready</p>
      <table style="border-collapse:collapse;width:100%;font-size:13px">${rows}</table>` : '<p>No blocking issues.</p>'}
    ${list('Other ambiguities', a.ambiguities)}${list('Other missing decisions', a.missing_decisions)}
    ${list('Acceptance criteria gaps', a.acceptance_criteria_gaps)}`;
}

/** A design or hand-off write-up (markdown) as simple email HTML. */
function mdHtml(md: string): string {
  const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const out: string[] = []; let inList = false;
  for (const line of md.split('\n')) {
    const h = line.match(/^(#{1,4})\s+(.*)/); const li = line.match(/^\s*[-*]\s+(.*)/);
    if (!li && inList) { out.push('</ul>'); inList = false; }
    if (h) out.push(`<p style="margin:14px 0 4px;font-weight:700;font-size:${h[1].length <= 2 ? 15 : 14}px">${inline(h[2])}</p>`);
    else if (li) { if (!inList) { out.push('<ul style="margin:0;padding-left:18px">'); inList = true; } out.push(`<li>${inline(li[1])}</li>`); }
    else if (line.trim()) out.push(`<p style="margin:4px 0">${inline(line)}</p>`);
  }
  if (inList) out.push('</ul>');
  return out.join('\n');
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
    let detail = '';
    if (d.source === 'org' && ['ba_gate', 'architect_gate', 'developer'].includes(d.stage) && d.result_md) {
      detail = mdHtml(d.result_md);
    } else if (d.stage === 'ba_gate') {
      const { data: ev } = await db.from('ticket_code_dive_events').select('body_md, data')
        .eq('dive_id', dive_id).eq('kind', 'readiness').order('created_at', { ascending: false }).limit(1);
      detail = readinessHtml((ev?.[0]?.data?.report as Report) ?? null, ev?.[0]?.body_md ?? '');
    } else if (['architect_gate', 'developer'].includes(d.stage) && d.result_md) {
      detail = mdHtml(d.result_md);
    }
    const link = `${APP_URL}/concierge?ticket=${encodeURIComponent(d.ticket_id)}`;
    const button = `<p style="margin:18px 0"><a href="${link}" style="display:inline-block;padding:10px 16px;background:#6d28d9;color:#fff;text-decoration:none;font-weight:600;border-radius:8px;font-size:13px">Open ticket #${esc(t?.ticket_number)} to decide →</a></p>`;
    const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1a1f2b;max-width:720px">
      <p style="font-size:16px;margin:0 0 4px"><b>${esc(p.what)}</b></p>
      <p style="margin:0 0 8px;color:#475569">Ticket #${esc(t?.ticket_number)} · ${esc(t?.account)} · ${esc(t?.subject)}</p>
      <p>${p.ask}</p>
      ${detail ? button + detail : ''}
      ${button}
      <p style="color:#6b7280;font-size:12px;border-top:1px solid #e2e8f0;padding-top:10px">Sent by the Delivery Cockpit because you are named on this deep dive. Decisions are made on the ticket, by the person assigned to each gate.</p></div>`;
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
