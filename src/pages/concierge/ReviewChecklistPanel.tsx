import { useCallback, useEffect, useMemo, useState } from 'react';
import { SectionTools } from './TicketSection';
import { supabase } from '../../lib/supabase';
import { markdownToHtml, proseClass } from '../../lib/markdown';
import { Button } from '../../components/ui/Button';
import { Input, Textarea } from '../../components/ui/Input';
import { useConciergeStore } from '../../store/useConciergeStore';
import { useAuthStore } from '../../store/useAuthStore';
import {
  ListChecks, Loader2, Lock, Unlock, RotateCcw, Copy, Download, StickyNote, Users, History, BookOpen, CheckCircle2,
} from 'lucide-react';

/**
 * "Review fix" checklist on a Concierge ticket (spec: Review Fix checklist, 9 Dec 2026).
 *
 * Six stages; the AI proposes at each one (edge function concierge-review-checklist) and the
 * named reviewer decides every item before the next stage unlocks. Gates are enforced on the
 * server by the review_* database functions — this panel only shows state and calls them.
 * Changing an earlier stage clears the later ones (server side). Build reads the code from the org
 * login (or the attached metadata); deploy goes to a sandbox, or validates in production and, after
 * the approver's sign-off, promotes to production. Older note:
 * the Cockpit never writes to a client org; production stays locked until the named approver
 * (not the reviewer) records the change approval.
 *
 * Separate from the "Independent code review" (FixReviewPanel) and the deep dives, which it
 * reads as evidence and never changes.
 */

type Kind = 'analysis' | 'scope' | 'change' | 'test';
interface Session {
  id: string; ticket_id: string; stage: number; status: string; reviewer_email: string; approver_email: string | null;
  symptom_md: string | null; impact_md: string | null; kb_matches: { kb_id: string; ticket_number: string; why: string }[];
  scope_submitted_at: string | null; regression_context: string | null;
  deploy_target: string | null; deploy_status: 'not_deployed' | 'succeeded' | 'failed'; deploy_ref: string | null;
  deploy_log: string | null; deployed_by: string | null; deployed_at: string | null;
  prod_status: 'locked' | 'approved'; prod_approved_by: string | null; prod_approved_at: string | null; prod_ref: string | null;
  deploy_kind?: 'sandbox' | 'production_validation' | null;
  prod_deploy_status?: 'not_deployed' | 'succeeded' | 'failed'; prod_deploy_target?: string | null; prod_deploy_ref?: string | null;
  prod_deployed_by?: string | null; prod_deployed_at?: string | null;
  generating: string | null; generating_since: string | null; error: string | null; created_at: string;
}
interface Item {
  id: string; kind: Kind; code: string; title: string; body: string | null; area: string | null; severity: string | null;
  confidence: number | null; effort_hours: number | null; source_codes: string[]; origin: 'ai' | 'human';
  decision: string | null; note: string | null; decided_by: string | null; decided_at: string | null; sort: number;
}
interface Event { id: string; at: string; actor_type: 'ai' | 'human' | 'system'; actor: string | null; stage: number | null; action: string; detail: string | null }
interface Doc { id: string; version: number; doc_md: string; created_at: string; created_by: string | null }
interface BuildFile { path: string; action: 'modify' | 'create'; original: string | null; content: string }
interface Build {
  id: string; version: number; status: 'ready' | 'approved' | 'rejected'; summary_md: string | null; files: BuildFile[];
  test_classes: string[]; source_note: string | null; ai_assisted: boolean; reviewed_by: string | null; reviewed_at: string | null;
  review_note: string | null; created_at: string;
}
interface OrgCheck { name: string | null; type: string | null; isSandbox: boolean; production: boolean; username: string }
interface Deploy {
  id: string; build_id: string | null; kind?: 'build' | 'baseline'; check_only?: boolean; target?: 'sandbox' | 'production'; status: 'running' | 'succeeded' | 'failed'; org_name: string | null; org_type: string | null;
  sf_username: string | null; sf_deploy_id: string | null; test_level: string | null; tests_run: number | null; tests_failed: number | null;
  log: string; started_by: string | null; started_at: string; finished_at: string | null;
}

/** Line diff for the code review (LCS; falls back to "whole file" for very large files). */
function diffLines(a: string, b: string): { t: ' ' | '+' | '-'; l: string }[] {
  const A = a.split('\n'); const B = b.split('\n');
  if (A.length * B.length > 4_000_000) return [...A.map((l) => ({ t: '-' as const, l })), ...B.map((l) => ({ t: '+' as const, l }))];
  const n = A.length; const m = B.length;
  const L: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: { t: ' ' | '+' | '-'; l: string }[] = [];
  let i = 0; let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ t: ' ', l: A[i] }); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) { out.push({ t: '-', l: A[i++] }); } else { out.push({ t: '+', l: B[j++] }); }
  }
  while (i < n) out.push({ t: '-', l: A[i++] });
  while (j < m) out.push({ t: '+', l: B[j++] });
  return out;
}

/** Changed lines with 3 lines of context; long unchanged runs collapsed. */
function DiffView({ f }: { f: BuildFile }) {
  const ops = f.original == null ? f.content.split('\n').map((l) => ({ t: '+' as const, l })) : diffLines(f.original, f.content);
  const keep = ops.map((o, k) => o.t !== ' ' || ops.slice(Math.max(0, k - 3), k + 4).some((x) => x.t !== ' '));
  const rows: React.ReactNode[] = [];
  let skipped = 0;
  ops.forEach((o, k) => {
    if (!keep[k]) { skipped++; return; }
    if (skipped) { rows.push(<div key={`s${k}`} className="text-slate-400">… {skipped} unchanged lines</div>); skipped = 0; }
    rows.push(<div key={k} className={o.t === '+' ? 'bg-emerald-900/50 text-emerald-100' : o.t === '-' ? 'bg-red-900/50 text-red-100' : 'text-slate-300'}>{o.t} {o.l}</div>);
  });
  if (skipped) rows.push(<div key="end" className="text-slate-400">… {skipped} unchanged lines</div>);
  return <pre className="max-h-96 overflow-auto whitespace-pre rounded bg-slate-900 p-2 font-mono text-[11px] leading-4">{rows}</pre>;
}

