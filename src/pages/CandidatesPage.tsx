/**
 * Candidates — bulk CRUD for india_staffing_candidates.
 *
 * Each row now supports:
 *   - LinkedIn URL
 *   - Resume/CV upload to Supabase Storage (bucket: candidate-resumes)
 *   - Auto-parse the resume via the parse-resume edge function — extracts
 *     skills and a profile summary using Claude.
 *
 * Persists via useStaffingStore.{addCandidate, updateCandidate, removeCandidate},
 * which already write to Supabase via db.upsertIndiaCandidate / deleteIndiaCandidate.
 */
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Users as UsersIcon, LayoutGrid, Table as TableIcon, MapPin, Search, Clock } from 'lucide-react';
import { Plus, Trash2, Save, X, Upload, Sparkles, FileText, ExternalLink, ChevronDown, ChevronRight, Linkedin, UploadCloud, CheckCircle, AlertCircle, Loader2, UserPlus, IndianRupee, PhoneOutgoing, PhoneCall } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader } from '../components/shared/PageHeader';
import { SKILL_POOLS, poolsForCandidate } from '../lib/skillPools';
import { COUNTRY_OPTIONS, countryOfLocation, type CandidateCountry } from '../lib/candidateCountry';
import { Card } from '../components/ui';
import { useAuthStore } from '../store/useAuthStore';
import { useStaffingStore } from '../store/useStaffingStore';
import { useCallsStore } from '../store/useCallsStore';
import { db, type CandidateDuplicate } from '../lib/supabaseSync';
import { ACTIVE_CALL_STATUSES } from '../types/candidateCalls';
import type { CallTemplate, CandidateCall } from '../types/candidateCalls';
import { TaIdentity } from '../components/TaIdentity';
import { CandidateMapView } from './candidates/CandidateMapView';
import {
  CANDIDATE_STAGES,
  CANDIDATE_STAGE_COLORS,
  ACTIVE_CANDIDATE_STAGES,
  AVAILABILITY_LABELS,
  type CandidateStage,
  type StaffingCandidate,
  type StaffingRequisition,
  type AvailabilityKind,
} from '../types/staffing';

const SOURCE_OPTIONS = ['LinkedIn', 'Naukri', 'Referral', 'Vendor', 'Internal DB', 'Other'];

/** Resume formats the parse-resume function can read. Legacy .doc and .rtf
 *  are extracted server-side; the function sniffs magic bytes, so a Naukri
 *  ".doc" that is really HTML/RTF still parses. */
const RESUME_ACCEPT = [
  '.pdf', '.doc', '.docx', '.rtf', '.txt',
  'application/pdf', 'application/msword', 'application/rtf', 'text/rtf', 'text/plain',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
].join(',');
const RESUME_EXT_RE = /\.(pdf|docx?|rtf|txt)$/i;

/** One-line description of an existing profile for duplicate alerts. */
function describeDuplicate(d: CandidateDuplicate): string {
  const bits = [
    d.owning_ta_email ? `owner ${d.owning_ta_email}` : null,
    d.stage || null,
    d.created_at ? `added ${d.created_at.slice(0, 10)}` : null,
  ].filter(Boolean);
  return `${d.name || 'Unnamed'} (matched on ${d.matched_on}${bits.length ? ` · ${bits.join(' · ')}` : ''})`;
}

interface DraftCandidate {
  name: string;
  email: string;
  phone: string;
  requisition_id: string;
  source: string;
  stage: CandidateStage;
  owning_ta_email: string;
  linkedin_url: string;
  location: string;
}

const emptyDraft: DraftCandidate = {
  name: '',
  email: '',
  phone: '',
  requisition_id: '',
  source: 'LinkedIn',
  stage: 'Submitted',
  owning_ta_email: '',
  linkedin_url: '',
  location: '',
};

