/**
 * Supabase Edge Function: match-resumes
 *
 * AI re-rank for "Find matching resumes" on a requisition. The browser has
 * already scored the whole database for free (src/lib/resumeMatch.ts) and sends
 * its top candidates here; Claude Haiku reads them against the full JD, location,
 * work mode and budget and returns a fit score and a one-line reason for each.
 *
 * Cost: one Haiku call with ~30 slim profiles, roughly 1–2 cents.
 *
 * Request:  { scope: 'india' | 'us', requisitionId: string, candidateIds: string[], context?: string }  (max 30 ids)
 *           context = the recruiter's own note ("only strong REST and SOAP integration"); weighed above the JD.
 * Response: { ok: true, ranked: [{ id, fit, reason }] }  |  { error, detail? }
 */

// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference lib="deno.ns" />

// @ts-expect-error Deno runtime
const env = (name: string) => Deno.env.get(name);

// @ts-expect-error esm.sh
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const ANTHROPIC_API_KEY = env('ANTHROPIC_API_KEY');
const SUPABASE_URL = env('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = env('SUPABASE_SERVICE_ROLE_KEY')!;
const MODEL = 'claude-haiku-4-5';
const MAX_IDS = 30;
const MARGIN = 0.3;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Content-Type': 'application/json',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });

const SYSTEM = `You are a senior technical recruiter at an IT consulting firm. You get one job requisition and a list of candidate profiles that a keyword pre-filter already picked. Judge how well each candidate fits THIS role, the way a hiring manager would.

If the recruiter gives context, it is the hiring manager's must-have: weigh it ABOVE everything else. A candidate with no evidence of it in skills, title or summary scores under 40 whatever else they have, and the reason says what is missing. Judge it on evidence, not keywords: "strong REST and SOAP integration" means integration work actually described, not only the word REST in a skills list.

Then weigh, in order:
1. Core skills and platform depth the JD actually requires (not just keyword overlap; a Salesforce admin is not a Salesforce architect).
2. Role level and seniority versus the JD (title, years, scope of past work).
3. Location and work mode: same city is best for onsite or hybrid; same country is fine for remote. A candidate in another country is a poor fit unless the role is remote across countries.
4. Budget: when both the approved cost and the candidate's expected pay are known and the candidate is clearly above, lower the fit and say so. Unknown pay is neutral.

Return ONLY JSON, no markdown:
{"ranked":[{"id":"<candidate id>","fit":<0-100>,"reason":"<max 18 words: the main reason, and the main gap if any>"}]}
Include every candidate id you were given, best fit first. Be decisive: spread scores out, do not give everyone 70-80.`;

// @ts-expect-error Deno
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  try {
    if (!ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY secret is not set');
    const body = await req.json() as { scope?: string; requisitionId?: string; candidateIds?: string[]; context?: string };
    const recruiterContext = typeof body.context === 'string' ? body.context.trim().slice(0, 600) : '';
    const scope = body.scope === 'us' ? 'us' : body.scope === 'india' ? 'india' : null;
    const ids = Array.isArray(body.candidateIds) ? body.candidateIds.filter((s) => typeof s === 'string').slice(0, MAX_IDS) : [];
    if (!scope || !body.requisitionId || !ids.length) return json({ error: 'scope, requisitionId and candidateIds are required' }, 400);

    const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const reqQ = scope === 'india'
      ? sb.from('india_staffing_requisitions').select('id, title, job_description, location, work_mode, budget_per_hour_usd').eq('id', body.requisitionId).maybeSingle()
      : sb.from('us_staffing_requisitions').select('id, role, job_description, notes, location, work_mode, budget_per_hour_usd').eq('id', body.requisitionId).maybeSingle();
    const [{ data: r, error: rErr }, { data: cands, error: cErr }] = await Promise.all([
      reqQ,
      sb.from('india_staffing_candidates')
        .select('id, experience, years_of_experience, location, skills, profile_summary, expected_salary, notice_period_days, current_employer')
        .in('id', ids),
    ]);
    if (rErr || !r) return json({ error: 'Requisition not found', detail: rErr?.message }, 404);
    if (cErr) return json({ error: 'Candidate read failed', detail: cErr.message }, 500);

    // deno-lint-ignore no-explicit-any
    const rr = r as any;
    const budget = Number(rr.budget_per_hour_usd);
    const role = {
      title: rr.title ?? rr.role,
      country: scope === 'india' ? 'India' : 'United States',
      location: rr.location || '(not set)',
      work_mode: rr.work_mode || '(not set)',
      client_budget_usd_per_hour: budget > 0 ? budget : null,
      approved_candidate_cost_usd_per_hour: budget > 0 ? Math.round(budget * (1 - MARGIN) * 100) / 100 : null,
      approved_candidate_cost_inr_per_month: budget > 0 && scope === 'india' ? Math.round(budget * (1 - MARGIN) * 93 * 160) : null,
      job_description: String(rr.job_description || rr.notes || '').slice(0, 9000) || '(no JD — judge on the title)',
    };
    // Names, emails and phones are never sent.
    // deno-lint-ignore no-explicit-any
    const slim = (cands || []).map((c: any) => ({
      id: c.id,
      title: c.experience || undefined,
      years: c.years_of_experience ?? undefined,
      location: c.location || undefined,
      current_employer: c.current_employer || undefined,
      expected_pay: c.expected_salary || undefined,
      notice_days: c.notice_period_days ?? undefined,
      skills: Array.isArray(c.skills) ? c.skills.slice(0, 30) : [],
      summary: String(c.profile_summary || '').slice(0, recruiterContext ? 1100 : 700) || undefined,
    }));

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 3000,
        temperature: 0,
        system: SYSTEM,
        messages: [{ role: 'user', content: `${recruiterContext ? `Recruiter context (must-have, weigh above the JD): ${recruiterContext}\n\n` : ''}Requisition:\n${JSON.stringify(role)}\n\nCandidates (${slim.length}):\n${JSON.stringify(slim)}` }],
      }),
    });
    if (!res.ok) return json({ error: 'Claude API failed', detail: (await res.text()).slice(0, 400) }, 502);
    const out = await res.json() as { content?: Array<{ type: string; text?: string }>; usage?: { input_tokens: number; output_tokens: number } };
    const text = (out.content?.find((b) => b.type === 'text')?.text || '').trim()
      .replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    let parsed: { ranked?: Array<{ id: string; fit: number; reason: string }> };
    try { parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); }
    catch { return json({ error: 'Claude returned non-JSON', detail: text.slice(0, 300) }, 502); }

    const allowed = new Set(ids);
    const ranked = (parsed.ranked || [])
      .filter((x) => x && allowed.has(x.id))
      .map((x) => ({ id: x.id, fit: Math.max(0, Math.min(100, Math.round(Number(x.fit) || 0))), reason: String(x.reason || '').slice(0, 200) }));
    const u = out.usage;
    const costUsd = u ? (u.input_tokens * 1 + u.output_tokens * 5) / 1e6 : null;
    return json({ ok: true, ranked, model: MODEL, costUsd });
  } catch (e) {
    console.error('[match-resumes]', (e as Error).message);
    return json({ error: (e as Error).message || String(e) }, 500);
  }
});