const STAGES = ['Symptom & impact', 'Scope & impact', 'Proposed changes', 'Testing', 'Build & deploy', 'Design document'];
const GEN_LABEL: Record<string, string> = {
  analysis: 'Reading the ticket, diagnoses, deep dives and knowledge base for the top 3 root causes…',
  scope: 'Mapping the blast radius of the applicable root causes…',
  change: 'Proposing changes from what you verified…',
  test: 'Listing the tests the approved changes need…',
  document: 'Writing the design document and knowledge base entry…',
  build: 'Drafting the code change and its tests from the approved changes and the attached metadata…',
};
const fmt = (iso: string) => new Date(iso).toLocaleString();
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function Choice({ name, value, current, label, disabled, onPick }: {
  name: string; value: string; current: string | null; label: string; disabled: boolean; onPick: (v: string) => void;
}) {
  const on = current === value;
  return (
    <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-semibold ${on ? 'border-primary bg-primary/10 text-primary' : 'border-line bg-surface text-ink/80'} ${disabled ? 'cursor-not-allowed opacity-60' : ''}`}>
      <input type="radio" name={name} className="h-3.5 w-3.5" checked={on} disabled={disabled} onChange={() => onPick(value)} />
      {label}
    </label>
  );
}

const sevTone = (s: string | null) => s === 'High' ? 'bg-amber-100 text-amber-900' : s === 'Low' ? 'bg-surface-2 text-muted' : 'bg-sky-100 text-sky-900';

export function ReviewChecklistPanel({ ticketId, ticketNumber }: { ticketId: string; ticketNumber: string }) {
  const me = (useAuthStore((s) => s.currentUser)?.email ?? '').toLowerCase();
  const addInternalNote = useConciergeStore((s) => s.addInternalNote);

  const [session, setSession] = useState<Session | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [events, setEvents] = useState<Event[]>([]);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [builds, setBuilds] = useState<Build[]>([]);
  const [deploys, setDeploys] = useState<Deploy[]>([]);
  const [buildCtx, setBuildCtx] = useState('');
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [reviewNote, setReviewNote] = useState('');
  const [login, setLogin] = useState({ mode: 'saved', url: 'sandbox', username: '', password: '', token: '' });
  const [deploying, setDeploying] = useState(false);
  const [orgCheck, setOrgCheck] = useState<OrgCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [buildSrc, setBuildSrc] = useState<'org' | 'files'>('org');
  const [savedOrg, setSavedOrg] = useState<{ username: string | null; last_org_name: string | null } | null>(null);
  const [attachedCount, setAttachedCount] = useState(0);
  const [checkOnly, setCheckOnly] = useState(false);
  const [baselines, setBaselines] = useState<Deploy[]>([]);
  const [loadOnly, setLoadOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadedAt, setLoadedAt] = useState(0);
  const [view, setView] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [approver, setApprover] = useState('');
  const [editPeople, setEditPeople] = useState(false);
  const [peopleR, setPeopleR] = useState('');
  const [peopleA, setPeopleA] = useState('');
  const [ctx, setCtx] = useState<string | null>(null);
  const [newTest, setNewTest] = useState('');
  const [dep, setDep] = useState({ target: '', status: 'succeeded', ref: '', log: '' });
  const [prodRef, setProdRef] = useState('');
  const [isInternal, setIsInternal] = useState(false);
  const [docShown, setDocShown] = useState(0);
  const [showLog, setShowLog] = useState(false);
  const [copied, setCopied] = useState(false);
  const [noteState, setNoteState] = useState<'idle' | 'posting' | 'posted'>('idle');

  const load = useCallback(async () => {
    const { data: tk } = await supabase.from('tickets').select('account').eq('id', ticketId).maybeSingle();
    const acct = String((tk as { account?: string } | null)?.account ?? '').trim().toLowerCase();
    setIsInternal(/^simpliigence[\s_-]*internal$/.test(acct));
    if (acct) {
      const { data: oc } = await supabase.from('concierge_org_connections').select('sf_username, last_org_name').eq('account_key', acct).maybeSingle();
      setSavedOrg(oc ? { username: (oc as { sf_username: string | null }).sf_username, last_org_name: (oc as { last_org_name: string | null }).last_org_name } : null);
    } else setSavedOrg(null);
    const { count } = await supabase.from('ticket_attachments').select('id', { count: 'exact', head: true })
      .eq('ticket_id', ticketId).eq('is_inline', false);
    setAttachedCount(count ?? 0);
    const { data: bl } = await supabase.from('ticket_review_deploys').select('*')
      .eq('ticket_id', ticketId).eq('kind', 'baseline').order('started_at', { ascending: false }).limit(5);
    setBaselines((bl ?? []) as Deploy[]);
    const { data: ss } = await supabase.from('ticket_review_sessions').select('*')
      .eq('ticket_id', ticketId).neq('status', 'archived').order('created_at', { ascending: false }).limit(1);
    const s = (ss?.[0] as Session | undefined) ?? null;
    setSession(s);
    if (s) {
      const [it, ev, dc, bd, dp] = await Promise.all([
        supabase.from('ticket_review_items').select('*').eq('session_id', s.id).eq('superseded', false)
          .order('sort', { ascending: true }),
        supabase.from('ticket_review_events').select('*').eq('session_id', s.id).order('at', { ascending: false }),
        supabase.from('ticket_review_docs').select('*').eq('session_id', s.id).order('version', { ascending: false }),
        supabase.from('ticket_review_builds').select('*').eq('session_id', s.id).eq('superseded', false).order('version', { ascending: false }),
        supabase.from('ticket_review_deploys').select('*').eq('session_id', s.id).order('started_at', { ascending: false }).limit(10),
      ]);
      setBuilds((bd.data ?? []) as Build[]);
      setDeploys((dp.data ?? []) as Deploy[]);
      setItems((it.data ?? []) as Item[]);
      setEvents((ev.data ?? []) as Event[]);
      setDocs((dc.data ?? []) as Doc[]);
    } else { setItems([]); setEvents([]); setDocs([]); setBuilds([]); setDeploys([]); }
    setLoaded(true); setLoadedAt(Date.now());
  }, [ticketId]);

  // Load once the panel is shown (in a callback, so the first render is not redone at once).
  useEffect(() => {
    const t = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(t);
  }, [load]);

  // Poll while a deployment runs.
  const deployRunning = deploys.some((d) => d.status === 'running') || baselines.some((d) => d.status === 'running');
  useEffect(() => {
    if (!deployRunning) return;
    const t = setInterval(() => { void load(); }, 3000);
    return () => clearInterval(t);
  }, [deployRunning, load]);

  // Poll while the AI prepares a stage.
  useEffect(() => {
    if (!session?.generating) return;
    const t = setInterval(() => { void load(); }, 3000);
    return () => clearInterval(t);
  }, [session?.generating, load]);

  const kick = async (sessionId: string) => {
    const { error: err } = await supabase.functions.invoke('concierge-review-checklist', { body: { sessionId } });
    if (err) setError(`Could not start the AI step: ${err.message}. Use Retry.`);
  };

  const call = async (fn: string, args: Record<string, unknown>, thenKick = false) => {
    setBusy(true); setError(null);
    const { data, error: err } = await supabase.rpc(fn, args);
    if (err) { setBusy(false); setError(err.message); return null; }
    const sid = fn === 'review_start' ? (data as string) : session?.id;
    if (thenKick && sid) await kick(sid);
    await load();
    setBusy(false);
    return data ?? true;
  };

  const stage = session?.stage ?? 1;
  const shown = view ?? stage;
  const generating = !!session?.generating;
  const stale = !!session?.generating_since && loadedAt - new Date(session.generating_since).getTime() > 3 * 60_000;
  const isReviewer = !!session && me === session.reviewer_email.toLowerCase();
  const isApprover = !!session?.approver_email && me === session.approver_email.toLowerCase();
  const canEdit = isReviewer && !generating && !busy;

  const of = useCallback((k: Kind) => items.filter((i) => i.kind === k), [items]);
  const analyses = of('analysis'); const scope = of('scope'); const changes = of('change'); const tests = of('test');
  const ready = useMemo(() => [
    analyses.length > 0 && analyses.every((a) => a.decision) && analyses.some((a) => a.decision === 'applicable'),
    scope.length > 0 && scope.every((s) => s.decision && s.decision !== 'needs_review'),
    changes.length > 0 && changes.every((c) => c.decision) && changes.some((c) => c.decision === 'approved'),
    tests.length > 0 && tests.every((t) => t.decision === 'planned') && !!(session?.regression_context ?? '').trim(),
    session?.deploy_status === 'succeeded',
  ], [analyses, scope, changes, tests, session]);
  const submitted = (i: number) => i + 1 < stage || (i === 1 && !!session?.scope_submitted_at);

  const decide = (it: Item, decision: string | null) =>
    call('review_decide', { p_item: it.id, p_decision: decision, p_note: notes[it.id] ?? it.note ?? null });
  const saveNote = (it: Item) => {
    const n = notes[it.id];
    if (n === undefined || n === (it.note ?? '') || !it.decision) return;
    void call('review_decide', { p_item: it.id, p_decision: it.decision, p_note: n });
  };
  const submit = (i: number) => call('review_submit', { p_session: session!.id, p_stage: i + 1 }, i !== 3)
    .then((ok) => { if (ok) setView(null); });

  const noteBox = (it: Item, placeholder: string) => (
    <input type="text" className="w-full rounded-md border border-line bg-surface px-2 py-1 text-xs text-ink disabled:opacity-60"
      placeholder={placeholder} disabled={!canEdit} aria-label={`Note for ${it.code}`}
      value={notes[it.id] ?? it.note ?? ''}
      onChange={(e) => setNotes((n) => ({ ...n, [it.id]: e.target.value }))} onBlur={() => saveNote(it)} />
  );

  const card = (it: Item, tone: string, children: React.ReactNode) => (
    <div key={it.id} className={`space-y-2 rounded-md border p-3 ${tone}`}>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="rounded bg-sky-100 px-1.5 py-0.5 text-[11px] font-semibold text-sky-900">{it.code}</span>
        {it.area && <span className="text-[11px] font-semibold text-muted">{it.area}</span>}
        <span className="flex-1 text-sm font-semibold text-ink">{it.title}</span>
        {it.confidence != null && <span className="text-[11px] font-bold text-primary">AI confidence {it.confidence}%</span>}
        {it.severity && <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${sevTone(it.severity)}`}>{it.severity}</span>}
        {it.effort_hours != null && <span className="text-[11px] font-bold text-primary">{it.effort_hours} h</span>}
      </div>
      {it.body && <div className={`text-xs text-ink/80 ${proseClass}`} dangerouslySetInnerHTML={{ __html: markdownToHtml(it.body) }} />}
      {it.source_codes?.length > 0 && <div className="text-[11px] text-muted">From {it.source_codes.join(', ')}</div>}
      {children}
      {it.decided_by && <div className="text-[11px] text-muted">Decided by {it.decided_by} · {it.decided_at ? fmt(it.decided_at) : ''}</div>}
    </div>
  );
  const tone = (d: string | null, yes: string[]) => d === 'needs_review' ? 'border-amber-300 bg-amber-50/60'
    : d && yes.includes(d) ? 'border-primary/40 bg-primary/5' : d ? 'border-line bg-surface-2/60' : 'border-line bg-surface';

  const bar = (i: number, label: string) => {
    if (i + 1 !== stage || submitted(i)) return null;
    return (
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <span className="text-[11px] text-muted">{ready[i] ? 'Ready. Your decisions are logged.' : 'Every item needs a human decision before you can continue.'}</span>
        <Button size="sm" disabled={!canEdit || !ready[i]} onClick={() => { void submit(i); }}>{label}</Button>
      </div>
    );
  };

  /* ------------------------------------------------------------ stage views */

  const v1 = () => (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-md border border-line bg-surface p-3"><div className="text-xs font-semibold text-ink">Symptom</div>
          <div className={`text-xs ${proseClass}`} dangerouslySetInnerHTML={{ __html: markdownToHtml(session?.symptom_md ?? '—') }} /></div>
        <div className="rounded-md border border-line bg-surface p-3"><div className="text-xs font-semibold text-ink">Business impact</div>
          <div className={`text-xs ${proseClass}`} dangerouslySetInnerHTML={{ __html: markdownToHtml(session?.impact_md ?? '—') }} /></div>
      </div>
      {(session?.kb_matches ?? []).length > 0 && (
        <div className="rounded-md border border-sky-200 bg-sky-50/60 p-2 text-xs text-sky-900">
          <div className="flex items-center gap-1 font-semibold"><BookOpen size={12} /> Matches in the knowledge base</div>
          {session!.kb_matches.map((k) => <div key={k.kb_id}>#{k.ticket_number}: {k.why}</div>)}
        </div>
      )}
      {analyses.map((a) => card(a, tone(a.decision, ['applicable']), <>
        <div className="flex flex-wrap gap-2">
          <Choice name={`an-${a.id}`} value="applicable" current={a.decision} label="Applicable" disabled={!canEdit} onPick={(v) => { void decide(a, v); }} />
          <Choice name={`an-${a.id}`} value="not_applicable" current={a.decision} label="Not applicable" disabled={!canEdit} onPick={(v) => { void decide(a, v); }} />
        </div>
        {noteBox(a, 'Reviewer note or override reason (optional)')}
      </>))}
      {bar(0, 'Confirm and go to scope')}
    </div>
  );

  const v2 = () => (
    <div className="space-y-2">
      <div className="text-[11px] text-muted">{scope.filter((s) => s.decision && s.decision !== 'needs_review').length} of {scope.length} verified</div>
      {scope.map((s) => card(s, tone(s.decision, ['impacted']), <>
        <div className="flex flex-wrap gap-2">
          {([['impacted', 'Verified, impacted'], ['not_applicable', 'Not applicable'], ['needs_review', 'Needs review']] as const).map(([v, l]) =>
            <Choice key={v} name={`sc-${s.id}`} value={v} current={s.decision} label={l} disabled={!canEdit} onPick={(x) => { void decide(s, x); }} />)}
        </div>
        {noteBox(s, 'Note or override reason (optional)')}
      </>))}
      {bar(1, 'Submit impact assessment')}
    </div>
  );

  const v3 = () => (
    <div className="space-y-2">
      <p className="text-[11px] text-muted">Built only from the analyses you marked applicable and the components you verified impacted.</p>
      {changes.map((c) => card(c, tone(c.decision, ['approved']), <>
        <div className="flex flex-wrap gap-2">
          <Choice name={`ch-${c.id}`} value="approved" current={c.decision} label="Approve" disabled={!canEdit} onPick={(v) => { void decide(c, v); }} />
          <Choice name={`ch-${c.id}`} value="rejected" current={c.decision} label="Reject" disabled={!canEdit || !(notes[c.id] ?? c.note ?? '').trim()} onPick={(v) => { void decide(c, v); }} />
        </div>
        {noteBox(c, 'Reason (required to reject)')}
      </>))}
      <div className="text-[11px] font-semibold text-ink">Estimated effort: {changes.filter((c) => c.decision !== 'rejected').reduce((a, c) => a + Number(c.effort_hours ?? 0), 0)} hours</div>
      {bar(2, 'Go to testing')}
    </div>
  );

  const v4 = () => (
    <div className="space-y-2">
      {tests.map((t) => (
        <label key={t.id} className="flex items-start gap-2 border-b border-line py-2">
          <input type="checkbox" className="mt-0.5 h-4 w-4" checked={t.decision === 'planned'} disabled={!canEdit}
            onChange={(e) => { void decide(t, e.target.checked ? 'planned' : null); }} />
          <span className="flex-1">
            <span className="text-sm font-semibold text-ink">{t.code} · {t.title}</span>
            {t.area && <span className="ml-2 text-[11px] text-muted">{t.area}</span>}
            {t.body && <span className="block text-xs text-ink/70">{t.body}</span>}
            {t.source_codes?.length > 0 && <span className="block text-[11px] text-muted">Covers {t.source_codes.join(', ')}</span>}
          </span>
        </label>
      ))}
      <Textarea label="Regression scope and context" rows={3} disabled={!canEdit}
        value={ctx ?? session?.regression_context ?? ''} onChange={(e) => setCtx(e.target.value)}
        onBlur={() => { if (ctx !== null && ctx !== (session?.regression_context ?? '')) void call('review_set_context', { p_session: session!.id, p_context: ctx }).then(() => setCtx(null)); }}
        placeholder="e.g. Regression of the full sales process (lead to Closed Won) for all record types" />
      <div className="flex gap-2">
        <input type="text" className="flex-1 rounded-md border border-line bg-surface px-2 py-1 text-sm" value={newTest} disabled={!canEdit}
          onChange={(e) => setNewTest(e.target.value)} placeholder="Add a test the AI missed" aria-label="New test" />
        <Button size="sm" variant="secondary" disabled={!canEdit || !newTest.trim()}
          onClick={() => { void call('review_add_test', { p_session: session!.id, p_title: newTest }).then((ok) => { if (ok) setNewTest(''); }); }}>Add test</Button>
      </div>
      {bar(3, 'Go to deployment')}
    </div>
  );

  const prodBlock = () => session && (
    <div className="rounded-md border border-line bg-surface p-3 text-xs">
      {session.prod_status === 'approved' ? (
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-emerald-800"><Unlock size={14} /> Production promotion approved by {session.prod_approved_by} · {session.prod_ref} · {session.prod_approved_at ? fmt(session.prod_approved_at) : ''}</div>
          {session.prod_deploy_status && session.prod_deploy_status !== 'not_deployed' && (
            <div className={session.prod_deploy_status === 'succeeded' ? 'font-semibold text-emerald-800' : 'font-semibold text-red-800'}>
              Production deployment {session.prod_deploy_status} · {session.prod_deploy_target}{session.prod_deploy_ref ? ` · ${session.prod_deploy_ref}` : ''} · {session.prod_deployed_by} {session.prod_deployed_at ? fmt(session.prod_deployed_at) : ''}</div>
          )}
          {(isReviewer || isApprover) && approvedBuild && session.prod_deploy_status !== 'succeeded' && !deployRunning && !generating && (
            <div className="space-y-2 rounded-md border border-red-200 bg-red-50/40 p-2">
              <div className="font-semibold text-ink">Promote build v{approvedBuild.version} to production</div>
              {loginFields('any', true)}
              <Button size="sm" disabled={deploying || busy || !loginReady || !orgCheck?.production}
                onClick={() => { if (window.confirm(`Deploy build v${approvedBuild.version} to PRODUCTION (${orgCheck?.name ?? ''})? This changes the live org.`)) { void deployNow(false); } }}>
                {deploying ? <Loader2 size={14} className="animate-spin" /> : null} Deploy to production</Button>
              <p className="text-[11px] text-muted">{orgCheck && !orgCheck.production ? 'That login is not a production org.' : 'Check the org first; the button unlocks for a production login.'}</p>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center gap-2 font-semibold text-ink"><Lock size={14} /> Promote to production — locked until change approval</div>
          <div className="text-muted">Approver: {session.approver_email ?? 'not named yet (set it under People)'}. {isInternal && !session.approver_email
            ? 'Internal ticket: with no approver named, the reviewer can self-approve (recorded as self-approved).'
            : 'The reviewer cannot approve their own change.'} Needs a successful sandbox deployment or a passing production validation at stage 5.</div>
          {(isApprover || (isInternal && !session.approver_email && isReviewer)) && stage >= 6 && session.deploy_status === 'succeeded' && (
            <div className="flex gap-2">
              <input type="text" className="flex-1 rounded-md border border-line bg-surface px-2 py-1" value={prodRef}
                onChange={(e) => setProdRef(e.target.value)} placeholder={isApprover ? 'CAB or client sign-off reference' : 'Reason / reference for self-approval'} aria-label="Change approval reference" />
              <Button size="sm" disabled={busy || !prodRef.trim()} onClick={() => { void call('review_approve_production', { p_session: session.id, p_ref: prodRef }); }}>{isApprover ? 'Approve for production' : 'Self-approve for production'}</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );

  const invoke = async (body: Record<string, unknown>, fallback: string) => {
    const { data, error: err } = await supabase.functions.invoke<{ ok: boolean; error?: string; org?: OrgCheck }>('concierge-review-checklist', { body });
    let msg = data?.ok ? null : (data?.error ?? err?.message ?? fallback);
    const c = (err as { context?: Response } | null)?.context;
    if (c && typeof c.json === 'function') { try { const j = await c.json(); if (j?.error) msg = j.error; } catch { /* keep */ } }
    return { data, msg };
  };
  const loginBody = () => login.mode === 'saved'
    ? { useSaved: true }
    : { loginUrl: login.url, username: login.username, password: login.password, token: login.token };
  const loginReady = login.mode === 'saved' ? !!savedOrg : !!(login.username && login.password);
  const checkOrg = async () => {
    setChecking(true); setError(null); setOrgCheck(null);
    const { data, msg } = await invoke({ action: 'check_org', ticketId, ...loginBody() }, 'Could not log in');
    setChecking(false);
    if (msg) setError(msg); else if (data?.org) setOrgCheck(data.org);
  };
  const buildNow = async () => {
    if (!session) return;
    setBusy(true); setError(null);
    const { error: err } = await supabase.rpc('review_request_build', { p_session: session.id, p_context: buildCtx || null });
    if (err) { setBusy(false); setError(err.message); return; }
    const body: Record<string, unknown> = { sessionId: session.id };
    if (buildSrc === 'org') body.org = loginBody();
    const { msg } = await invoke(body, 'Could not start the build');
    if (msg) setError(msg);
    setBuildCtx(''); setLogin((l) => ({ ...l, password: '', token: '' }));
    await load(); setBusy(false);
  };

  const latestBuild = builds[0];
  const approvedBuild = builds.find((b) => b.status === 'approved');
  const deployNow = async (validate = checkOnly) => {
    if (!session || !approvedBuild) return;
    setDeploying(true); setError(null);
    const prodNoApproval = orgCheck?.production && session.prod_status !== 'approved';
    const { msg } = await invoke({ action: 'deploy', sessionId: session.id, buildId: approvedBuild.id, ...loginBody(), checkOnly: validate || !!prodNoApproval }, 'Deploy failed to start');
    setDeploying(false);
    if (msg) setError(msg);
    setLogin((l) => ({ ...l, password: '', token: '' }));
    await load();
  };
  const atStage5 = stage === 5 && !generating;

  const loadPackage = async () => {
    setLoading(true); setError(null);
    const body = login.mode === 'saved'
      ? { action: 'load', ticketId, useSaved: true, checkOnly: loadOnly }
      : { action: 'load', ticketId, loginUrl: login.url, username: login.username, password: login.password, token: login.token, checkOnly: loadOnly };
    const { data, error: err } = await supabase.functions.invoke<{ ok: boolean; error?: string }>('concierge-review-checklist', { body });
    let msg = data?.ok ? null : (data?.error ?? err?.message ?? 'Package load failed to start');
    const ctx = (err as { context?: Response } | null)?.context;
    if (ctx && typeof ctx.json === 'function') { try { const j = await ctx.json(); if (j?.error) msg = j.error; } catch { /* keep */ } }
    setLoading(false);
    if (msg) setError(msg);
    setLogin((l) => ({ ...l, password: '', token: '' }));
    await load();
  };

  const loginFields = (mode: 'sandbox' | 'any' = 'sandbox', withCheck = false) => (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-3 text-xs">
        <label className="inline-flex items-center gap-1"><input type="radio" checked={login.mode === 'saved'} onChange={() => { setLogin({ ...login, mode: 'saved' }); setOrgCheck(null); }} />
          Saved login for this ticket's account{savedOrg ? ` (${savedOrg.username ?? ''}${savedOrg.last_org_name ? ` · ${savedOrg.last_org_name}` : ''})` : ' — none saved'}</label>
        <label className="inline-flex items-center gap-1"><input type="radio" checked={login.mode === 'enter'} onChange={() => { setLogin({ ...login, mode: 'enter' }); setOrgCheck(null); }} /> Enter a login</label>
      </div>
      {login.mode === 'enter' && (
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="text-xs font-semibold text-muted">Org
            <select className="mt-1 block w-full rounded-md border border-line bg-surface px-2 py-1.5 text-sm text-ink" value={login.url}
              onChange={(e) => { setLogin({ ...login, url: e.target.value }); setOrgCheck(null); }}>
              <option value="sandbox">Sandbox (test.salesforce.com)</option>
              <option value="production">{mode === 'any' ? 'Production or Developer Edition (login.salesforce.com)' : 'Developer Edition (login.salesforce.com)'}</option>
            </select>
          </label>
          <Input label="Username" value={login.username} onChange={(e) => setLogin({ ...login, username: e.target.value })} autoComplete="off" />
          <Input label="Password" type="password" value={login.password} onChange={(e) => setLogin({ ...login, password: e.target.value })} autoComplete="new-password" />
          <Input label="Security token" type="password" value={login.token} onChange={(e) => setLogin({ ...login, token: e.target.value })} autoComplete="off" />
        </div>
      )}
      {withCheck && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Button size="sm" variant="secondary" disabled={checking || !loginReady} onClick={() => { void checkOrg(); }}>
            {checking ? <Loader2 size={14} className="animate-spin" /> : null} Check org</Button>
          {orgCheck && (
            <span className={`rounded px-1.5 py-0.5 font-semibold ${orgCheck.production ? 'bg-red-100 text-red-900' : 'bg-emerald-100 text-emerald-900'}`}>
              {orgCheck.production ? 'PRODUCTION' : orgCheck.isSandbox ? 'Sandbox' : orgCheck.type}: {orgCheck.name} · {orgCheck.username}</span>
          )}
        </div>
      )}
      <p className="text-[11px] text-muted">{mode === 'any'
        ? 'The org type is checked at login. Production: validate first (nothing is changed); the deploy unlocks after the approver signs off. The password is used for this run only and is not saved.'
        : 'Sandboxes and Developer Edition orgs only; production orgs are refused. The password is used for this run only and is not saved.'}</p>
    </div>
  );

  const loadCard = () => (
    <details className="rounded-md border border-line bg-surface p-3 text-xs" open={baselines.length > 0 && baselines[0].status === 'running'}>
      <summary className="cursor-pointer text-sm font-semibold text-ink">Load the ticket's package into an org <span className="font-normal text-muted">(e.g. the client's metadata, before the fix)</span></summary>
      <div className="mt-2 space-y-2">
        <p className="text-muted">Deploys everything attached to this ticket (zip in source or Metadata API format: Apex, LWC, Aura, flows, objects and fields, layouts, permission sets…) so the org mirrors the client's starting point. No tests run. Components that cannot deploy are listed; the rest are kept.</p>
        {!baselines.some((d) => d.status === 'running') && (
          <>
            {loginFields()}
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1"><input type="checkbox" checked={loadOnly} onChange={(e) => setLoadOnly(e.target.checked)} /> Validate only (change nothing)</label>
              <Button size="sm" disabled={loading || deployRunning || (login.mode === 'enter' && (!login.username || !login.password))} onClick={() => { void loadPackage(); }}>
                {loading ? <Loader2 size={14} className="animate-spin" /> : null} {loadOnly ? 'Validate package' : 'Load package into org'}</Button>
            </div>
          </>
        )}
        {baselines.slice(0, 2).map((d, k) => (
          <div key={d.id} className={`rounded-md border p-2 ${d.status === 'succeeded' ? 'border-emerald-300 bg-emerald-50 text-emerald-900' : d.status === 'failed' ? 'border-red-300 bg-red-50 text-red-900' : 'border-sky-300 bg-sky-50 text-sky-900'}`}>
            <div className="flex flex-wrap items-center gap-2">
              {d.status === 'running' && <Loader2 size={12} className="animate-spin" />}
              <span className="font-semibold">{d.check_only ? 'Validation' : 'Package load'} {d.status === 'running' ? 'running' : d.status}</span>
              <span>→ {d.org_name} ({d.org_type}) as {d.sf_username}</span>
              <span className="ml-auto text-muted">{d.started_by} · {fmt(d.started_at)}</span>
            </div>
            {(k === 0 || d.status === 'running') && <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-slate-900 p-2 font-mono text-[11px] text-slate-100">{d.log || 'Starting…'}</pre>}
          </div>
        ))}
      </div>
    </details>
  );

  const v5 = () => (
    <div className="space-y-3">
      {/* BUILD */}
      <div className="space-y-2 rounded-md border border-line bg-surface p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-ink">Build</span>
          <span className="text-[11px] text-muted">AI drafts the change and its tests from the approved changes ({changes.filter((c) => c.decision === 'approved').map((c) => c.code).join(', ') || '—'}), reading the current code from the org (or from the metadata attached to the ticket). A person reviews the code before anything is deployed.</span>
        </div>
        {isReviewer && atStage5 && (
          <div className="space-y-2 rounded-md border border-line/60 p-2 text-xs">
            <div className="font-semibold text-ink">Read the current code from</div>
            <div className="flex flex-wrap gap-3">
              <label className="inline-flex items-center gap-1"><input type="radio" checked={buildSrc === 'org'} onChange={() => setBuildSrc('org')} /> The org (read-only; production is fine)</label>
              <label className="inline-flex items-center gap-1"><input type="radio" checked={buildSrc === 'files'} onChange={() => setBuildSrc('files')} disabled={attachedCount === 0} /> Files attached to the ticket ({attachedCount})</label>
            </div>
            {buildSrc === 'org' && loginFields('any', true)}
            {buildSrc === 'org' && <p className="text-[11px] text-muted">Only what the approved changes touch is retrieved: classes, triggers, LWC, Aura and flows they name, and for fields written Object.Field__c the field with its object's record types and validation rules. The snapshot is filed on the ticket (org-retrieve-….zip) and used by the code review and the deploy.</p>}
          </div>
        )}
        {isReviewer && atStage5 && (
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[16rem] flex-1"><Input label="Build instructions (optional)" value={buildCtx} onChange={(e) => setBuildCtx(e.target.value)}
              placeholder="e.g. classes to change, naming, keep the existing fault path" /></div>
            <Button size="sm" variant={latestBuild ? 'secondary' : 'primary'} disabled={!canEdit || deployRunning || (buildSrc === 'org' && !loginReady)}
              onClick={() => { void buildNow(); }}>
              {latestBuild ? 'Build again' : 'Generate build (AI)'}</Button>
          </div>
        )}
        {latestBuild && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="font-semibold text-ink">Build v{latestBuild.version}</span>
              {latestBuild.ai_assisted && <span className="rounded bg-violet-100 px-1.5 py-0.5 font-semibold text-violet-900">AI-assisted</span>}
              <span className={`rounded px-1.5 py-0.5 font-semibold ${latestBuild.status === 'approved' ? 'bg-emerald-100 text-emerald-900' : latestBuild.status === 'rejected' ? 'bg-red-100 text-red-900' : 'bg-amber-100 text-amber-900'}`}>
                {latestBuild.status === 'ready' ? 'Waiting for code review' : latestBuild.status === 'approved' ? `Code review approved by ${latestBuild.reviewed_by}` : `Rejected by ${latestBuild.reviewed_by}`}</span>
              <span className="text-muted">{fmt(latestBuild.created_at)}{latestBuild.source_note ? ` · read ${latestBuild.source_note}` : ''}</span>
            </div>
            {latestBuild.review_note && <div className="text-xs text-ink/80">Review note: {latestBuild.review_note}</div>}
            {latestBuild.summary_md && <div className={`text-xs ${proseClass}`} dangerouslySetInnerHTML={{ __html: markdownToHtml(latestBuild.summary_md) }} />}
            <ul className="space-y-1">
              {latestBuild.files.map((f) => (
                <li key={f.path}>
                  <button type="button" className="text-xs font-semibold text-primary hover:underline" onClick={() => setOpenFile(openFile === f.path ? null : f.path)}>
                    {openFile === f.path ? '▾' : '▸'} {f.path} <span className="font-normal text-muted">({f.action === 'create' ? 'new' : 'changed'})</span></button>
                  {openFile === f.path && <DiffView f={f} />}
                </li>
              ))}
            </ul>
            <div className="text-[11px] text-muted">Tests to run: {latestBuild.test_classes.join(', ') || 'none'}</div>
            {latestBuild.status === 'ready' && stage === 5 && (
              <div className="flex flex-wrap items-end gap-2 border-t border-line pt-2">
                <div className="min-w-[16rem] flex-1"><Input label={`Human code review (signed in as ${me || '—'})`} value={reviewNote}
                  onChange={(e) => setReviewNote(e.target.value)} placeholder="Review note (required to reject)" /></div>
                <Button size="sm" disabled={busy || generating}
                  onClick={() => { void call('review_build_decide', { p_build: latestBuild.id, p_approve: true, p_note: reviewNote || null }).then(() => setReviewNote('')); }}>Approve code</Button>
                <Button size="sm" variant="secondary" disabled={busy || generating || !reviewNote.trim()}
                  onClick={() => { void call('review_build_decide', { p_build: latestBuild.id, p_approve: false, p_note: reviewNote }).then(() => setReviewNote('')); }}>Reject</Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* DEPLOY */}
      <div className="space-y-2 rounded-md border border-line bg-surface p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-ink">Deploy</span>
          <span className="text-[11px] text-muted">Metadata API deploy of the approved build with its tests (RunSpecifiedTests). Sandbox or Developer Edition: deploy, then promote to production after sign-off. Production login: validate here (changes nothing); the production deploy unlocks after the approver signs off.</span>
        </div>
        {isReviewer && atStage5 && approvedBuild && !deployRunning && (
          <div className="space-y-2">
            {loginFields('any', true)}
            {orgCheck?.production
              ? <p className="text-xs font-semibold text-red-800">Production org: this runs as a validation only (compile and run the tests, nothing is changed). A passing validation counts as the stage-5 deployment, so the change can go straight to production after the approver signs off.</p>
              : <label className="inline-flex items-center gap-1 text-xs"><input type="checkbox" checked={checkOnly} onChange={(e) => setCheckOnly(e.target.checked)} /> Validate only (compile and run the tests, change nothing)</label>}
            <Button size="sm" disabled={deploying || busy || !loginReady} onClick={() => { void deployNow(); }}>
              {deploying ? <Loader2 size={14} className="animate-spin" /> : null} {orgCheck?.production ? `Validate build v${approvedBuild.version} in production` : checkOnly ? `Validate build v${approvedBuild.version}` : `Deploy build v${approvedBuild.version}${orgCheck ? ` to ${orgCheck.name}` : ''}`}</Button>
          </div>
        )}
        {!approvedBuild && <p className="text-xs text-muted">Waiting for an approved build.</p>}
        {deploys.map((d, k) => (
          <div key={d.id} className={`rounded-md border p-2 text-xs ${d.status === 'succeeded' ? 'border-emerald-300 bg-emerald-50 text-emerald-900' : d.status === 'failed' ? 'border-red-300 bg-red-50 text-red-900' : 'border-sky-300 bg-sky-50 text-sky-900'}`}>
            <div className="flex flex-wrap items-center gap-2">
              {d.status === 'running' && <Loader2 size={12} className="animate-spin" />}
              {d.target === 'production' && <span className="rounded bg-red-100 px-1.5 py-0.5 font-semibold text-red-900">PRODUCTION</span>}
              <span className="font-semibold">{d.check_only ? (d.status === 'running' ? 'Validating' : d.status === 'succeeded' ? 'Validation passed' : 'Validation failed') : (d.status === 'running' ? 'Deploying' : d.status === 'succeeded' ? 'Deploy succeeded' : 'Deploy failed')}</span>
              <span>build v{builds.find((b) => b.id === d.build_id)?.version ?? '—'} → {d.org_name} ({d.org_type}) as {d.sf_username}</span>
              {d.sf_deploy_id && <span>· {d.sf_deploy_id}</span>}
              {d.tests_run != null && <span>· {d.tests_run - (d.tests_failed ?? 0)}/{d.tests_run} tests passed</span>}
              <span className="ml-auto text-muted">{d.started_by} · {fmt(d.started_at)}</span>
            </div>
            {(k === 0 || d.status === 'running') && <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-slate-900 p-2 font-mono text-[11px] text-slate-100">{d.log || 'Starting…'}</pre>}
          </div>
        ))}
        {session?.deploy_status !== 'not_deployed' && (
          <div className="text-[11px] text-muted">Deployment record{session?.deploy_kind === 'production_validation' ? ' (production validation)' : ''}: {session?.deploy_status} · {session?.deploy_target}{session?.deploy_ref ? ` · ${session.deploy_ref}` : ''} · {session?.deployed_by} {session?.deployed_at ? fmt(session.deployed_at) : ''}</div>
        )}
        {isReviewer && (
          <details className="text-xs">
            <summary className="cursor-pointer text-muted">Deployed outside the Cockpit? Record it manually</summary>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <Input label="Target sandbox" value={dep.target} list="review-sandboxes" disabled={!canEdit}
                onChange={(e) => setDep({ ...dep, target: e.target.value })} placeholder="e.g. UAT (Full sandbox)" />
              <datalist id="review-sandboxes"><option value="UAT (Full sandbox)" /><option value="QA (Partial sandbox)" /><option value={`DEV-${ticketNumber} (Developer)`} /></datalist>
              <label className="text-xs font-semibold text-muted">Result
                <select className="mt-1 block w-full rounded-md border border-line bg-surface px-2 py-1.5 text-sm text-ink" value={dep.status} disabled={!canEdit}
                  onChange={(e) => setDep({ ...dep, status: e.target.value })}>
                  <option value="succeeded">Succeeded</option><option value="failed">Failed</option>
                </select>
              </label>
              <Input label="Deployment ID or reference" value={dep.ref} disabled={!canEdit} onChange={(e) => setDep({ ...dep, ref: e.target.value })} placeholder="0Af… or release tag" />
              <div className="sm:col-span-2"><Textarea label="Deploy log (paste)" rows={3} value={dep.log} disabled={!canEdit} onChange={(e) => setDep({ ...dep, log: e.target.value })} /></div>
              <div className="sm:col-span-2"><Button size="sm" variant="secondary" disabled={!canEdit || !dep.target.trim()}
                onClick={() => { void call('review_record_deploy', { p_session: session!.id, p_target: dep.target, p_status: dep.status, p_ref: dep.ref, p_log: dep.log }); }}>Record sandbox deployment</Button></div>
            </div>
          </details>
        )}
      </div>
      {prodBlock()}
      {bar(4, 'Generate design document')}
    </div>
  );

  const doc = docs[docShown];
  const v6 = () => (
    <div className="space-y-2">
      {prodBlock()}
      {!doc && !generating && <p className="text-xs text-muted">No design document yet.</p>}
      {doc && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
            <span className="inline-flex items-center gap-1 rounded bg-emerald-100 px-1.5 py-0.5 font-semibold text-emerald-900"><CheckCircle2 size={11} /> Added to knowledge base</span>
            <span>v{doc.version} · {fmt(doc.created_at)}</span>
            {docs.length > 1 && (
              <select className="rounded border border-line bg-surface px-1 py-0.5" value={docShown} onChange={(e) => setDocShown(Number(e.target.value))}>
                {docs.map((d, i) => <option key={d.id} value={i}>v{d.version}</option>)}
              </select>
            )}
            <span className="ml-auto flex items-center gap-3">
              <button type="button" className="inline-flex items-center gap-1 hover:text-ink"
                onClick={() => { void navigator.clipboard.writeText(doc.doc_md).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}>
                <Copy size={12} /> {copied ? 'Copied' : 'Copy'}</button>
              <button type="button" className="inline-flex items-center gap-1 hover:text-ink" onClick={() => {
                const a = document.createElement('a');
                a.href = URL.createObjectURL(new Blob([doc.doc_md], { type: 'text/markdown' }));
                a.download = `CDD-${ticketNumber}-v${doc.version}.md`; a.click(); URL.revokeObjectURL(a.href);
              }}><Download size={12} /> Markdown</button>
              <button type="button" className="inline-flex items-center gap-1 hover:text-ink disabled:opacity-50" disabled={noteState !== 'idle'}
                onClick={() => { setNoteState('posting'); void addInternalNote(ticketId, doc.doc_md, me || 'unknown').then(() => setNoteState('posted')); }}>
                <StickyNote size={12} /> {noteState === 'posted' ? 'Posted as note' : 'Post as internal note'}</button>
              {isReviewer && <button type="button" className="inline-flex items-center gap-1 hover:text-ink disabled:opacity-50" disabled={!canEdit}
                onClick={() => { void call('review_request_document', { p_session: session!.id }, true).then(() => setDocShown(0)); }}>
                <RotateCcw size={12} /> New version</button>}
            </span>
          </div>
          <div className={`max-h-[36rem] overflow-auto rounded border border-line bg-surface p-3 ${proseClass}`}
            dangerouslySetInnerHTML={{ __html: markdownToHtml(doc.doc_md) }} />
        </>
      )}
    </div>
  );

  const views = [v1, v2, v3, v4, v5, v6];

  /* ------------------------------------------------------------ render */

  return (
    <section className="rounded-lg border border-teal-200 bg-teal-50/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-teal-900"><ListChecks size={16} /> Review fix</div>
        <span className="text-[11px] text-teal-900/70">AI drafts, the reviewer decides, every decision is logged</span>
        <div className="ml-auto flex items-center gap-2">
          <SectionTools className="order-last" />
          {session && isReviewer && !generating && (
            <Button size="sm" variant="ghost" disabled={busy}
              onClick={() => { if (window.confirm('Start a new review? This one is archived (kept in the audit trail).')) void call('review_start', { p_ticket: ticketId, p_approver: session.approver_email }, true).then(() => setView(null)); }}>
              <RotateCcw size={14} /> New review</Button>
          )}
        </div>
      </div>

      {!loaded && <p className="mt-3 text-xs text-muted"><Loader2 size={12} className="inline animate-spin" /> Loading…</p>}

      {loaded && !session && (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-ink/80">Opens a staged checklist: the AI proposes the top 3 root causes, scope, changes and tests from the ticket, the incident diagnosis, the deep dives and the knowledge base. You verify each item before the next stage unlocks. It ends in a change design document filed in the knowledge base.</p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[16rem] flex-1"><Input label="Production approver (optional, not you)" value={approver}
              onChange={(e) => setApprover(e.target.value)} placeholder="name@simpliigence.com" /></div>
            <Button size="sm" disabled={busy} onClick={() => { void call('review_start', { p_ticket: ticketId, p_approver: approver || null }, true); }}>
              {busy ? <Loader2 size={14} className="animate-spin" /> : <ListChecks size={14} />} Start review</Button>
          </div>
          <p className="text-[11px] text-muted">You become the reviewer. Only the reviewer can decide items; the approver unlocks production.</p>
          {loadCard()}
        </div>
      )}

      {session && (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
            <Users size={12} /> Reviewer {session.reviewer_email} · production approver {session.approver_email ?? 'not set'}
            {!editPeople && <button type="button" className="underline hover:text-ink" onClick={() => { setPeopleR(session.reviewer_email); setPeopleA(session.approver_email ?? ''); setEditPeople(true); }}>Change</button>}
            {!isReviewer && <span className="text-amber-700">· read-only for you</span>}
          </div>
          {editPeople && (
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-[12rem] flex-1"><Input label="Reviewer" value={peopleR} onChange={(e) => setPeopleR(e.target.value)} /></div>
              <div className="min-w-[12rem] flex-1"><Input label="Production approver" value={peopleA} onChange={(e) => setPeopleA(e.target.value)} /></div>
              <Button size="sm" disabled={busy || generating} onClick={() => { void call('review_set_people', { p_session: session.id, p_reviewer: peopleR, p_approver: peopleA }).then((ok) => { if (ok) setEditPeople(false); }); }}>Save</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditPeople(false)}>Cancel</Button>
            </div>
          )}

          {loadCard()}

          <nav className="flex flex-wrap gap-1" aria-label="Review fix steps">
            {STAGES.map((n, i) => {
              const unlocked = i + 1 <= stage; const cur = i + 1 === shown; const done = submitted(i) || (i === 5 && docs.length > 0);
              return (
                <button key={n} type="button" disabled={!unlocked} aria-current={cur ? 'step' : undefined} onClick={() => setView(i + 1)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold ${cur ? 'bg-surface text-ink shadow-sm ring-1 ring-line' : 'text-muted hover:text-ink'} disabled:cursor-not-allowed disabled:opacity-50`}>
                  <span className={`grid h-5 w-5 place-items-center rounded-full text-[10px] ${done ? 'bg-primary text-white' : cur ? 'bg-amber-400 text-slate-900' : 'bg-surface-2 text-muted'}`}>{i + 1}</span>{n}
                </button>
              );
            })}
          </nav>

          {shown < stage && isReviewer && (
            <p className="text-[11px] text-amber-700">Changing a decision here clears every later stage, which must then be decided again.</p>
          )}

          {generating && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-teal-900/80">
              <Loader2 size={14} className="animate-spin" /> {GEN_LABEL[session.generating!] ?? 'Working…'} Usually 30–90 seconds.
              {stale && <Button size="sm" variant="secondary" disabled={busy} onClick={() => { void call('review_retry', { p_session: session.id }, true); }}>Retry</Button>}
            </div>
          )}
          {session.error && !generating && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-red-700">
              AI step failed: {session.error}
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => { void call('review_retry', { p_session: session.id }, true); }}>Retry</Button>
            </div>
          )}
          {error && <div className="text-xs text-red-600">{error}</div>}

          {!(generating && shown === stage) && views[shown - 1]()}

          <div className="border-t border-line pt-2">
            <button type="button" className="inline-flex items-center gap-1 text-xs font-semibold text-muted hover:text-ink" onClick={() => setShowLog((s) => !s)}>
              <History size={12} /> Human decision log ({events.filter((e) => e.actor_type === 'human').length}) · {showLog ? 'hide' : 'show'}
            </button>
            {showLog && (
              <ol className="mt-2 max-h-72 space-y-1 overflow-auto text-xs">
                {events.map((e) => (
                  <li key={e.id} className="border-b border-line pb-1">
                    <span className="font-semibold text-ink">{time(e.at)}</span>{' '}
                    <span className={e.actor_type === 'ai' ? 'text-violet-700' : e.actor_type === 'system' ? 'text-muted' : 'text-ink'}>
                      {e.actor_type === 'ai' ? 'AI' : e.actor}</span>
                    {e.stage ? ` · stage ${e.stage}` : ''} · {e.action}{e.detail ? ` — ${e.detail}` : ''}
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