/** When this profile last "arrived": latest resume upload, else when it was added. */
function recencyOf(c: StaffingCandidate): number {
  const t = Date.parse(c.resume_uploaded_at || c.created_at || c.submit_date || '');
  return Number.isNaN(t) ? 0 : t;
}
function agoShort(iso: string, now: number): string {
  const mins = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.round(mins / 60)}h ago`;
  if (mins < 43200) return `${Math.round(mins / 1440)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export default function CandidatesPage() {
  const currentUser = useAuthStore((s) => s.currentUser);
  const { accounts, requisitions, candidates: rawCandidates, candidatesLoaded, addCandidate, updateCandidate, removeCandidate } = useStaffingStore();
  const [sortBy, setSortBy] = useState<'recent' | 'name'>('recent');
  // Newest first by default: the latest resume upload (or the day the profile was added).
  const candidates = useMemo(() => {
    const list = [...rawCandidates];
    if (sortBy === 'name') return list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    const key = new Map(list.map((c) => [c.id, recencyOf(c)]));
    return list.sort((a, b) => key.get(b.id)! - key.get(a.id)!);
  }, [rawCandidates, sortBy]);

  // ?q= and ?pool= let other pages link straight to a search or a skill pool
  // (Suggested profiles on a requisition does). Read once, on mount.
  const [searchParams] = useSearchParams();
  const [q, setQ] = useState(() => searchParams.get('q') || '');
  // Typing stays instant; the 6k-row filter runs on the deferred value.
  const dq = useDeferredValue(q);
  const [filterPool, setFilterPool] = useState(() => {
    const p = searchParams.get('pool') || '';
    return SKILL_POOLS.some((x) => x.id === p) ? p : '';
  });
  const [filterReq, setFilterReq] = useState('');
  const [filterOwner, setFilterOwner] = useState('');
  const [filterStage, setFilterStage] = useState('');
  const [filterLocation, setFilterLocation] = useState('');
  // Country chips: pick any mix (India + US, India + US + UK…). Empty = all countries.
  // ?country=india,us links straight to a set.
  const [filterCountries, setFilterCountries] = useState<Set<CandidateCountry>>(() => {
    const ids = (searchParams.get('country') || '').split(',').map((x) => x.trim().toLowerCase());
    return new Set(COUNTRY_OPTIONS.map((o) => o.id).filter((id) => ids.includes(id)));
  });
  const toggleCountry = (id: CandidateCountry) => setFilterCountries((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<DraftCandidate>(emptyDraft);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // When set, render a modal overlay with the full detail for this candidate.
  // Used by the cards view so clicking a card doesn't kick you out into the
  // table view + scroll-find-your-row dance.
  const [detailCandidateId, setDetailCandidateId] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  /** Set when the recruiter starts Add candidate from a resume file — opens the
   *  import dialog with that one file, the form's req/source/owner, and runs. */
  const [resumeStart, setResumeStart] = useState<{ file: File; requisitionId: string; source: string; owner: string } | null>(null);
  const [referralOpen, setReferralOpen] = useState(false);
  const [viewMode, setViewMode] = useState<'cards' | 'table' | 'map'>('cards');
  // Cap the number of rendered cards/rows so we don't blow up the main thread
  // when there are ~5k candidates. "Load more" doubles the window. Resets to
  // the default whenever a filter changes (handled with a useEffect below).
  const PAGE_SIZE = 100;
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  // ── AI search state ──
  const [aiQuery, setAiQuery] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMatchSet, setAiMatchSet] = useState<Set<string> | null>(null);
  const [aiExplanation, setAiExplanation] = useState('');
  const [aiError, setAiError] = useState<string | null>(null);

  const runAiSearch = async () => {
    const q = aiQuery.trim();
    if (!q) return;
    setAiBusy(true);
    setAiError(null);
    try {
      const res = await db.searchCandidates(q);
      if (res.ok) {
        setAiMatchSet(new Set(res.matchedIds));
        setAiExplanation(res.explanation);
      } else {
        setAiError(res.error);
        setAiMatchSet(null);
      }
    } finally {
      setAiBusy(false);
    }
  };

  const clearAiSearch = () => {
    setAiQuery('');
    setAiMatchSet(null);
    setAiExplanation('');
    setAiError(null);
  };

  const owners = useMemo(() => {
    const s = new Set<string>();
    candidates.forEach((c) => { if (c.owning_ta_email) s.add(c.owning_ta_email); });
    return Array.from(s).sort();
  }, [candidates]);

  const locations = useMemo(() => {
    const s = new Set<string>();
    candidates.forEach((c) => { if (c.location && c.location.trim()) s.add(c.location.trim()); });
    return Array.from(s).sort((a, b) => a.localeCompare(b));
  }, [candidates]);

  // O(1) lookups for the filter haystack — used to be requisitions.find() +
  // accounts.find() per-candidate, which at 4,800 candidates × 100 reqs × 20
  // accounts froze the page on every keystroke and on initial mount.
  const reqById = useMemo(() => {
    const m = new Map<string, StaffingRequisition>();
    for (const r of requisitions) m.set(r.id, r);
    return m;
  }, [requisitions]);
  const accountById = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of accounts) m.set(a.id, a.name);
    return m;
  }, [accounts]);

  // Skill pool per profile, derived from parsed skills + job title. Computed once
  // per candidate list (not per keystroke) and reused by the filter and the counts.
  const poolsById = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const c of candidates) m.set(c.id, poolsForCandidate(c));
    return m;
  }, [candidates]);
  // Country per profile, read from the free-text location (India / US / UK / other / not set).
  const countryById = useMemo(() => {
    const m = new Map<string, CandidateCountry>();
    for (const c of candidates) m.set(c.id, countryOfLocation(c.location));
    return m;
  }, [candidates]);
  const countryCounts = useMemo(() => {
    const m = new Map<CandidateCountry, number>();
    for (const c of candidates) { const k = countryById.get(c.id)!; m.set(k, (m.get(k) || 0) + 1); }
    return m;
  }, [candidates, countryById]);
  /** Profiles per pool, split into all / unassigned, for the pool chips (within the chosen countries). */
  const poolCounts = useMemo(() => {
    const all = new Map<string, number>();
    const unassigned = new Map<string, number>();
    for (const c of candidates) {
      if (filterCountries.size > 0 && !filterCountries.has(countryById.get(c.id)!)) continue;
      for (const p of poolsById.get(c.id) || []) {
        all.set(p, (all.get(p) || 0) + 1);
        if (!c.requisition_id) unassigned.set(p, (unassigned.get(p) || 0) + 1);
      }
    }
    return { all, unassigned };
  }, [candidates, poolsById, filterCountries, countryById]);

  const accountName = (rid: string) => {
    const req = reqById.get(rid);
    if (!req) return '—';
    return accountById.get(req.account_id) ?? '—';
  };
  const reqLabel = (rid: string) => {
    const req = reqById.get(rid);
    return req ? `${req.title} (${accountName(rid)})` : '—';
  };

  // Reset the visible-window when filters change so the user always starts
  // at the top of the (newly-narrowed) list instead of a phantom offset.
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [dq, filterReq, filterStage, filterLocation, filterOwner, filterPool, aiMatchSet, sortBy]);

  /** Search text per profile, built once per data load instead of once per keystroke. */
  const haystacks = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of candidates) {
      const req = c.requisition_id ? reqById.get(c.requisition_id) : undefined;
      const reqStr = req ? `${req.title} ${accountById.get(req.account_id) ?? ''}` : '';
      m.set(c.id, `${c.name} ${c.email} ${c.phone} ${c.source} ${reqStr} ${(c.skills || []).join(' ')} ${c.profile_summary || ''} ${c.location || ''}`.toLowerCase());
    }
    return m;
  }, [candidates, reqById, accountById]);

  const filtered = useMemo(() => {
    const needle = dq.trim().toLowerCase();
    const hasSearch = needle.length > 0;
    const words = needle.split(/\s+/).filter(Boolean);
    return candidates.filter((c) => {
      // When an AI search is active, restrict to its match set first.
      if (aiMatchSet && !aiMatchSet.has(c.id)) return false;
      if (filterReq === '__unassigned__') {
        if (c.requisition_id) return false;
      } else if (filterReq && c.requisition_id !== filterReq) {
        return false;
      }
      if (filterOwner && (c.owning_ta_email || '') !== filterOwner) return false;
      if (filterPool && !(poolsById.get(c.id) || []).includes(filterPool)) return false;
      if (filterStage && c.stage !== filterStage) return false;
      if (filterCountries.size > 0 && !filterCountries.has(countryById.get(c.id)!)) return false;
      // Location filter is a substring match (case-insensitive) so "Bangalore"
      // also matches "Bangalore, India" or "Bengaluru, KA".
      if (filterLocation) {
        const want = filterLocation.toLowerCase();
        const have = (c.location || '').toLowerCase();
        if (!have.includes(want)) return false;
      }
      // Every word must appear somewhere on the profile (name, skills, summary, location, requisition…).
      if (hasSearch) {
        const hay = haystacks.get(c.id) || '';
        for (const w of words) if (!hay.includes(w)) return false;
      }
      return true;
    });
  }, [candidates, dq, filterReq, filterOwner, filterStage, filterLocation, filterCountries, countryById, filterPool, poolsById, haystacks, aiMatchSet]);

  // Headline numbers + what the dashboard shows before anyone types (across ALL profiles).
  const [nowMs] = useState(() => Date.now());
  const kpis = useMemo(() => {
    const weekAgo = nowMs - 7 * 86400 * 1000;
    let active = 0, withResume = 0, recent = 0;
    const newByPool = new Map<string, number>();
    for (const c of candidates) {
      if (ACTIVE_CANDIDATE_STAGES.includes(c.stage)) active++;
      if (c.resume_url) withResume++;
      if (recencyOf(c) >= weekAgo) {
        recent++;
        for (const p of poolsById.get(c.id) || []) newByPool.set(p, (newByPool.get(p) || 0) + 1);
      }
    }
    return { total: candidates.length, active, withResume, recent, newByPool };
  }, [candidates, poolsById, nowMs]);
  /** Latest resume uploads — the "what just came in" list. */
  const recentUploads = useMemo(
    () => rawCandidates.filter((c) => c.resume_uploaded_at).sort((a, b) => Date.parse(b.resume_uploaded_at!) - Date.parse(a.resume_uploaded_at!)).slice(0, 8),
    [rawCandidates],
  );
  const filtersOn = !!(q || filterReq || filterOwner || filterStage || filterLocation || filterCountries.size > 0 || filterPool || aiMatchSet);
  const clearAll = () => { setQ(''); setFilterReq(''); setFilterOwner(''); setFilterStage(''); setFilterLocation(''); setFilterCountries(new Set()); setFilterPool(''); clearAiSearch(); };

  const commitAdd = async () => {
    if (!draft.name.trim()) return;
    const dups = await db.findCandidateDuplicates({
      email: draft.email.trim(), phone: draft.phone.trim(), linkedinUrl: draft.linkedin_url.trim(),
    });
    if (dups.length > 0 && !window.confirm(
      `This profile already exists:\n\n${dups.map(describeDuplicate).join('\n')}\n\nAdd it again anyway?`,
    )) return;
    addCandidate({
      requisition_id: draft.requisition_id,
      name: draft.name.trim(),
      experience: '',
      stage: draft.stage,
      submit_date: new Date().toISOString().slice(0, 10),
      feedback: '',
      source: draft.source,
      email: draft.email.trim(),
      phone: draft.phone.trim(),
      owning_ta_email: draft.owning_ta_email.trim().toLowerCase() || undefined,
      linkedin_url: draft.linkedin_url.trim() || undefined,
      location: draft.location.trim() || undefined,
    });
    setAdding(false);
    setDraft({ ...emptyDraft, owning_ta_email: (currentUser?.email || '').toLowerCase() });
  };

  return (
    <div className="w-full">
      <PageHeader
        title="Candidates"
        subtitle="All candidates currently being worked across India Staffing requisitions"
        action={
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => setReferralOpen(true)}
              className="text-xs font-semibold bg-surface border border-emerald-300 text-emerald-800 px-3 py-2 rounded-md hover:bg-emerald-50 flex items-center gap-1"
              title="Submit a candidate referral on behalf of an employee"
            >
              <UserPlus size={14} /> Add referral
            </button>
            <button
              type="button"
              onClick={() => setBulkOpen(true)}
              className="text-xs font-semibold bg-surface border border-line text-ink/80 px-3 py-2 rounded-md hover:bg-surface-2/70 flex items-center gap-1"
              title="Drop multiple resumes; each one is auto-parsed and creates a candidate"
            >
              <UploadCloud size={14} /> Bulk import resumes
            </button>
            <button
              type="button"
              onClick={() => {
                setAdding(true);
                setDraft({ ...emptyDraft, owning_ta_email: (currentUser?.email || '').toLowerCase() });
              }}
              className="text-xs font-semibold bg-primary text-white px-3 py-2 rounded-md hover:bg-primary/90 flex items-center gap-1"
            >
              <Plus size={14} /> Add candidate
            </button>
          </div>
        }
      />

      {referralOpen && (
        <AddReferralDialog
          requisitions={requisitions}
          accountName={accountName}
          defaultOwner={(currentUser?.email || '').toLowerCase()}
          onClose={() => setReferralOpen(false)}
          onSubmit={(input) => {
            addCandidate(input);
            setReferralOpen(false);
          }}
        />
      )}

      {bulkOpen && (
        <BulkImportDialog
          requisitions={requisitions}
          accountName={accountName}
          defaultOwner={(currentUser?.email || '').toLowerCase()}
          onClose={() => setBulkOpen(false)}
        />
      )}

      {resumeStart && (
        <BulkImportDialog
          requisitions={requisitions}
          accountName={accountName}
          defaultOwner={resumeStart.owner || (currentUser?.email || '').toLowerCase()}
          initialFiles={[resumeStart.file]}
          initialRequisitionId={resumeStart.requisitionId}
          initialSource={resumeStart.source}
          autoStart
          onClose={() => setResumeStart(null)}
        />
      )}

      {detailCandidateId && (() => {
        const c = candidates.find((x) => x.id === detailCandidateId);
        if (!c) return null;
        return (
          <CandidateDetailModal
            candidate={c}
            requisitions={requisitions}
            accountName={accountName}
            onChange={(patch) => updateCandidate(c.id, patch)}
            onRemove={() => { removeCandidate(c.id); setDetailCandidateId(null); }}
            onClose={() => setDetailCandidateId(null)}
          />
        );
      })()}

      {/* Find — one big search, AI search and the narrow-down filters in a single panel */}
      <Card className="mb-4">
        <div className="relative">
          <Search size={18} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            autoFocus
            placeholder="Search every profile — name, skill, location, requisition…"
            aria-label="Search candidates"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="w-full rounded-xl border border-line bg-surface py-3 pl-11 pr-28 text-base focus:outline-none focus:ring-2 focus:ring-primary/40"
          />
          <span className="absolute right-3.5 top-1/2 -translate-y-1/2 text-xs font-semibold text-muted tabular-nums">
            {!candidatesLoaded ? <span className="inline-flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> loading</span> : `${filtered.length.toLocaleString()} match${filtered.length === 1 ? '' : 'es'}`}
          </span>
        </div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
          <span><b className="text-ink tabular-nums">{kpis.total.toLocaleString()}</b> profiles</span>
          <span><b className="text-ink tabular-nums">{kpis.withResume.toLocaleString()}</b> with a resume</span>
          <span><b className="text-ink tabular-nums">{kpis.active.toLocaleString()}</b> active in a funnel</span>
          <span><b className="text-green tabular-nums">+{kpis.recent.toLocaleString()}</b> in the last 7 days</span>
        </div>

        <div className="mt-3 grid grid-cols-1 md:grid-cols-5 gap-2">
          <select value={filterReq} onChange={(e) => setFilterReq(e.target.value)} aria-label="Requisition" className="border border-line rounded-md px-3 py-2 text-sm bg-surface">
            <option value="">All requisitions</option>
            <option value="__unassigned__">— Unassigned —</option>
            {requisitions.map((r) => <option key={r.id} value={r.id}>{r.job_code ? `${r.job_code} · ${r.title}` : r.title}</option>)}
          </select>
          <select value={filterOwner} onChange={(e) => setFilterOwner(e.target.value)} aria-label="Owner" className="border border-line rounded-md px-3 py-2 text-sm bg-surface">
            <option value="">All owners</option>
            {owners.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
          <select value={filterStage} onChange={(e) => setFilterStage(e.target.value)} aria-label="Stage" className="border border-line rounded-md px-3 py-2 text-sm bg-surface">
            <option value="">All stages</option>
            {CANDIDATE_STAGES.map((st) => <option key={st} value={st}>{st}</option>)}
          </select>
          <input list="candidate-location-options" placeholder="Location (e.g. Bangalore)" aria-label="Location" value={filterLocation} onChange={(e) => setFilterLocation(e.target.value)}
            className="border border-line rounded-md px-3 py-2 text-sm bg-surface focus:outline-none focus:ring-2 focus:ring-primary/40" />
          <datalist id="candidate-location-options">{locations.map((l) => <option key={l} value={l} />)}</datalist>
          <select value={sortBy} onChange={(e) => setSortBy(e.target.value as 'recent' | 'name')} aria-label="Sort" className="border border-line rounded-md px-3 py-2 text-sm bg-surface">
            <option value="recent">Newest first</option>
            <option value="name">Name A–Z</option>
          </select>
        </div>

        <div className="mt-2 flex items-center gap-2 flex-wrap" role="group" aria-label="Country">
          <span className="text-xs font-semibold text-muted mr-1">Country</span>
          <button type="button" onClick={() => setFilterCountries(new Set())} aria-pressed={filterCountries.size === 0}
            className={`px-2.5 py-1 rounded-full text-xs font-semibold border ${filterCountries.size === 0 ? 'bg-ink text-white border-ink' : 'bg-surface text-ink/80 border-line hover:bg-surface-2'}`}>
            All
          </button>
          {COUNTRY_OPTIONS.map((o) => {
            const on = filterCountries.has(o.id);
            const n = countryCounts.get(o.id) || 0;
            return (
              <button key={o.id} type="button" onClick={() => toggleCountry(o.id)} aria-pressed={on}
                title={on ? `Remove ${o.label}` : `Add ${o.label} — pick several to combine`}
                className={`px-2.5 py-1 rounded-full text-xs font-semibold border tabular-nums ${on ? 'bg-primary text-white border-primary' : 'bg-surface text-ink/80 border-line hover:bg-surface-2'}`}>
                {o.label} <span className={on ? 'text-white/80' : 'text-muted'}>({n.toLocaleString()})</span>
              </button>
            );
          })}
        </div>

        <div className="mt-3 border-t border-line/60 pt-3">
          <div>
        <div className="flex items-center gap-2 flex-wrap">
          <Sparkles size={16} className="text-amber-500 flex-shrink-0" />
          <input
            value={aiQuery}
            onChange={(e) => setAiQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') runAiSearch(); }}
            placeholder='Ask Claude: e.g. "all servicemax candidates" or "salesforce architects in bangalore"'
            className="flex-1 min-w-[200px] bg-surface border border-line rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400/60"
          />
          <button
            type="button"
            onClick={runAiSearch}
            disabled={aiBusy || !aiQuery.trim()}
            className="text-xs font-semibold bg-gradient-to-r from-amber-400 to-orange-400 text-amber-950 px-4 py-2 rounded-lg hover:from-amber-600 hover:to-orange-600 disabled:opacity-50 inline-flex items-center gap-1.5 shadow-sm"
          >
            <Sparkles size={12} /> {aiBusy ? 'Searching…' : 'Ask Claude'}
          </button>
          {aiMatchSet && (
            <button
              type="button"
              onClick={clearAiSearch}
              className="text-xs font-semibold text-muted hover:text-ink px-2 py-1 inline-flex items-center gap-1"
              title="Clear AI search"
            >
              <X size={12} /> Clear
            </button>
          )}
        </div>
        {aiMatchSet && (
          <div className="mt-2 text-[11px] text-muted">
            <span className="font-semibold text-amber-700">
              {aiMatchSet.size} match{aiMatchSet.size === 1 ? '' : 'es'}
            </span>
            {aiExplanation && <span className="text-muted"> · {aiExplanation}</span>}
          </div>
        )}
        {aiError && (
          <div className="mt-2 text-[11px] text-red-700">{aiError}</div>
        )}
      </div>

        </div>
      </Card>

      {/* Roles + latest uploads */}
      <div className="mb-4 grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card flush>
          <div className="flex items-center justify-between px-5 py-3.5 border-b border-line/60">
            <h3 className="text-[0.9375rem] font-bold text-ink tracking-[-0.015em]">Browse by role</h3>
            {filterPool && (
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setFilterReq(filterReq === '__unassigned__' ? '' : '__unassigned__')} aria-pressed={filterReq === '__unassigned__'}
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold border ${filterReq === '__unassigned__' ? 'bg-ink text-white border-ink' : 'bg-surface text-ink/80 border-line hover:bg-surface-2'}`}>
                  Unassigned only ({poolCounts.unassigned.get(filterPool) || 0})
                </button>
                <button type="button" onClick={() => setFilterPool('')} className="text-xs font-semibold text-muted hover:text-ink underline">Clear role</button>
              </div>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 p-4" role="group" aria-label="Roles">
            {(() => {
              const pools = SKILL_POOLS.filter((p) => (poolCounts.all.get(p.id) || 0) > 0).sort((a, b) => (poolCounts.all.get(b.id) || 0) - (poolCounts.all.get(a.id) || 0));
              const max = Math.max(1, ...pools.map((p) => poolCounts.all.get(p.id) || 0));
              if (pools.length === 0) return <p className="col-span-full py-6 text-center text-sm text-muted">{candidatesLoaded ? 'No profiles yet.' : 'Loading profiles…'}</p>;
              return pools.map((p) => {
                const on = filterPool === p.id;
                const n = poolCounts.all.get(p.id) || 0;
                const fresh = kpis.newByPool.get(p.id) || 0;
                return (
                  <button key={p.id} type="button" aria-pressed={on} onClick={() => setFilterPool(on ? '' : p.id)}
                    className={`rounded-xl border px-3 py-2.5 text-left transition-colors ${on ? 'border-primary bg-primary/10 ring-1 ring-primary' : 'border-line/70 bg-surface hover:bg-surface-2/60'}`}>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-ink/80">{p.label}</span>
                      {fresh > 0 && <span className="shrink-0 text-[10px] font-bold text-green tabular-nums">+{fresh}</span>}
                    </div>
                    <div className="mt-0.5 text-xl font-bold leading-tight text-ink tabular-nums">{n.toLocaleString()}</div>
                    <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-surface-2"><div className="h-full rounded-full bg-violet" style={{ width: `${Math.max(4, (n / max) * 100)}%` }} /></div>
                    <div className="mt-1 text-[10px] text-muted tabular-nums">{(poolCounts.unassigned.get(p.id) || 0).toLocaleString()} unassigned</div>
                  </button>
                );
              });
            })()}
          </div>
        </Card>

        <Card flush>
          <div className="flex items-center gap-2 px-5 py-3.5 border-b border-line/60">
            <Clock size={15} className="text-muted" />
            <h3 className="text-[0.9375rem] font-bold text-ink tracking-[-0.015em]">Latest resumes uploaded</h3>
          </div>
          {recentUploads.length === 0 ? <p className="px-5 py-6 text-sm text-muted">{candidatesLoaded ? 'No resumes uploaded yet.' : 'Loading…'}</p> : (
            <ul className="divide-y divide-line/30">
              {recentUploads.map((c) => (
                <li key={c.id}>
                  <button type="button" onClick={() => setDetailCandidateId(c.id)} className="flex w-full items-center gap-3 px-5 py-2 text-left hover:bg-surface-2/50">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet/12 text-[11px] font-bold text-violet">{candidateInitials(c.name)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-semibold text-ink">{c.name || 'Unnamed'}</span>
                      <span className="block truncate text-xs text-muted">{(poolsById.get(c.id) || []).map((id) => SKILL_POOLS.find((x) => x.id === id)?.label).filter(Boolean).slice(0, 2).join(' · ') || c.experience || 'Role not classified'}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-muted tabular-nums">{agoShort(c.resume_uploaded_at!, nowMs)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {/* Add row */}
      {adding && (
        <Card className="mb-4">
          {/* Fastest path: drop the resume and let the parser fill the fields. */}
          <label
            onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
            onDrop={(e) => {
              e.preventDefault(); e.stopPropagation();
              const f = Array.from(e.dataTransfer.files).find((x) => RESUME_EXT_RE.test(x.name));
              if (!f) return;
              setResumeStart({ file: f, requisitionId: draft.requisition_id, source: draft.source, owner: draft.owning_ta_email.trim().toLowerCase() });
              setAdding(false);
            }}
            className="mb-4 flex items-center gap-3 border-2 border-dashed border-primary/40 bg-primary/5 rounded-lg px-4 py-3 cursor-pointer hover:bg-primary/10"
          >
            <UploadCloud size={22} className="text-primary flex-shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-ink">Have the resume? Upload it — name, email, phone, LinkedIn, location and skills are filled in for you.</div>
              <div className="text-[11px] text-muted">PDF, Word (.doc / .docx), RTF or .txt · drop here or click · checks for an existing profile first. Pick the requisition and source below first if you want them set.</div>
            </div>
            <input
              type="file"
              accept={RESUME_ACCEPT}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                setResumeStart({ file: f, requisitionId: draft.requisition_id, source: draft.source, owner: draft.owning_ta_email.trim().toLowerCase() });
                setAdding(false);
              }}
            />
          </label>
          <div className="text-[10px] font-semibold uppercase tracking-wider text-muted mb-2">Or enter details manually</div>
          <div className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
            <input placeholder="Name *" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                   className="border border-line rounded-md px-3 py-2 text-sm md:col-span-1" />
            <input placeholder="Email" value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })}
                   className="border border-line rounded-md px-3 py-2 text-sm md:col-span-1" />
            <input placeholder="Phone" value={draft.phone} onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
                   className="border border-line rounded-md px-3 py-2 text-sm md:col-span-1" />
            <select value={draft.requisition_id} onChange={(e) => setDraft({ ...draft, requisition_id: e.target.value })}
                    className="border border-line rounded-md px-3 py-2 text-sm bg-surface md:col-span-1">
              <option value="">No requisition (unassigned)</option>
              {requisitions.map((r) => <option key={r.id} value={r.id}>{r.job_code ? `${r.job_code} · ${r.title}` : r.title}</option>)}
            </select>
            <select value={draft.source} onChange={(e) => setDraft({ ...draft, source: e.target.value })}
                    className="border border-line rounded-md px-3 py-2 text-sm bg-surface">
              {SOURCE_OPTIONS.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <input placeholder="Owning TA email" value={draft.owning_ta_email}
                   onChange={(e) => setDraft({ ...draft, owning_ta_email: e.target.value })}
                   className="border border-line rounded-md px-3 py-2 text-sm" />
            <input placeholder="Location (e.g. Bangalore, India)" value={draft.location}
                   onChange={(e) => setDraft({ ...draft, location: e.target.value })}
                   list="candidate-location-options"
                   className="border border-line rounded-md px-3 py-2 text-sm md:col-span-2" />
            <input placeholder="LinkedIn URL (https://linkedin.com/in/…)" value={draft.linkedin_url}
                   onChange={(e) => setDraft({ ...draft, linkedin_url: e.target.value })}
                   className="border border-line rounded-md px-3 py-2 text-sm md:col-span-4" />
            <div className="md:col-span-6 flex items-center justify-end gap-2">
              <button type="button" onClick={() => setAdding(false)}
                      className="text-xs font-semibold text-muted hover:text-ink/80 flex items-center gap-1">
                <X size={12} /> Cancel
              </button>
              <button type="button" onClick={commitAdd}
                      disabled={!draft.name.trim()}
                      className="text-xs font-semibold bg-primary text-white px-3 py-2 rounded-md hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1">
                <Save size={12} /> Add candidate
              </button>
            </div>
          </div>
        </Card>
      )}

      {/* List header w/ count + view toggle */}
      <div className="mb-3 flex items-center justify-between flex-wrap gap-2">
        <div className="text-sm font-semibold text-ink/80">
          {filtered.length} candidate{filtered.length === 1 ? '' : 's'}
          {filtered.length !== candidates.length && (
            <span className="ml-1 text-muted/70 font-normal">of {candidates.length}</span>
          )}
          <span className="ml-2 text-xs font-normal text-muted">· {sortBy === 'recent' ? 'newest first' : 'by name'}</span>
          {filtersOn && <button type="button" onClick={clearAll} className="ml-3 text-xs font-semibold text-primary hover:underline">Clear all filters</button>}
        </div>
        <div className="inline-flex rounded-lg border border-line bg-surface p-1 text-xs font-semibold">
          <button
            type="button"
            onClick={() => setViewMode('cards')}
            className={`px-3 py-1.5 rounded-md flex items-center gap-1.5 transition-colors ${
              viewMode === 'cards' ? 'bg-primary text-white' : 'text-muted hover:text-ink'
            }`}
            title="Card view — rich, browse-friendly"
          >
            <LayoutGrid size={12} /> Cards
          </button>
          <button
            type="button"
            onClick={() => setViewMode('table')}
            className={`px-3 py-1.5 rounded-md flex items-center gap-1.5 transition-colors ${
              viewMode === 'table' ? 'bg-primary text-white' : 'text-muted hover:text-ink'
            }`}
            title="Table view — dense, power-user editing"
          >
            <TableIcon size={12} /> Table
          </button>
          <button
            type="button"
            onClick={() => setViewMode('map')}
            className={`px-3 py-1.5 rounded-md flex items-center gap-1.5 transition-colors ${
              viewMode === 'map' ? 'bg-primary text-white' : 'text-muted hover:text-ink'
            }`}
            title="Map view — candidates plotted on India by city"
          >
            <MapPin size={12} /> Map
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <Card>
          <div className="text-sm text-muted text-center py-12">
            <UsersIcon size={32} className="mx-auto mb-2 text-line" />
            <div>No candidates match your filters.</div>
            <div className="text-[11px] text-muted/70 mt-1">
              Try clearing filters or use <strong>+ Add candidate</strong> at the top.
            </div>
          </div>
        </Card>
      ) : viewMode === 'map' ? (
        <CandidateMapView candidates={filtered} />
      ) : viewMode === 'cards' ? (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 items-stretch">
            {filtered.slice(0, visibleCount).map((c) => (
              <CandidateCard
                key={c.id}
                c={c}
                requisitionLabel={reqLabel(c.requisition_id)}
                onOpen={() => setDetailCandidateId(c.id)}
              />
            ))}
          </div>
          <LoadMoreFooter shown={Math.min(visibleCount, filtered.length)} total={filtered.length} onMore={() => setVisibleCount((v) => v + PAGE_SIZE)} />
        </>
      ) : (
        <Card>
          <div className="overflow-x-auto -mx-6 px-6">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-muted border-b border-line/60">
                  <th className="py-2 pr-3 font-semibold w-6"></th>
                  <th className="py-2 pr-3 font-semibold">Name</th>
                  <th className="py-2 pr-3 font-semibold">Requisition</th>
                  <th className="py-2 pr-3 font-semibold">Stage</th>
                  <th className="py-2 pr-3 font-semibold">Source</th>
                  <th className="py-2 pr-3 font-semibold">Location</th>
                  <th className="py-2 pr-3 font-semibold">Owning TA</th>
                  <th className="py-2 pr-3 font-semibold">Email / Phone</th>
                  <th className="py-2 pr-3 font-semibold">Resume / LinkedIn</th>
                  <th className="py-2 pr-3 font-semibold w-12"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/60">
                {filtered.slice(0, visibleCount).map((c) => (
                  <CandidateRow
                    key={c.id}
                    c={c}
                    requisitions={requisitions}
                    accountName={accountName}
                    expanded={expanded.has(c.id)}
                    onToggleExpand={() => {
                      const next = new Set(expanded);
                      if (next.has(c.id)) next.delete(c.id); else next.add(c.id);
                      setExpanded(next);
                    }}
                    onChange={(patch) => updateCandidate(c.id, patch)}
                    onRemove={() => removeCandidate(c.id)}
                  />
                ))}
              </tbody>
            </table>
          </div>
          <LoadMoreFooter shown={Math.min(visibleCount, filtered.length)} total={filtered.length} onMore={() => setVisibleCount((v) => v + PAGE_SIZE)} />
        </Card>
      )}
    </div>
  );
}

/** Modal overlay used when a candidate card is clicked. Reuses CandidateRow
 *  with expanded=true inside a wrapper table so we get the same form fields,
 *  skills, summary, and call history as the inline table-view expansion —
 *  without yanking the user out of the cards view. */
function CandidateDetailModal({ candidate, requisitions, accountName, onChange, onRemove, onClose }: {
  candidate: StaffingCandidate;
  requisitions: StaffingRequisition[];
  accountName: (rid: string) => string;
  onChange: (patch: Partial<StaffingCandidate>) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-start justify-center overflow-y-auto p-4 md:p-8" onClick={onClose}>
      <div className="bg-surface rounded-xl shadow-2xl w-full max-w-5xl my-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-line sticky top-0 bg-surface rounded-t-xl">
          <div className="text-sm font-bold text-ink">{candidate.name || '(unnamed)'}</div>
          <button type="button" onClick={onClose} className="text-muted/70 hover:text-ink/80 text-xs font-semibold">
            ✕ Close
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <tbody>
              <CandidateRow
                c={candidate}
                requisitions={requisitions}
                accountName={accountName}
                expanded={true}
                onToggleExpand={onClose}
                onChange={onChange}
                onRemove={onRemove}
              />
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/** Pagination footer used at the bottom of both cards & table views. Renders
 *  nothing when the full filtered set is already visible — the freeze we hit
 *  was caused by trying to render all 4,800 rows in one pass, so this caps
 *  the rendered window and asks the user to opt-in to more. */
function LoadMoreFooter({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  if (shown >= total) return null;
  return (
    <div className="mt-4 flex flex-col items-center gap-1.5 py-3 text-xs">
      <div className="text-muted">Showing <span className="font-semibold text-ink">{shown.toLocaleString()}</span> of <span className="font-semibold text-ink">{total.toLocaleString()}</span></div>
      <button type="button" onClick={onMore}
              className="px-4 py-1.5 rounded-md bg-surface border border-line text-ink/80 hover:bg-surface-2/70 font-semibold">
        Load more
      </button>
    </div>
  );
}

/** Initials helper — first letters of up to 2 name parts, uppercased. */
function candidateInitials(name: string | null | undefined): string {
  if (!name) return '?';
  const parts = name.split(/\s+/).filter(Boolean).slice(0, 2);
  return parts.map((w) => w[0]).join('').toUpperCase() || '?';
}

/* ── Candidate card — compact, info-dense ──
 *  Design goals (after user feedback the old card was "too heavy"):
 *    - Drop the colored accent bar + stage-colored avatar — visual noise on a
 *      wall of cards; the stage isn't actionable here anyway.
 *    - Tighter padding (p-3, not p-4) + smaller avatar (36px) — fits 3x more
 *      cards in the viewport.
 *    - Single header row with name + years + assets (resume/LinkedIn) inline.
 *    - One info-strip line for the things a TA actually scans for:
 *      title, location, expected salary, availability.
 *    - 3 small monochromatic skill chips (was 6 multi-colored).
 *    - Footer drops to a single subtle "owner" line.
 */
function CandidateCard({ c, onOpen }: {
  c: StaffingCandidate;
  /** Kept for API compatibility; intentionally unused — req label was noise. */
  requisitionLabel: string;
  onOpen: () => void;
}) {
  const initials = candidateInitials(c.name);
  const hasYears = typeof c.years_of_experience === 'number' && c.years_of_experience > 0;
  // Pull a years-of-experience hint out of the filename if Zoho didn't give us
  // one explicitly. Naukri resume filenames often include "[12y_3m]" or
  // "[18y_0m]" — we use that as a fallback so the card shows SOMETHING for
  // candidates without Experience_in_Years populated.
  const yearsFromFilename = ((): number | null => {
    if (!c.resume_filename) return null;
    const m = c.resume_filename.match(/\[(\d+)y[_ -]?(\d+)?m?\]/i);
    if (!m) return null;
    const y = parseInt(m[1], 10);
    const mo = m[2] ? parseInt(m[2], 10) : 0;
    if (!Number.isFinite(y) || y < 0 || y > 60) return null;
    return Math.round((y + mo / 12) * 10) / 10;
  })();
  const yearsToShow: number | null = hasYears
    ? (c.years_of_experience as number)
    : yearsFromFilename;
  const availability = (c.availability || []).map((a) => AVAILABILITY_LABELS[a]).join(' · ');

  return (
    <button
      type="button"
      onClick={onOpen}
      className="text-left bg-surface rounded-lg border border-line shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-primary/40 hover:shadow-md transition-all duration-150 group h-full flex flex-col p-3 gap-2.5"
    >
      {/* Header: avatar + name + years + assets */}
      <div className="flex items-start gap-2.5">
        <div
          className="flex-shrink-0 w-9 h-9 rounded-full bg-surface-2 text-muted flex items-center justify-center font-semibold text-xs"
          aria-hidden
        >
          {initials}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-1.5 min-w-0">
            <div className="text-sm font-semibold text-ink truncate group-hover:text-primary transition-colors">
              {c.name || '(unnamed)'}
            </div>
            <span
              className={`flex-shrink-0 text-[10px] font-semibold px-1.5 py-0 rounded whitespace-nowrap ${
                yearsToShow != null
                  ? 'text-indigo-700 bg-indigo-50'
                  : 'text-muted/70 bg-surface-2/70'
              }`}
              title={
                hasYears ? 'Years of experience (from Zoho)'
                  : yearsFromFilename != null ? 'Years of experience (from filename)'
                  : 'Years of experience unknown — not populated in Zoho'
              }
            >
              {yearsToShow != null ? `${yearsToShow}y` : '—y'}
            </span>
          </div>
          {c.experience && (
            <div className="text-[11px] text-muted truncate mt-0.5">{c.experience}</div>
          )}
        </div>
        <div className="flex items-center gap-1 flex-shrink-0 text-line">
          {c.resume_url && <FileText size={13} className="text-primary/70" />}
          {c.linkedin_url && (
            <a
              href={c.linkedin_url}
              target="_blank" rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="text-sky-500 hover:text-sky-700"
              title="LinkedIn"
            >
              <Linkedin size={13} />
            </a>
          )}
        </div>
      </div>

      {/* Info strip: location · expected salary · availability — dense */}
      {(c.location || c.expected_salary || availability) && (
        <div className="flex items-center gap-x-2.5 gap-y-1 text-[11px] text-muted flex-wrap">
          {c.location && (
            <span className="inline-flex items-center gap-1 min-w-0 max-w-[60%]">
              <MapPin size={10} className="text-muted/70 flex-shrink-0" />
              <span className="truncate">{c.location}</span>
            </span>
          )}
          {c.expected_salary && (
            <span className="inline-flex items-center gap-1 text-ink/80">
              <IndianRupee size={10} className="text-muted/70" />
              {c.expected_salary}
            </span>
          )}
          {availability && (
            <span className="text-muted" title="Availability">{availability}</span>
          )}
        </div>
      )}

      {/* Skills — top 3, single neutral chip style */}
      {(c.skills && c.skills.length > 0) && (
        <div className="flex flex-wrap gap-1">
          {c.skills.slice(0, 3).map((s) => (
            <span key={s} className="text-[10px] px-1.5 py-0.5 rounded bg-surface-2/70 text-muted border border-line">
              {s}
            </span>
          ))}
          {c.skills.length > 3 && (
            <span className="text-[10px] px-1.5 py-0.5 rounded text-muted/70">
              +{c.skills.length - 3}
            </span>
          )}
        </div>
      )}

      {/* Footer: assigned TA — light grey, single line */}
      {c.owning_ta_email && (
        <div className="mt-auto pt-1.5 text-[10px] text-muted/70 truncate">
          Owner · {c.owning_ta_email}
        </div>
      )}
    </button>
  );
}

function CandidateRow({ c, requisitions, accountName, expanded, onToggleExpand, onChange, onRemove }: {
  c: StaffingCandidate;
  requisitions: { id: string; title: string; account_id: string }[];
  accountName: (rid: string) => string;
  expanded: boolean;
  onToggleExpand: () => void;
  onChange: (patch: Partial<StaffingCandidate>) => void;
  onRemove: () => void;
}) {
  const [uploading, setUploading] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dupWarning, setDupWarning] = useState<string | null>(null);

  const handleUpload = async (file: File | null) => {
    if (!file) return;
    setError(null);
    setDupWarning(null);
    setUploading(true);
    try {
      const res = await db.uploadCandidateResume(c.id, file);
      if ('error' in res) { setError(res.error); return; }
      onChange({
        resume_url: res.path,
        resume_filename: res.filename,
        resume_uploaded_at: new Date().toISOString(),
      });
      // Auto-parse immediately. Edge function fills DB blanks; mirror that
      // into local React state so the UI doesn't need a refetch.
      setParsing(true);
      const parsed = await db.parseCandidateResume(c.id);
      if (parsed.ok) {
        const patch: Partial<typeof c> = {
          skills: parsed.skills,
          profile_summary: parsed.summary,
          parsed_at: parsed.parsedAt,
        };
        const blank = (v: string | undefined | null) => !v || !v.trim();
        if (parsed.fullName && (blank(c.name) || RESUME_EXT_RE.test(c.name))) patch.name = parsed.fullName;
        if (parsed.email && blank(c.email)) patch.email = parsed.email;
        if (parsed.phone && blank(c.phone)) patch.phone = parsed.phone;
        if (parsed.linkedinUrl && blank(c.linkedin_url)) patch.linkedin_url = parsed.linkedinUrl;
        if (parsed.location && blank(c.location)) patch.location = parsed.location;
        if (parsed.currentTitle && blank(c.experience)) patch.experience = parsed.currentTitle;
        onChange(patch);
        const dups = await db.findCandidateDuplicates({
          email: parsed.email || c.email, phone: parsed.phone || c.phone,
          linkedinUrl: parsed.linkedinUrl || c.linkedin_url, excludeId: c.id,
        });
        if (dups.length > 0) {
          setDupWarning(`Duplicate profile — already in the database as ${dups.map(describeDuplicate).join('; ')}`);
        }
      } else {
        setError(parsed.error);
      }
    } finally {
      setUploading(false);
      setParsing(false);
    }
  };

  const handleReparse = async () => {
    setError(null);
    setParsing(true);
    try {
      const parsed = await db.parseCandidateResume(c.id);
      if (parsed.ok) {
        // Reparse never overwrites identity fields — only refreshes skills + summary
        onChange({ skills: parsed.skills, profile_summary: parsed.summary, parsed_at: parsed.parsedAt });
      } else {
        setError(parsed.error);
      }
    } finally {
      setParsing(false);
    }
  };

  const handleOpenResume = async () => {
    if (!c.resume_url) return;
    const url = await db.signedResumeUrl(c.resume_url, 300);
    if (url) window.open(url, '_blank');
  };

  return (
    <>
      <tr className="hover:bg-surface-2/60">
        <td className="py-2 pr-1 align-top">
          <button type="button" onClick={onToggleExpand} className="text-muted/70 hover:text-ink/80">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        </td>
        <td className="py-2 pr-3 align-top">
          <div className="flex items-center gap-1.5">
            <input
              value={c.name}
              onChange={(e) => onChange({ name: e.target.value })}
              className="flex-1 text-sm font-medium text-ink bg-transparent border-0 px-1 py-0.5 rounded focus:bg-surface focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
            {c.source === 'Referral' && (
              <span
                className="text-[9px] font-bold uppercase tracking-wider bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded-full inline-flex items-center gap-0.5 whitespace-nowrap"
                title={c.referrer_email ? `Referred by ${c.referrer_email}` : 'Employee referral'}
              >
                <UserPlus size={9} /> Referral
              </span>
            )}
          </div>
          {(c.skills && c.skills.length > 0) && (
            <div className="mt-1 flex flex-wrap gap-1">
              {c.skills.slice(0, 4).map((s) => (
                <span key={s} className="text-[10px] bg-surface-2 text-ink/80 px-1.5 py-0.5 rounded-full whitespace-nowrap">{s}</span>
              ))}
              {c.skills.length > 4 && (
                <span className="text-[10px] text-muted/70">+{c.skills.length - 4}</span>
              )}
            </div>
          )}
        </td>
        <td className="py-2 pr-3 align-top">
          <select
            value={c.requisition_id || ''}
            onChange={(e) => onChange({ requisition_id: e.target.value })}
            className={`text-xs border border-line rounded px-2 py-1 bg-surface max-w-[220px] ${!c.requisition_id ? 'italic text-muted' : ''}`}
          >
            <option value="">Unassigned</option>
            {requisitions.map((r) => (
              <option key={r.id} value={r.id}>{r.title} — {accountName(r.id)}</option>
            ))}
          </select>
        </td>
        <td className="py-2 pr-3 align-top">
          <select
            value={c.stage}
            onChange={(e) => onChange({ stage: e.target.value as CandidateStage })}
            style={{ borderLeft: `3px solid ${CANDIDATE_STAGE_COLORS[c.stage]}` }}
            className="text-xs border border-line rounded px-2 py-1 bg-surface"
          >
            {CANDIDATE_STAGES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </td>
        <td className="py-2 pr-3 align-top">
          <select
            value={c.source}
            onChange={(e) => onChange({ source: e.target.value })}
            className="text-xs border border-line rounded px-2 py-1 bg-surface"
          >
            {SOURCE_OPTIONS.map((s) => <option key={s} value={s}>{s}</option>)}
            {c.source && !SOURCE_OPTIONS.includes(c.source) && (
              <option value={c.source}>{c.source}</option>
            )}
          </select>
        </td>
        <td className="py-2 pr-3 align-top">
          <input
            value={c.location ?? ''}
            onChange={(e) => onChange({ location: e.target.value || undefined })}
            placeholder="—"
            list="candidate-location-options"
            className="text-xs bg-transparent border-0 px-1 py-0.5 rounded focus:bg-surface focus:outline-none focus:ring-2 focus:ring-primary/40 w-36"
          />
        </td>
        <td className="py-2 pr-3 align-top">
          <OwnerCell email={c.owning_ta_email ?? ''} onChange={(v) => onChange({ owning_ta_email: v || undefined })} />
        </td>
        <td className="py-2 pr-3 align-top text-xs text-muted">
          <input
            value={c.email}
            onChange={(e) => onChange({ email: e.target.value })}
            placeholder="email"
            className="text-xs bg-transparent border-0 px-1 py-0.5 rounded focus:bg-surface focus:outline-none focus:ring-2 focus:ring-primary/40 w-44"
          />
          <input
            value={c.phone}
            onChange={(e) => onChange({ phone: e.target.value })}
            placeholder="phone"
            className="text-xs bg-transparent border-0 px-1 py-0.5 rounded focus:bg-surface focus:outline-none focus:ring-2 focus:ring-primary/40 w-32 mt-0.5"
          />
        </td>
        <td className="py-2 pr-3 align-top">
          <div className="flex items-center gap-2 flex-wrap">
            {c.resume_url ? (
              <button
                type="button"
                onClick={handleOpenResume}
                title={c.resume_filename || 'View resume'}
                className="inline-flex items-center gap-1 text-[11px] text-primary hover:text-primary/80 underline underline-offset-2"
              >
                <FileText size={12} /> Resume
              </button>
            ) : (
              <label className="inline-flex items-center gap-1 text-[11px] text-muted hover:text-ink cursor-pointer">
                <Upload size={12} />
                {uploading ? 'Uploading…' : 'Upload CV'}
                <input
                  type="file"
                  accept={RESUME_ACCEPT}
                  className="hidden"
                  onChange={(e) => handleUpload(e.target.files?.[0] ?? null)}
                  disabled={uploading || parsing}
                />
              </label>
            )}
            {dupWarning && (
              <span title={dupWarning}
                    className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5">
                <AlertCircle size={11} /> Duplicate
              </span>
            )}
            {c.linkedin_url ? (
              <a
                href={c.linkedin_url}
                target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] text-sky-600 hover:text-sky-800 underline underline-offset-2"
                title={c.linkedin_url}
              >
                <Linkedin size={12} /> LinkedIn
              </a>
            ) : null}
            <CallControls candidate={c} />
          </div>
        </td>
        <td className="py-2 pr-3 text-right align-top">
          <button
            type="button"
            onClick={() => { if (confirm(`Delete ${c.name}?`)) onRemove(); }}
            className="text-red-500 hover:text-red-700"
            title="Delete candidate"
          >
            <Trash2 size={14} />
          </button>
        </td>
      </tr>

      {expanded && (
        <tr className="bg-surface-2/60">
          <td colSpan={10} className="px-4 py-5">
            <div className="bg-surface rounded-xl border border-line shadow-sm p-5 space-y-5">

              {/* — Header strip: summary as quote-style or empty-state — */}
              {c.profile_summary ? (
                <div className="border-l-4 border-primary/40 pl-4 py-1">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-muted mb-1 flex items-center gap-2">
                    Profile summary
                    {c.parsed_at && (
                      <span className="text-[10px] text-muted/70 normal-case font-normal">
                        · parsed {new Date(c.parsed_at).toLocaleDateString()}
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-ink leading-relaxed italic">"{c.profile_summary}"</p>
                </div>
              ) : (
                <div className="text-[12px] text-muted/70 italic border-l-4 border-line pl-4 py-1">
                  {c.resume_url
                    ? 'No summary yet — upload triggered parsing; click Reparse below if it stalled.'
                    : 'Upload a resume to auto-generate a profile summary + skills.'}
                </div>
              )}

              {/* — Skills row (full width) — */}
              <div>
                <div className="text-[10px] font-bold uppercase tracking-wider text-muted mb-2">
                  Skills {c.skills && c.skills.length > 0 && (
                    <span className="text-muted/70 normal-case font-normal">· {c.skills.length}</span>
                  )}
                </div>
                {(c.skills && c.skills.length > 0) ? (
                  <div className="flex flex-wrap gap-1.5">
                    {c.skills.map((s) => (
                      <span key={s} className="text-[11px] bg-surface-2 text-ink/80 px-2.5 py-1 rounded-full">{s}</span>
                    ))}
                  </div>
                ) : (
                  <div className="text-[11px] text-muted/70 italic">
                    {c.resume_url ? 'No skills extracted yet — click Reparse below.' : 'Upload a resume to auto-extract skills.'}
                  </div>
                )}
              </div>

              {/* — Two-column lower grid: Contact + Hiring details — */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">

                {/* Contact column */}
                <section className="rounded-lg border border-line p-4 space-y-3">
                  <h4 className="text-[10px] font-bold uppercase tracking-wider text-muted flex items-center gap-1.5">
                    <Linkedin size={11} /> Contact + Resume
                  </h4>

                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted/70 mb-1">Location</label>
                    <input
                      value={c.location ?? ''}
                      onChange={(e) => onChange({ location: e.target.value || undefined })}
                      placeholder="e.g. Bangalore, India"
                      list="candidate-location-options"
                      className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                    />
                  </div>

                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted/70 mb-1">LinkedIn URL</label>
                    <input
                      value={c.linkedin_url ?? ''}
                      onChange={(e) => onChange({ linkedin_url: e.target.value.trim() || undefined })}
                      placeholder="https://linkedin.com/in/jane-doe"
                      className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                    />
                    {c.linkedin_url && (
                      <a href={c.linkedin_url} target="_blank" rel="noopener noreferrer"
                         className="mt-1 inline-flex items-center gap-1 text-[11px] text-sky-600 hover:underline">
                        <ExternalLink size={11} /> Open profile
                      </a>
                    )}
                  </div>

                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted/70 mb-1.5">Resume / CV</label>
                    <div className="flex items-center gap-2 flex-wrap">
                      <label className="inline-flex items-center gap-1 text-xs bg-surface border border-line rounded-md px-2.5 py-1.5 hover:bg-surface-2 cursor-pointer">
                        <Upload size={12} />
                        {c.resume_url ? 'Replace' : 'Upload CV (PDF / Word)'}
                        <input
                          type="file"
                          accept={RESUME_ACCEPT}
                          className="hidden"
                          onChange={(e) => handleUpload(e.target.files?.[0] ?? null)}
                          disabled={uploading || parsing}
                        />
                      </label>
                      {c.resume_url && (
                        <>
                          <button type="button" onClick={handleOpenResume}
                                  className="text-xs inline-flex items-center gap-1 text-primary hover:underline">
                            <FileText size={12} /> {c.resume_filename || 'View'}
                          </button>
                          <button type="button" onClick={handleReparse}
                                  disabled={parsing}
                                  className="text-xs inline-flex items-center gap-1 bg-amber-100 text-amber-900 hover:bg-amber-200 rounded-md px-2.5 py-1.5 disabled:opacity-50">
                            <Sparkles size={12} /> {parsing ? 'Parsing…' : (c.parsed_at ? 'Reparse' : 'Parse now')}
                          </button>
                        </>
                      )}
                    </div>
                    {c.resume_uploaded_at && (
                      <div className="text-[10px] text-muted/70 mt-1">
                        Uploaded {new Date(c.resume_uploaded_at).toLocaleString()}
                      </div>
                    )}
                    {(uploading || parsing) && (
                      <div className="text-[11px] text-sky-600 mt-1 inline-flex items-center gap-1">
                        <Loader2 size={11} className="animate-spin" /> {uploading ? 'Uploading…' : 'Parsing…'}
                      </div>
                    )}
                    {dupWarning && (
                      <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1 mt-1 inline-flex items-start gap-1">
                        <AlertCircle size={12} className="mt-0.5 flex-shrink-0" /> {dupWarning}
                      </div>
                    )}
                    {error && (
                      <div className="text-[11px] text-red-600 mt-1">{error}</div>
                    )}
                  </div>
                </section>

                {/* Hiring details column */}
                <section className="rounded-lg border border-line p-4 space-y-3">
                  <h4 className="text-[10px] font-bold uppercase tracking-wider text-muted flex items-center gap-1.5">
                    <IndianRupee size={11} /> Hiring details
                  </h4>

                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted/70 mb-1.5">Open to</label>
                    <div className="flex items-center gap-2 flex-wrap">
                      {(['full_time', 'contracting'] as AvailabilityKind[]).map((kind) => {
                        const checked = (c.availability ?? []).includes(kind);
                        return (
                          <label
                            key={kind}
                            className={`cursor-pointer text-xs font-semibold px-3 py-1.5 rounded-full border transition-colors ${
                              checked
                                ? 'bg-primary text-white border-primary'
                                : 'bg-surface text-muted border-line hover:border-primary hover:text-primary'
                            }`}
                          >
                            <input
                              type="checkbox"
                              className="hidden"
                              checked={checked}
                              onChange={() => {
                                const cur = c.availability ?? [];
                                const next = checked ? cur.filter((x) => x !== kind) : [...cur, kind];
                                onChange({ availability: next });
                              }}
                            />
                            {AVAILABILITY_LABELS[kind]}
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted/70 mb-1">Expected salary</label>
                    <div className="relative">
                      <IndianRupee size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted/70" />
                      <input
                        value={c.expected_salary ?? ''}
                        onChange={(e) => onChange({ expected_salary: e.target.value || undefined })}
                        placeholder="e.g. 12-14 LPA, $60/hr"
                        className="w-full pl-8 pr-3 py-2 text-sm border border-line rounded-md focus:outline-none focus:ring-2 focus:ring-primary/40"
                      />
                    </div>
                  </div>

                  {(c.source === 'Referral' || c.referrer_email || c.referrer_name) && (
                    <div className="rounded-md bg-emerald-50 border border-emerald-200 p-3">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 mb-1.5 flex items-center gap-1">
                        <UserPlus size={11} /> Referred by
                      </div>
                      {c.referrer_email && (
                        <div className="mb-2 bg-surface rounded-md border border-emerald-200 px-2.5 py-1.5">
                          <TaIdentity email={c.referrer_email} avatarSize={26} nameSize="text-xs" showEmail />
                        </div>
                      )}
                      <input
                        value={c.referrer_email ?? ''}
                        onChange={(e) => onChange({ referrer_email: e.target.value.trim().toLowerCase() || undefined })}
                        placeholder="employee@simpliigence.com"
                        className="w-full border border-emerald-300 rounded-md px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-300 mb-1 bg-surface"
                      />
                      <input
                        value={c.referrer_name ?? ''}
                        onChange={(e) => onChange({ referrer_name: e.target.value || undefined })}
                        placeholder="Referrer name (optional)"
                        className="w-full border border-emerald-300 rounded-md px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-300 bg-surface"
                      />
                      {c.referred_at && (
                        <p className="text-[10px] text-muted mt-1">
                          Referred on {new Date(c.referred_at).toLocaleDateString()}
                        </p>
                      )}
                    </div>
                  )}
                </section>
              </div>

              {/* AI call history + latest transcript */}
              <CallHistoryPanel candidateId={c.id} />

            </div>
          </td>
        </tr>
      )}
    </>
  );
}

type BulkRowStatus = 'pending' | 'uploading' | 'parsing' | 'retrying' | 'done' | 'failed' | 'duplicate';
interface BulkRow {
  filename: string;
  status: BulkRowStatus;
  name?: string;
  email?: string;
  error?: string;
  /** Set once the file is in storage, so a retry re-parses without re-uploading. */
  candidateId?: string;
  resumePath?: string;
  /** Duplicate handling — what we parsed and who it collides with. */
  duplicates?: CandidateDuplicate[];
  parsedPatch?: Partial<StaffingCandidate>;
  resolution?: 'updated-existing' | 'added-anyway';
}

/* ── Bulk resume import dialog ──
 *
 * Drag-drop N resumes (PDF, Word .doc/.docx, RTF, .txt). Pick a requisition
 * and owning TA. Each file:
 *   1. addCandidate({...}) creates a row with a placeholder name (the filename)
 *   2. uploadCandidateResume uploads the file to storage
 *   3. parseCandidateResume fires the edge function — Claude extracts identity
 *      + skills + summary and writes back into the row (only filling blanks).
 *   4. The parsed email / phone / LinkedIn are checked against the database.
 *      A match means the profile already exists: the new row is withdrawn and
 *      the file is flagged Duplicate, with "Update existing" (attach this
 *      resume to the existing profile) or "Add anyway".
 *
 * Large batches: transient failures (rate limits, 5xx, timeouts, network)
 * retry with backoff; anything still failing can be retried from the footer
 * without re-uploading. Closing the tab mid-run asks for confirmation.
 */
/** How many resume parses run concurrently. Kept below Anthropic's per-minute
 *  ceiling so a several-hundred-file batch doesn't cascade into 429s. */
const BULK_CONCURRENCY = 4;
const BULK_MAX_ATTEMPTS = 4;
/** Rough per-resume cost (USD) used for the live estimate. */
const COST_PER_RESUME_USD = 0.025;

const isTransient = (msg: string) =>
  /(429|rate.?limit|overloaded|529|50[0234]|timeout|timed out|failed to fetch|network|edge function returned a non-2xx|claude api failed|fetch failed|ECONNRESET)/i.test(msg);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function BulkImportDialog({ requisitions, accountName, defaultOwner, onClose, initialFiles, initialRequisitionId, initialSource, autoStart }: {
  requisitions: { id: string; title: string; account_id: string }[];
  accountName: (rid: string) => string;
  defaultOwner: string;
  onClose: () => void;
  /** Single-resume "Add candidate" path: pre-load files and run immediately. */
  initialFiles?: File[];
  initialRequisitionId?: string;
  initialSource?: string;
  autoStart?: boolean;
}) {
  const { addCandidate, updateCandidate, removeCandidate } = useStaffingStore();
  const [requisitionId, setRequisitionId] = useState(initialRequisitionId || '');
  const [owner, setOwner] = useState(defaultOwner);
  const [source, setSource] = useState(initialSource || 'LinkedIn');
  const [files, setFiles] = useState<File[]>(initialFiles || []);
  const isSingle = !!autoStart && (initialFiles?.length ?? 0) === 1;
  const [results, setResults] = useState<BulkRow[]>([]);
  const [running, setRunning] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [skippedOnDrop, setSkippedOnDrop] = useState(0);
  /** Tick once a second while running so the elapsed / ETA labels stay live. */
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    // Leaving the page mid-run orphans half-processed rows — ask first.
    const guard = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', guard);
    return () => { clearInterval(id); window.removeEventListener('beforeunload', guard); };
  }, [running]);

  const canStart = files.length > 0 && !running;

  const handleDrop = (incoming: FileList | null) => {
    if (!incoming) return;
    const all = Array.from(incoming);
    const arr = all.filter((f) => RESUME_EXT_RE.test(f.name));
    setSkippedOnDrop((n) => n + (all.length - arr.length));
    if (arr.length === 0) return;
    // The same file dropped twice (same name + size) is only processed once.
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}|${f.size}`));
      return [...prev, ...arr.filter((f) => {
        const k = `${f.name}|${f.size}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })];
    });
  };

  const removeFile = (idx: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== idx));
  };

  /** Parse with retry/backoff on transient errors. */
  const parseWithRetry = async (candidateId: string, onRetry: () => void) => {
    let last = '';
    for (let attempt = 1; attempt <= BULK_MAX_ATTEMPTS; attempt++) {
      // eslint-disable-next-line no-await-in-loop
      const parsed = await db.parseCandidateResume(candidateId);
      if (parsed.ok) return parsed;
      last = parsed.error;
      if (!isTransient(last) || attempt === BULK_MAX_ATTEMPTS) break;
      onRetry();
      // eslint-disable-next-line no-await-in-loop
      await sleep(2000 * 2 ** (attempt - 1) + Math.random() * 1000);
    }
    return { ok: false as const, error: last };
  };

  const processOne = async (file: File, row: BulkRow, updateRow: (patch: Partial<BulkRow>) => void) => {
    try {
      let candidateId = row.candidateId;
      let resumePath = row.resumePath;
      const placeholder = file.name.replace(RESUME_EXT_RE, '');

      if (!candidateId || !resumePath) {
        updateRow({ status: 'uploading', error: undefined });
        const created = addCandidate({
          requisition_id: requisitionId || '',
          name: placeholder,
          experience: '',
          stage: 'Submitted',
          submit_date: new Date().toISOString().slice(0, 10),
          feedback: '',
          source,
          email: '',
          phone: '',
          owning_ta_email: owner || undefined,
        });
        candidateId = created.id;
        let up: Awaited<ReturnType<typeof db.uploadCandidateResume>> = { error: 'not attempted' };
        for (let attempt = 1; attempt <= 3; attempt++) {
          // eslint-disable-next-line no-await-in-loop
          up = await db.uploadCandidateResume(created.id, file);
          if (!('error' in up)) break;
          // eslint-disable-next-line no-await-in-loop
          await sleep(1500 * attempt);
        }
        if ('error' in up) {
          removeCandidate(created.id);
          updateRow({ status: 'failed', error: `Upload failed: ${up.error}`, candidateId: undefined });
          return;
        }
        resumePath = up.path;
        updateCandidate(created.id, {
          resume_url: up.path,
          resume_filename: up.filename,
          resume_uploaded_at: new Date().toISOString(),
        });
        updateRow({ candidateId, resumePath });
      }

      updateRow({ status: 'parsing', error: undefined });
      const parsed = await parseWithRetry(candidateId, () => updateRow({ status: 'retrying' }));
      if (!parsed.ok) {
        updateRow({ status: 'failed', error: parsed.error });
        return;
      }
      const patch: Partial<StaffingCandidate> = {
        skills: parsed.skills,
        profile_summary: parsed.summary,
        parsed_at: parsed.parsedAt,
      };
      if (parsed.fullName) patch.name = parsed.fullName;
      if (parsed.email) patch.email = parsed.email;
      if (parsed.phone) patch.phone = parsed.phone;
      if (parsed.linkedinUrl) patch.linkedin_url = parsed.linkedinUrl;
      if (parsed.location) patch.location = parsed.location;
      if (parsed.currentTitle) patch.experience = parsed.currentTitle;

      // Duplicate check — does this person already exist?
      const dups = await db.findCandidateDuplicates({
        email: parsed.email, phone: parsed.phone, linkedinUrl: parsed.linkedinUrl, excludeId: candidateId,
      });
      if (dups.length > 0) {
        // Withdraw the new row; keep the uploaded file so "Update existing" /
        // "Add anyway" can use it without another parse.
        removeCandidate(candidateId);
        updateRow({
          status: 'duplicate',
          name: parsed.fullName || placeholder,
          email: parsed.email,
          duplicates: dups,
          parsedPatch: { ...patch, resume_url: resumePath, resume_filename: file.name },
          candidateId: undefined,
        });
        return;
      }

      updateCandidate(candidateId, patch);
      updateRow({ status: 'done', name: parsed.fullName || placeholder, email: parsed.email });
    } catch (e) {
      updateRow({ status: 'failed', error: (e as Error).message });
    }
  };

  const updateRowAt = (idx: number, patch: Partial<BulkRow>) => {
    setResults((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  /** Run the worker pool over the given row indexes. */
  const runPool = async (indexes: number[], rows: BulkRow[]) => {
    setRunning(true);
    setStartedAt((t) => t ?? Date.now());
    let next = 0;
    const worker = async () => {
      while (next < indexes.length) {
        const idx = indexes[next];
        next += 1;
        // eslint-disable-next-line no-await-in-loop
        await processOne(files[idx], rows[idx], (patch) => updateRowAt(idx, patch));
      }
    };
    await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, indexes.length) }, () => worker()));
    setRunning(false);
  };

  const start = async () => {
    if (!canStart) return;
    const initial: BulkRow[] = files.map((f) => ({ filename: f.name, status: 'pending' }));
    setResults(initial);
    await runPool(initial.map((_, i) => i), initial);
  };
  // Single-resume path: kick off as soon as the dialog mounts (once).
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStart || autoStarted.current || files.length === 0) return;
    autoStarted.current = true;
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  const retryFailed = async () => {
    const idxs = results.map((r, i) => (r.status === 'failed' ? i : -1)).filter((i) => i >= 0);
    if (idxs.length === 0) return;
    await runPool(idxs, results);
  };

  /** Duplicate → attach this resume (and fresh skills/summary) to the existing profile. */
  const updateExisting = async (idx: number) => {
    const r = results[idx];
    const target = r.duplicates?.[0];
    if (!target || !r.parsedPatch) return;
    const patch = {
      resume_url: r.parsedPatch.resume_url,
      resume_filename: r.parsedPatch.resume_filename,
      resume_uploaded_at: new Date().toISOString(),
      skills: r.parsedPatch.skills,
      profile_summary: r.parsedPatch.profile_summary,
      parsed_at: r.parsedPatch.parsed_at,
    };
    const inStore = useStaffingStore.getState().candidates.some((c) => c.id === target.id);
    if (inStore) {
      updateCandidate(target.id, patch);
    } else {
      const err = await db.patchIndiaCandidate(target.id, patch);
      if (err) { updateRowAt(idx, { error: `Update failed: ${err}` }); return; }
    }
    updateRowAt(idx, { resolution: 'updated-existing', error: undefined });
  };

  /** Duplicate → create a new profile regardless. */
  const addAnyway = (idx: number) => {
    const r = results[idx];
    if (!r.parsedPatch) return;
    addCandidate({
      requisition_id: requisitionId || '',
      name: r.name || r.filename.replace(RESUME_EXT_RE, ''),
      experience: '',
      stage: 'Submitted',
      submit_date: new Date().toISOString().slice(0, 10),
      feedback: '',
      source,
      email: '',
      phone: '',
      owning_ta_email: owner || undefined,
      ...r.parsedPatch,
      resume_uploaded_at: new Date().toISOString(),
    });
    updateRowAt(idx, { resolution: 'added-anyway' });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={running ? undefined : onClose}>
      <div className="bg-surface rounded-xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-line/60 flex items-center justify-between">
          <div>
            <div className="text-sm font-semibold text-ink">{isSingle ? 'Add candidate from resume' : 'Bulk import resumes'}</div>
            <div className="text-[11px] text-muted mt-0.5">Drop resumes — PDF, Word (.doc / .docx), RTF or .txt. Each is parsed and checked for an existing profile before a candidate row is created.</div>
          </div>
          <button onClick={onClose} disabled={running} className="text-muted/70 hover:text-ink/80 text-xl leading-none disabled:opacity-40">×</button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          {/* Settings applied to every imported candidate */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Requisition (optional)</label>
              <select
                value={requisitionId}
                onChange={(e) => setRequisitionId(e.target.value)}
                disabled={running}
                className="w-full border border-line rounded-md px-3 py-2 text-sm bg-surface disabled:bg-surface-2/70"
              >
                <option value="">Unassigned (attach later)</option>
                {requisitions.map((r) => (
                  <option key={r.id} value={r.id}>{r.title} — {accountName(r.id)}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Owning TA</label>
              <input
                value={owner}
                onChange={(e) => setOwner(e.target.value.toLowerCase())}
                disabled={running}
                placeholder="ta@simpliigence.com"
                className="w-full border border-line rounded-md px-3 py-2 text-sm disabled:bg-surface-2/70"
              />
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Source</label>
              <select
                value={source}
                onChange={(e) => setSource(e.target.value)}
                disabled={running}
                className="w-full border border-line rounded-md px-3 py-2 text-sm bg-surface disabled:bg-surface-2/70"
              >
                {SOURCE_OPTIONS.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
          </div>

          {/* Drop zone */}
          {!running && results.length === 0 && (
            <label
              onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
              onDrop={(e) => { e.preventDefault(); e.stopPropagation(); handleDrop(e.dataTransfer.files); }}
              className="block border-2 border-dashed border-line rounded-lg p-6 text-center cursor-pointer hover:bg-surface-2/70 hover:border-primary/50"
            >
              <UploadCloud size={28} className="text-muted/70 mx-auto mb-2" />
              <div className="text-sm text-ink/80 font-medium">Drop PDF / Word / RTF / .txt resumes here</div>
              <div className="text-[11px] text-muted mt-1">or click to pick — you can add hundreds at once</div>
              {skippedOnDrop > 0 && (
                <div className="text-[11px] text-amber-700 mt-1">{skippedOnDrop} file{skippedOnDrop === 1 ? '' : 's'} skipped — not a resume format we read</div>
              )}
              <input
                type="file"
                multiple
                accept={RESUME_ACCEPT}
                className="hidden"
                onChange={(e) => handleDrop(e.target.files)}
              />
            </label>
          )}

          {/* Live progress bar (while running or after a run) */}
          {results.length > 0 && (() => {
            const total = results.length;
            const done = results.filter((r) => r.status === 'done').length;
            const failed = results.filter((r) => r.status === 'failed').length;
            const duplicate = results.filter((r) => r.status === 'duplicate').length;
            const completed = done + failed + duplicate;
            const inFlight = results.filter((r) => r.status === 'uploading' || r.status === 'parsing' || r.status === 'retrying').length;
            const pct = Math.round((completed / total) * 100);
            const elapsedMs = startedAt ? Date.now() - startedAt : 0;
            const fmt = (ms: number) => {
              const s = Math.floor(ms / 1000);
              const m = Math.floor(s / 60);
              return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
            };
            const avgPerItemMs = completed > 0 ? elapsedMs / completed : 0;
            const remaining = total - completed;
            // With BULK_CONCURRENCY in flight, remaining wall-clock ≈
            //   ceil(remaining / concurrency) × avg-per-item
            const etaMs = avgPerItemMs > 0 && remaining > 0
              ? Math.ceil(remaining / BULK_CONCURRENCY) * avgPerItemMs
              : 0;
            const costSoFar = (done + duplicate) * COST_PER_RESUME_USD;
            const costRemaining = remaining * COST_PER_RESUME_USD;
            return (
              <div className="rounded-lg bg-surface-2/70 border border-line p-3 space-y-2">
                <div className="flex items-center justify-between text-[11px] text-muted">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-ink">
                      {completed} of {total}
                    </span>
                    <span>·</span>
                    <span className="text-emerald-700">{done} parsed</span>
                    {duplicate > 0 && <><span>·</span><span className="text-amber-700">{duplicate} already exist</span></>}
                    {failed > 0 && <><span>·</span><span className="text-red-700">{failed} failed</span></>}
                    {inFlight > 0 && <><span>·</span><span className="text-sky-700">{inFlight} in flight</span></>}
                  </div>
                  <div className="text-muted tabular-nums">
                    {running ? <>elapsed {fmt(elapsedMs)}{etaMs > 0 && ` · ETA ~${fmt(etaMs)}`}</> : <>completed in {fmt(elapsedMs)}</>}
                  </div>
                </div>
                <div className="h-2 bg-line/60 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-emerald-500 transition-all duration-300"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div className="text-[10px] text-muted tabular-nums">
                  est. spent ${costSoFar.toFixed(2)}{remaining > 0 && ` · est. remaining $${costRemaining.toFixed(2)}`}
                  <span className="ml-1 text-muted/70">(prompt-cached calls run cheaper — these are upper bounds)</span>
                </div>
              </div>
            );
          })()}

          {/* File list / progress */}
          {(files.length > 0 || results.length > 0) && (
            <div className="border border-line rounded-lg overflow-hidden">
              <div className="px-3 py-2 bg-surface-2/70 text-[11px] font-semibold uppercase tracking-wider text-muted flex items-center justify-between">
                <span>{(results.length || files.length)} file{(results.length || files.length) === 1 ? '' : 's'}</span>
                {!running && results.length === 0 && (
                  <button onClick={() => setFiles([])} className="text-[11px] text-muted/70 hover:text-ink/80">Clear all</button>
                )}
              </div>
              <ul className="divide-y divide-line/60 max-h-72 overflow-y-auto">
                {(results.length > 0
                  ? results
                  : files.map<BulkRow>((f) => ({ filename: f.name, status: 'pending' }))
                ).map((r, idx) => (
                  <li key={idx} className="px-3 py-2 text-xs flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <StatusIcon status={r.status} />
                      <div className="min-w-0">
                        <div className="text-ink truncate" title={r.filename}>{r.filename}</div>
                        {('name' in r && r.name) && (
                          <div className="text-[11px] text-muted truncate">
                            → {r.name}{r.email ? ` · ${r.email}` : ''}
                          </div>
                        )}
                        {('error' in r && r.error) && (
                          <div className="text-[11px] text-red-700 italic truncate" title={r.error}>{r.error}</div>
                        )}
                        {r.status === 'duplicate' && r.duplicates && (
                          <div className="mt-1 rounded bg-amber-50 border border-amber-200 px-2 py-1 text-[11px] text-amber-900 whitespace-normal">
                            <div className="font-semibold">Profile already exists</div>
                            {r.duplicates.map((d) => (
                              <div key={d.id}>→ {describeDuplicate(d)}</div>
                            ))}
                            {r.resolution ? (
                              <div className="mt-1 text-emerald-700 font-medium">
                                {r.resolution === 'updated-existing' ? '✓ Resume attached to the existing profile' : '✓ Added as a new profile'}
                              </div>
                            ) : (
                              <div className="mt-1 flex gap-3">
                                <button type="button" onClick={() => updateExisting(idx)} disabled={running}
                                        className="font-semibold text-primary hover:underline disabled:opacity-40">
                                  Update existing with this resume
                                </button>
                                <button type="button" onClick={() => addAnyway(idx)} disabled={running}
                                        className="text-muted hover:text-ink hover:underline disabled:opacity-40">
                                  Add anyway
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                    {results.length === 0 && (
                      <button onClick={() => removeFile(idx)} className="text-muted/70 hover:text-red-700" title="Remove">
                        <X size={12} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-line/60 flex items-center justify-between bg-surface-2/70">
          <div className="text-[11px] text-muted">
            {results.length > 0 && !running && (
              <>
                <strong className="text-emerald-700">{results.filter((r) => r.status === 'done').length} created</strong>
                {results.some((r) => r.status === 'duplicate') && (
                  <span className="ml-2 text-amber-700">· {results.filter((r) => r.status === 'duplicate').length} duplicates held</span>
                )}
                {results.some((r) => r.status === 'failed') && (
                  <span className="ml-2 text-red-700">· {results.filter((r) => r.status === 'failed').length} failed</span>
                )}
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              disabled={running}
              className="text-xs font-semibold text-muted hover:text-ink px-3 py-2 disabled:opacity-40"
            >
              {results.length > 0 && !running ? 'Close' : 'Cancel'}
            </button>
            {results.length > 0 && !running && results.some((r) => r.status === 'failed') && (
              <button
                onClick={retryFailed}
                className="text-xs font-semibold border border-line bg-surface text-ink px-3 py-2 rounded-md hover:bg-surface-2"
              >
                Retry {results.filter((r) => r.status === 'failed').length} failed
              </button>
            )}
            {results.length === 0 ? (
              <button
                onClick={start}
                disabled={!canStart}
                className="text-xs font-semibold bg-primary text-white px-4 py-2 rounded-md hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
              >
                <Sparkles size={12} /> Parse {files.length || ''} file{files.length === 1 ? '' : 's'}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Inline owner cell — shows the assigned TA's name + avatar in display mode,
 *  becomes a typeable input when clicked. Hits Save on blur. */
function OwnerCell({ email, onChange }: { email: string; onChange: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(email);
  const directory = useAuthStore((s) => s.directory);
  const allEmails = Object.keys(directory);

  useEffect(() => { setDraft(email); }, [email]);

  if (editing) {
    return (
      <input
        autoFocus
        list="owner-cell-emails"
        value={draft}
        onChange={(e) => setDraft(e.target.value.toLowerCase())}
        onBlur={() => {
          setEditing(false);
          if (draft !== email) onChange(draft);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') { setDraft(email); setEditing(false); }
        }}
        placeholder="ta@simpliigence.com"
        className="text-xs bg-surface border border-line px-2 py-1 rounded focus:outline-none focus:ring-2 focus:ring-primary/40 w-44"
      />
    );
  }

  if (!email) {
    return (
      <button
        type="button"
        onClick={() => setEditing(true)}
        className="text-[11px] text-muted/70 italic hover:text-ink/80 hover:bg-surface-2/70 rounded px-1.5 py-0.5"
      >
        Unassigned — assign…
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setEditing(true)}
        className="hover:bg-surface-2/70 rounded px-1 py-0.5 -mx-1"
        title="Click to change"
      >
        <TaIdentity email={email} avatarSize={22} nameSize="text-xs" />
      </button>
      {/* Shared datalist for known TA emails — populated once per render */}
      <datalist id="owner-cell-emails">
        {allEmails.map((e) => <option key={e} value={e} />)}
      </datalist>
    </>
  );
}

/* ── Outbound AI calling ──
 *  CallControls — 📞 button + status pill on each candidate row.
 *  CallModal     — picks a template, confirms phone + consent, fires.
 *  CallHistoryPanel — transcript + extracted answers inside the row's
 *                    expanded detail.
 */

const CALL_STATUS_PILL: Record<CandidateCall['status'], { label: string; cls: string }> = {
  queued:        { label: 'Queued',      cls: 'bg-surface-2 text-muted' },
  dialing:       { label: 'Dialing…',    cls: 'bg-amber-100 text-amber-800' },
  ringing:       { label: 'Ringing…',    cls: 'bg-amber-100 text-amber-800' },
  'in-progress': { label: 'Talking',     cls: 'bg-sky-100 text-sky-800' },
  completed:     { label: 'Done',        cls: 'bg-emerald-100 text-emerald-800' },
  'no-answer':   { label: 'No answer',   cls: 'bg-line/60 text-ink/80' },
  failed:        { label: 'Failed',      cls: 'bg-red-100 text-red-700' },
  cancelled:     { label: 'Cancelled',   cls: 'bg-surface-2 text-muted' },
};

function CallControls({ candidate }: { candidate: StaffingCandidate }) {
  // Subscribe to the raw `calls` array (stable reference unless it changes),
  // then derive the latest one for this candidate via useMemo. Avoids running
  // `.filter().sort()` inside the Zustand selector, which would return a new
  // value each call and (in combination with realtime store updates) was
  // suspected of the infinite-render bug on /candidates.
  const allCalls = useCallsStore((s) => s.calls);
  const latestCall = useMemo(() => {
    const matching = allCalls.filter((c) => c.candidateId === candidate.id);
    if (matching.length === 0) return undefined;
    return matching.reduce((acc, c) => (c.createdAt > acc.createdAt ? c : acc));
  }, [allCalls, candidate.id]);
  const templates = useCallsStore((s) => s.templates);
  const [modalOpen, setModalOpen] = useState(false);

  const isActive = !!latestCall && ACTIVE_CALL_STATUSES.includes(latestCall.status);
  const pill = latestCall ? CALL_STATUS_PILL[latestCall.status] : null;

  return (
    <>
      <button
        type="button"
        onClick={() => setModalOpen(true)}
        disabled={isActive || !candidate.phone}
        title={
          !candidate.phone
            ? 'Add a phone number on the candidate first'
            : isActive
              ? 'A call is already in progress — wait for it to finish'
              : 'Start an AI screening call to this candidate'
        }
        className="inline-flex items-center gap-1 text-[11px] text-emerald-700 hover:text-emerald-900 underline underline-offset-2 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {isActive
          ? <Loader2 size={12} className="animate-spin" />
          : <PhoneOutgoing size={12} />}
        Call
      </button>
      {pill && (
        <span
          className={`text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded-full ${pill.cls}`}
          title={`Last call: ${pill.label}${latestCall?.endedAt ? ' · ' + new Date(latestCall.endedAt).toLocaleString() : ''}`}
        >
          {pill.label}
        </span>
      )}
      {modalOpen && (
        <CallModal
          candidate={candidate}
          templates={templates.filter((t) => t.active)}
          onClose={() => setModalOpen(false)}
        />
      )}
    </>
  );
}

function CallModal({ candidate, templates, onClose }: {
  candidate: StaffingCandidate;
  templates: CallTemplate[];
  onClose: () => void;
}) {
  const currentUser = useAuthStore((s) => s.currentUser);
  const startCall = useCallsStore((s) => s.startCall);
  const [templateId, setTemplateId] = useState<string>(templates[0]?.id ?? 'tmpl-india-v1');
  const [roleTitle, setRoleTitle] = useState('');
  const [phone, setPhone] = useState(candidate.phone || '');
  const [consent, setConsent] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tpl = templates.find((t) => t.id === templateId);
  const canStart = !!phone.trim() && consent && !starting;

  const handleStart = async () => {
    if (!canStart) return;
    setError(null);
    setStarting(true);
    try {
      const res = await startCall({
        candidateId: candidate.id,
        templateId,
        roleTitle: roleTitle.trim() || undefined,
        triggeredBy: currentUser?.email ?? undefined,
      });
      if (res.ok) onClose();
      else setError(res.error);
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="bg-surface rounded-xl shadow-xl w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-line/60 flex items-center justify-between">
          <div>
            <div className="text-sm font-semibold text-ink">📞 Call {candidate.name || 'candidate'}</div>
            <div className="text-[11px] text-muted mt-0.5">Outbound AI screening via Vapi</div>
          </div>
          <button onClick={onClose} className="text-muted/70 hover:text-ink/80 text-xl leading-none">×</button>
        </div>
        <div className="p-5 space-y-3">
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Template</label>
            <select
              value={templateId}
              onChange={(e) => setTemplateId(e.target.value)}
              className="w-full border border-line rounded-md px-3 py-2 text-sm bg-surface"
            >
              {templates.length === 0 && <option value="tmpl-india-v1">India · Candidate Screening v1</option>}
              {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            {tpl && (
              <p className="text-[10px] text-muted mt-1">
                {tpl.questions.length} question{tpl.questions.length === 1 ? '' : 's'} · ~3–5 min call
              </p>
            )}
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Role title (optional)</label>
            <input
              type="text"
              value={roleTitle}
              onChange={(e) => setRoleTitle(e.target.value)}
              placeholder="e.g. Senior Salesforce Developer"
              className="w-full border border-line rounded-md px-3 py-2 text-sm"
            />
            <p className="text-[10px] text-muted mt-1">Used in the AI's opening line.</p>
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Phone</label>
            <input
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+91 …"
              className="w-full border border-line rounded-md px-3 py-2 text-sm tabular-nums"
            />
            <p className="text-[10px] text-muted mt-1">10-digit Indian numbers auto-prefix +91.</p>
          </div>
          <label className="flex items-start gap-2 text-[11px] text-ink/80 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              I confirm the candidate consented to screening calls when they shared their resume / applied. The opening line will disclose this is an AI assistant and the call is being recorded.
            </span>
          </label>
          {error && (
            <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">{error}</div>
          )}
        </div>
        <div className="px-5 py-3 border-t border-line/60 bg-surface-2/70 flex items-center justify-end gap-2">
          <button onClick={onClose} className="text-xs font-semibold text-muted hover:text-ink px-3 py-2">Cancel</button>
          <button
            onClick={handleStart}
            disabled={!canStart}
            className="text-xs font-semibold bg-emerald-600 text-white px-4 py-2 rounded-md hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
          >
            <PhoneCall size={12} /> {starting ? 'Dialing…' : 'Start call'}
          </button>
        </div>
      </div>
    </div>
  );
}

function CallHistoryPanel({ candidateId }: { candidateId: string }) {
  // Same pattern as CallControls — subscribe to stable `calls`, filter via useMemo.
  const allCalls = useCallsStore((s) => s.calls);
  const calls = useMemo(
    () => allCalls.filter((c) => c.candidateId === candidateId),
    [allCalls, candidateId],
  );
  if (calls.length === 0) return null;
  const latest = [...calls].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
  const pill = CALL_STATUS_PILL[latest.status];
  return (
    <section className="rounded-lg border border-line bg-surface-2/60 p-4">
      <div className="flex items-center justify-between mb-2">
        <div className="text-[10px] font-bold uppercase tracking-wider text-muted">Latest AI call</div>
        <span className={`text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded-full ${pill.cls}`}>
          {pill.label}
        </span>
      </div>
      <div className="text-[11px] text-muted mb-3">
        Triggered by <span className="font-medium">{latest.triggeredBy || '—'}</span>
        {latest.startedAt && ` · ${new Date(latest.startedAt).toLocaleString()}`}
        {latest.durationSec != null && ` · ${Math.round(latest.durationSec)}s`}
        {latest.costUsd != null && ` · $${latest.costUsd.toFixed(3)}`}
      </div>
      {latest.errorMsg && (
        <div className="text-[11px] text-red-700 mb-2 italic">{latest.errorMsg}</div>
      )}
      {latest.extractedAnswers && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
          {[
            ['Employer', latest.extractedAnswers.current_employer],
            ['Location', latest.extractedAnswers.current_location],
            ['Relocate?', latest.extractedAnswers.willing_to_relocate == null ? '' : (latest.extractedAnswers.willing_to_relocate ? 'Yes' : 'No')],
            ['Current CTC', latest.extractedAnswers.current_ctc_inr ? `₹${(latest.extractedAnswers.current_ctc_inr / 100000).toFixed(1)} LPA` : ''],
            ['Expected CTC', latest.extractedAnswers.expected_ctc_inr ? `₹${(latest.extractedAnswers.expected_ctc_inr / 100000).toFixed(1)} LPA` : ''],
            ['Notice', latest.extractedAnswers.notice_period_days != null ? `${latest.extractedAnswers.notice_period_days} days` : ''],
            ['Engagement', latest.extractedAnswers.engagement || ''],
          ].filter(([, v]) => v).map(([label, value]) => (
            <div key={label as string} className="bg-surface rounded border border-line px-2 py-1.5">
              <div className="text-[9px] uppercase tracking-wider text-muted">{label}</div>
              <div className="text-xs font-medium text-ink mt-0.5">{value as string}</div>
            </div>
          ))}
        </div>
      )}
      {latest.extractedAnswers?.overall_summary && (
        <p className="text-xs text-ink/80 italic border-l-4 border-emerald-400 pl-3 mb-3">
          {latest.extractedAnswers.overall_summary}
        </p>
      )}
      {latest.transcript && (
        <details>
          <summary className="text-[11px] text-muted cursor-pointer hover:text-ink">
            Show transcript ({latest.transcript.length.toLocaleString()} chars)
          </summary>
          <pre className="mt-2 text-[11px] text-ink/80 bg-surface border border-line rounded p-3 max-h-72 overflow-y-auto whitespace-pre-wrap font-mono">{latest.transcript}</pre>
        </details>
      )}
      {latest.recordingUrl && (
        <div className="mt-2">
          <audio controls src={latest.recordingUrl} className="w-full h-8" />
        </div>
      )}
      {calls.length > 1 && (
        <div className="text-[10px] text-muted/70 mt-2">{calls.length} total calls to this candidate</div>
      )}
    </section>
  );
}


function StatusIcon({ status }: { status: BulkRowStatus }) {
  if (status === 'pending')  return <FileText size={14} className="text-muted/70 flex-shrink-0" />;
  if (status === 'uploading') return <Loader2 size={14} className="text-sky-500 animate-spin flex-shrink-0" />;
  if (status === 'parsing')  return <Loader2 size={14} className="text-amber-500 animate-spin flex-shrink-0" />;
  if (status === 'retrying') return <Loader2 size={14} className="text-orange-500 animate-spin flex-shrink-0" />;
  if (status === 'done')     return <CheckCircle size={14} className="text-emerald-600 flex-shrink-0" />;
  if (status === 'duplicate') return <UsersIcon size={14} className="text-amber-600 flex-shrink-0" />;
  return <AlertCircle size={14} className="text-red-600 flex-shrink-0" />;
}

/* ── Add referral dialog ──
 *  Quick way for a TA (or admin) to capture an employee referral. Creates a
 *  candidate row with source='Referral' + referrer fields populated.
 */
function AddReferralDialog({ requisitions, accountName, defaultOwner, onClose, onSubmit }: {
  requisitions: { id: string; title: string; account_id: string }[];
  accountName: (rid: string) => string;
  defaultOwner: string;
  onClose: () => void;
  onSubmit: (input: Omit<StaffingCandidate, 'id' | 'created_at' | 'updated_at'>) => void;
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [linkedinUrl, setLinkedinUrl] = useState('');
  const [requisitionId, setRequisitionId] = useState('');
  const [referrerEmail, setReferrerEmail] = useState('');
  const [referrerName, setReferrerName] = useState('');
  const [expectedSalary, setExpectedSalary] = useState('');
  const [availability, setAvailability] = useState<AvailabilityKind[]>(['full_time']);
  const [notes, setNotes] = useState('');

  const canSubmit = name.trim() && referrerEmail.trim();

  const handleSubmit = () => {
    if (!canSubmit) return;
    onSubmit({
      requisition_id: requisitionId || '',
      name: name.trim(),
      experience: '',
      stage: 'Submitted',
      submit_date: new Date().toISOString().slice(0, 10),
      feedback: notes.trim(),
      source: 'Referral',
      email: email.trim().toLowerCase(),
      phone: phone.trim(),
      owning_ta_email: defaultOwner || undefined,
      linkedin_url: linkedinUrl.trim() || undefined,
      referrer_email: referrerEmail.trim().toLowerCase(),
      referrer_name: referrerName.trim() || undefined,
      referred_at: new Date().toISOString().slice(0, 10),
      availability,
      expected_salary: expectedSalary.trim() || undefined,
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="bg-surface rounded-xl shadow-xl w-full max-w-xl max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-line/60 flex items-center justify-between">
          <div>
            <div className="text-sm font-semibold text-ink flex items-center gap-2">
              <UserPlus size={14} className="text-emerald-600" /> Add employee referral
            </div>
            <div className="text-[11px] text-muted mt-0.5">Capture a candidate referred by a Simpliigence employee.</div>
          </div>
          <button onClick={onClose} className="text-muted/70 hover:text-ink/80 text-xl leading-none">×</button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {/* Referrer */}
          <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 mb-2">Referred by</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Employee email *</label>
                <input
                  value={referrerEmail}
                  onChange={(e) => setReferrerEmail(e.target.value)}
                  placeholder="employee@simpliigence.com"
                  className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-300"
                />
              </div>
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Display name</label>
                <input
                  value={referrerName}
                  onChange={(e) => setReferrerName(e.target.value)}
                  placeholder="Optional"
                  className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-300"
                />
              </div>
            </div>
          </div>

          {/* Candidate */}
          <div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-ink/80 mb-2">Candidate</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Name *</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Jane Doe"
                  className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                />
              </div>
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Email</label>
                <input
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="jane@example.com"
                  className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                />
              </div>
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Phone</label>
                <input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+91 …"
                  className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                />
              </div>
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">LinkedIn URL</label>
                <input
                  value={linkedinUrl}
                  onChange={(e) => setLinkedinUrl(e.target.value)}
                  placeholder="https://linkedin.com/in/…"
                  className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                />
              </div>
            </div>
          </div>

          {/* Fit details */}
          <div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-ink/80 mb-2">Fit details</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Requisition (optional)</label>
                <select
                  value={requisitionId}
                  onChange={(e) => setRequisitionId(e.target.value)}
                  className="w-full border border-line rounded-md px-3 py-2 text-sm bg-surface"
                >
                  <option value="">Unassigned (attach later)</option>
                  {requisitions.map((r) => (
                    <option key={r.id} value={r.id}>{r.title} — {accountName(r.id)}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Expected salary</label>
                <input
                  value={expectedSalary}
                  onChange={(e) => setExpectedSalary(e.target.value)}
                  placeholder="e.g. 12-14 LPA, $60/hr"
                  className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1.5">Open to</label>
                <div className="flex items-center gap-2 flex-wrap">
                  {(['full_time', 'contracting'] as AvailabilityKind[]).map((kind) => {
                    const checked = availability.includes(kind);
                    return (
                      <label
                        key={kind}
                        className={`cursor-pointer text-xs font-semibold px-3 py-1.5 rounded-full border transition-colors ${
                          checked
                            ? 'bg-primary text-white border-primary'
                            : 'bg-surface text-muted border-line hover:border-primary hover:text-primary'
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="hidden"
                          checked={checked}
                          onChange={() => {
                            setAvailability((cur) =>
                              checked ? cur.filter((x) => x !== kind) : [...cur, kind],
                            );
                          }}
                        />
                        {AVAILABILITY_LABELS[kind]}
                      </label>
                    );
                  })}
                </div>
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted mb-1">Notes</label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Why this candidate? Notable strengths, recent role, etc."
                  className="w-full border border-line rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 resize-y"
                />
              </div>
            </div>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-line/60 flex items-center justify-end gap-2 bg-surface-2/70">
          <button
            onClick={onClose}
            className="text-xs font-semibold text-muted hover:text-ink px-3 py-2"
          >
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={!canSubmit}
            className="text-xs font-semibold bg-emerald-600 text-white px-4 py-2 rounded-md hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
          >
            <UserPlus size={12} /> Submit referral
          </button>
        </div>
      </div>
    </div>
  );
}
