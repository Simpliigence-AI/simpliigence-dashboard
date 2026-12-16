/**
 * "Find matching resumes" for one requisition, India or Global.
 *
 * The button opens a side panel that ranks the whole candidate database against
 * the role (src/lib/resumeMatch.ts: JD skills, title, location, experience,
 * budget) in the browser, free. Results are split into India / USA / Other tabs.
 * "Re-rank with AI" sends the top 30 of the open tab to the match-resumes edge
 * function (Haiku, ~1–2¢) for a fit score and a one-line reason each.
 *
 * Actions per profile: Shortlist for this role (any profile, India or US req;
 * stored in requisition_shortlist, never moves the person), Add to role (India
 * reqs, unassigned profiles only, same as the old Suggested panel), open resume.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Sparkles, UserPlus, Check, Star, MapPin, Wallet, Briefcase, FileText, Loader2, Search, Wand2, AlertTriangle,
} from 'lucide-react';
import { Drawer } from '../ui';
import { useStaffingStore } from '../../store/useStaffingStore';
import { useAuthStore } from '../../store/useAuthStore';
import { db } from '../../lib/supabaseSync';
import {
  matchResumes, matchContext, skillVocabulary, regionOf, LOCATION_FIT_LABEL, describePools,
  type MatchRequisition, type ResumeMatch, type Region,
} from '../../lib/resumeMatch';
import { formatRate, fromUsdPerHour } from '../../lib/margin';
import type { StaffingCandidate } from '../../types/staffing';

const today = () => new Date().toISOString().slice(0, 10);

// The skill vocabulary is built from ~6k profiles; build it once per candidate list.
let vocabCache: { list: StaffingCandidate[]; vocab: Map<string, string> } | null = null;
function vocabFor(list: StaffingCandidate[]) {
  if (!vocabCache || vocabCache.list !== list) vocabCache = { list, vocab: skillVocabulary(list) };
  return vocabCache.vocab;
}

type Tab = 'india' | 'us' | 'other';
const TAB_LABEL: Record<Tab, string> = { india: 'India', us: 'USA', other: 'Other / unknown' };
const tabOf = (r: Region): Tab => (r === 'india' ? 'india' : r === 'us' ? 'us' : 'other');

interface ButtonProps {
  req: MatchRequisition;
  /** Smaller icon-only trigger for table rows. */
  compact?: boolean;
  className?: string;
}

export function FindMatchingResumesButton({ req, compact, className = '' }: ButtonProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {compact ? (
        <button type="button" onClick={() => setOpen(true)} title="Find matching resumes"
          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-semibold text-white bg-violet-600 hover:bg-violet-700 transition-colors align-middle ${className}`}>
          <Search size={11} /> Match
        </button>
      ) : (
        <button type="button" onClick={() => setOpen(true)}
          className={`inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-violet-600 hover:bg-violet-700 rounded-lg px-3 py-2 shadow-sm ${className}`}>
          <Sparkles size={13} /> Find matching resumes
        </button>
      )}
      <Drawer open={open} onClose={() => setOpen(false)} title={`Matching resumes · ${req.title || 'Untitled role'}`}
        width="max-w-4xl" maximizeKey="matching-resumes">
        {open && <MatchingResumesPanel req={req} />}
      </Drawer>
    </>
  );
}

type AiRank = { fit: number; reason: string };

export function MatchingResumesPanel({ req }: { req: MatchRequisition }) {
  const { candidates, requisitions, candidatesLoaded, updateCandidate } = useStaffingStore();
  const me = useAuthStore((s) => s.currentUser?.email ?? null);
  const [tab, setTab] = useState<Tab>(req.scope === 'us' ? 'us' : 'india');
  const [added, setAdded] = useState<Set<string>>(new Set());
  const [shortlist, setShortlist] = useState<Set<string>>(new Set());
  const [shortlistOnly, setShortlistOnly] = useState(false);
  const [poolOnly, setPoolOnly] = useState(false);
  const [ai, setAi] = useState<Map<string, AiRank>>(new Map());
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNote, setAiNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(25);

  useEffect(() => {
    let live = true;
    db.listShortlist(req.scope, req.id).then((rows) => { if (live) setShortlist(new Set(rows.map((r) => r.candidate_id))); });
    return () => { live = false; };
  }, [req.scope, req.id]);

  const reqTitleById = useMemo(() => new Map(requisitions.map((r) => [r.id, r.title])), [requisitions]);

  const { context, matches } = useMemo(() => {
    const vocab = vocabFor(candidates);
    const ctx = matchContext(req, candidates, vocab);
    return matchResumes(req, candidates, { context: ctx, limit: 300 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidates, req.id, req.title, req.job_description, req.location, req.work_mode, req.budget_per_hour_usd, req.scope]);

  const byTab = useMemo(() => {
    const out: Record<Tab, ResumeMatch[]> = { india: [], us: [], other: [] };
    for (const m of matches) out[tabOf(m.region)].push(m);
    return out;
  }, [matches]);

  const rows = useMemo(() => {
    let list = byTab[tab];
    if (shortlistOnly) {
      // Everyone shortlisted, including people who no longer score into the ranked list.
      const ranked = new Map(matches.map((m) => [m.candidate.id, m]));
      list = candidates.filter((c) => shortlist.has(c.id)).map((c) => ranked.get(c.id) ?? {
        candidate: c, score: 0, region: regionOf(c.location), matchedSkills: [], locationFit: 'unknown' as const,
        budgetFit: 'unknown' as const, expectedUsdPerHour: null, years: c.years_of_experience ?? null, inPool: !c.requisition_id,
      });
    }
    if (poolOnly) list = list.filter((m) => m.inPool);
    if (ai.size) {
      list = [...list].sort((a, b) => {
        const fa = ai.get(a.candidate.id)?.fit; const fb = ai.get(b.candidate.id)?.fit;
        if (fa != null && fb != null) return fb - fa;
        if (fa != null) return -1;
        if (fb != null) return 1;
        return b.score - a.score;
      });
    }
    return list;
  }, [byTab, tab, shortlistOnly, poolOnly, shortlist, matches, ai, candidates]);

  const toggleShortlist = async (m: ResumeMatch) => {
    const id = m.candidate.id;
    const on = shortlist.has(id);
    setShortlist((s) => { const n = new Set(s); if (on) n.delete(id); else n.add(id); return n; });
    const err = on
      ? await db.removeFromShortlist(req.scope, req.id, id)
      : await db.addToShortlist(req.scope, req.id, id, ai.get(id)?.fit ?? m.score, me);
    if (err) {
      setError(`Shortlist not saved: ${err}`);
      setShortlist((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
    }
  };

  const addToRole = (id: string) => {
    updateCandidate(id, { requisition_id: req.id, stage: 'Submitted', submit_date: today() });
    setAdded((s) => new Set(s).add(id));
  };

  const openResume = async (c: StaffingCandidate) => {
    if (!c.resume_url) return;
    const w = window.open('about:blank', '_blank'); // opened before the await so pop-up blockers allow it
    const url = await db.signedResumeUrl(c.resume_url, 300);
    if (url && w) w.location.href = url; else w?.close();
  };

  const runAi = async () => {
    const top = rows.slice(0, 30).map((m) => m.candidate.id);
    if (!top.length) return;
    setAiBusy(true); setError(null);
    const res = await db.aiRankResumes(req.scope, req.id, top);
    setAiBusy(false);
    if (!res.ok) { setError(`AI re-rank failed: ${res.error}`); return; }
    setAi((prev) => { const n = new Map(prev); for (const r of res.ranked) n.set(r.id, { fit: r.fit, reason: r.reason }); return n; });
    setAiNote(`AI re-ranked the top ${top.length} in ${TAB_LABEL[tab]}${res.costUsd != null ? ` · cost $${res.costUsd.toFixed(3)}` : ''}`);
  };

  const approved = context.approvedUsdPerHour;
  const approvedLabel = approved == null ? null
    : req.scope === 'india'
      ? formatRate(fromUsdPerHour(approved, 'inr_month'), 'inr_month')
      : `$${approved.toFixed(2)}/hr`;

  if (!candidatesLoaded && candidates.length === 0) {
    return <div className="flex items-center gap-2 text-sm text-muted py-10 justify-center"><Loader2 size={16} className="animate-spin" /> Loading the candidate database…</div>;
  }

  return (
    <div className="space-y-4">
      {/* What we matched on */}
      <section className="rounded-lg border border-line bg-surface-2/40 p-3 space-y-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
          <span className="inline-flex items-center gap-1"><MapPin size={12} />
            {req.location?.trim() || (req.scope === 'us' ? 'USA' : 'India')}{req.work_mode ? ` · ${req.work_mode}` : ''}
          </span>
          <span className="inline-flex items-center gap-1"><Wallet size={12} />
            {approvedLabel ? <>Approved cost <strong className="text-ink/80">{approvedLabel}</strong> (budget less 30%)</> : 'No budget set'}
          </span>
          <span className="inline-flex items-center gap-1"><Briefcase size={12} />
            {context.minYears != null ? `${context.minYears}+ yrs in JD` : 'No years in JD'}
          </span>
          {context.pools.length > 0 && <span>{describePools(context.pools)} pool</span>}
        </div>
        {context.jdSkills.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {context.jdSkills.slice(0, 14).map((s) => (
              <span key={s} className="text-[10px] font-medium text-violet-800 bg-violet-50 border border-violet-200 rounded-full px-1.5 py-0.5">{s}</span>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-amber-700 flex items-center gap-1"><AlertTriangle size={12} />
            {req.job_description?.trim() ? 'Few skills recognised in the JD; matching leans on the title.' : 'No JD yet: matching uses the title only. Generate the JD for better matches.'}
          </p>
        )}
        {req.scope === 'us' && (!req.location?.trim() || !req.budget_per_hour_usd) && (
          <p className="text-[11px] text-muted">Add a location and budget on the requisition to rank on them too.</p>
        )}
      </section>

      {/* Tabs + tools */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-lg border border-line p-0.5 bg-surface">
          {(['india', 'us', 'other'] as Tab[]).map((t) => (
            <button key={t} type="button" onClick={() => { setTab(t); setShortlistOnly(false); setShown(25); }}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md ${tab === t && !shortlistOnly ? 'bg-primary text-white' : 'text-muted hover:text-ink'}`}>
              {TAB_LABEL[t]} <span className="opacity-75">{byTab[t].length}</span>
            </button>
          ))}
          <button type="button" onClick={() => setShortlistOnly((v) => !v)}
            className={`px-3 py-1.5 text-xs font-semibold rounded-md inline-flex items-center gap-1 ${shortlistOnly ? 'bg-amber-500 text-white' : 'text-muted hover:text-ink'}`}>
            <Star size={11} /> Shortlisted {shortlist.size}
          </button>
        </div>
        <label className="inline-flex items-center gap-1.5 text-xs text-muted cursor-pointer">
          <input type="checkbox" checked={poolOnly} onChange={(e) => setPoolOnly(e.target.checked)} /> Unassigned only
        </label>
        <span className="flex-1" />
        <button type="button" onClick={runAi} disabled={aiBusy || rows.length === 0}
          title="Claude reads the top 30 in this list against the full JD, location and budget (about 1–2 cents)"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-700 border border-violet-300 hover:bg-violet-50 rounded-lg px-3 py-1.5 disabled:opacity-50">
          {aiBusy ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />} Re-rank top 30 with AI
        </button>
      </div>
      {aiNote && <p className="text-[11px] text-violet-700 -mt-2">{aiNote}</p>}
      {error && <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-md px-2 py-1.5">{error}</p>}

      {/* Results */}
      {rows.length === 0 ? (
        <p className="text-sm text-muted py-8 text-center">
          {shortlistOnly ? 'Nobody shortlisted for this role yet.' : `No matching profiles in ${TAB_LABEL[tab]}.`}
        </p>
      ) : (
        <ul className="divide-y divide-line/60 border border-line/60 rounded-lg bg-surface">
          {rows.slice(0, shown).map((m) => {
            const c = m.candidate;
            const r = ai.get(c.id);
            const score = r?.fit ?? m.score;
            const where = c.requisition_id ? reqTitleById.get(c.requisition_id) : null;
            const isShort = shortlist.has(c.id);
            const isAdded = added.has(c.id);
            const ring = score >= 70 ? 'text-emerald-700 border-emerald-300 bg-emerald-50'
              : score >= 50 ? 'text-amber-700 border-amber-300 bg-amber-50' : 'text-muted border-line bg-surface-2';
            return (
              <li key={c.id} className="p-3 flex items-start gap-3">
                <div className={`flex-shrink-0 w-11 h-11 rounded-full border-2 flex flex-col items-center justify-center ${ring}`}
                  title={r ? `AI fit ${r.fit}% (keyword score ${m.score}%)` : 'Keyword match score'}>
                  <span className="text-sm font-extrabold leading-none">{score}</span>
                  <span className="text-[8px] font-bold uppercase">{r ? 'AI' : '%'}</span>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2 flex-wrap">
                    <Link to={`/candidates?q=${encodeURIComponent(c.email || c.name)}`}
                      className="text-sm font-semibold text-ink hover:text-primary hover:underline truncate">
                      {c.name || 'Unnamed profile'}
                    </Link>
                    {c.experience && <span className="text-xs text-muted truncate max-w-[16rem]">{c.experience}</span>}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted">
                    <span className={m.locationFit === 'same_city' || m.locationFit === 'remote_ok' ? 'text-emerald-700' : m.locationFit === 'elsewhere' ? 'text-rose-600' : ''}>
                      <MapPin size={10} className="inline -mt-0.5" /> {c.location || 'No location'} · {LOCATION_FIT_LABEL[m.locationFit]}
                    </span>
                    {m.years != null && (
                      <span className={context.minYears != null && m.years < context.minYears - 2 ? 'text-rose-600' : ''}>{m.years} yrs</span>
                    )}
                    {m.budgetFit !== 'unknown' && (
                      <span className={m.budgetFit === 'within' ? 'text-emerald-700' : 'text-rose-600 font-semibold'}>
                        <Wallet size={10} className="inline -mt-0.5" /> {c.expected_salary} · {m.budgetFit === 'within' ? 'within budget' : 'over budget'}
                      </span>
                    )}
                    {m.budgetFit === 'unknown' && c.expected_salary && <span>Expects {c.expected_salary}</span>}
                    <span>{m.inPool ? 'Unassigned' : <>On: {where || 'another role'}{c.stage ? ` (${c.stage})` : ''}</>}</span>
                  </div>
                  {m.matchedSkills.length > 0 && (
                    <div className="mt-1 flex items-center gap-1 flex-wrap">
                      {m.matchedSkills.map((s) => (
                        <span key={s} className="text-[10px] font-medium text-ink/75 bg-surface-2 border border-line rounded-full px-1.5 py-0.5">{s}</span>
                      ))}
                    </div>
                  )}
                  {r?.reason && <p className="mt-1 text-[11px] text-violet-800 italic">{r.reason}</p>}
                </div>
                <div className="flex-shrink-0 flex flex-col items-end gap-1.5">
                  <button type="button" onClick={() => toggleShortlist(m)}
                    className={`inline-flex items-center gap-1 text-xs font-semibold rounded-md px-2 py-1 border ${isShort ? 'text-amber-700 border-amber-300 bg-amber-50' : 'text-muted border-line hover:text-ink'}`}>
                    <Star size={12} className={isShort ? 'fill-amber-400 text-amber-500' : ''} /> {isShort ? 'Shortlisted' : 'Shortlist'}
                  </button>
                  {req.scope === 'india' && m.inPool && (isAdded ? (
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700"><Check size={13} /> Added</span>
                  ) : (
                    <button type="button" onClick={() => addToRole(c.id)}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-primary border border-primary/40 hover:bg-primary/10 rounded-md px-2 py-1">
                      <UserPlus size={12} /> Add to role
                    </button>
                  ))}
                  {c.resume_url && (
                    <button type="button" onClick={() => openResume(c)} className="inline-flex items-center gap-1 text-[11px] text-muted hover:text-primary">
                      <FileText size={11} /> Resume
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {rows.length > shown && (
        <button type="button" onClick={() => setShown((n) => n + 25)} className="w-full text-xs font-semibold text-primary hover:underline py-1">
          Show 25 more ({rows.length - shown} left)
        </button>
      )}
      <p className="text-[11px] text-muted">
        Ranked on JD skills, role title, location, experience and budget across the whole database. Shortlisting never moves a person off the role they are on.
      </p>
    </div>
  );
}

/** The button for an India requisition, by id: reads title, JD, location and budget from the staffing store. */
export function IndiaMatchingResumesButton({ requisitionId, compact, className }: { requisitionId: string; compact?: boolean; className?: string }) {
  const r = useStaffingStore((s) => s.requisitions.find((x) => x.id === requisitionId));
  if (!r) return null;
  const req: MatchRequisition = {
    id: r.id, scope: 'india', title: r.title, job_description: r.job_description ?? null,
    location: r.location ?? null, work_mode: r.work_mode || null, budget_per_hour_usd: r.budget_per_hour_usd ?? null,
  };
  return <FindMatchingResumesButton req={req} compact={compact} className={className} />;
}
