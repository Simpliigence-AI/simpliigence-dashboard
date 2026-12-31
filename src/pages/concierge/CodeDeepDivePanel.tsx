import { useCallback, useEffect, useMemo, useState } from 'react';
import { SectionTools } from './TicketSection';
import { supabase } from '../../lib/supabase';
import { markdownToHtml, proseClass } from '../../lib/markdown';
import { DriftSyncButton } from './DriftSync';
import { Button } from '../../components/ui/Button';
import { Input, Select, Textarea } from '../../components/ui/Input';
import { useAuthStore } from '../../store/useAuthStore';
import { useConciergeStore, type ConciergeAttachment } from '../../store/useConciergeStore';
import { ReadinessReview } from './ReadinessReview';
import { parseReadinessText, type ReadinessData } from './readinessReport';
import {
  Code2, Loader2, Check, X, MessageSquarePlus, PencilLine, ChevronDown, ChevronUp, Bot, User, Cog,
  RotateCcw, ShieldCheck, AlertTriangle, FileInput, Cloud,
} from 'lucide-react';
import { announceIncidentProgress, notifyDive, runOrgAnalysisWithSavedLogin, useIncidentProgressChanged } from './incidentProgressBus';

/**
 * "Deep Dive from code" on a Concierge ticket: the ADLC engine reads the client's code (an
 * attached zip, or a repository) through gates that people decide. Nothing runs in the browser:
 * each button records what a person asked for through a database function (which checks it is
 * the person assigned to that gate) and the hosted ADLC worker picks it up. This panel polls the
 * deep dive while a step is running.
 *
 * Stages: code check -> readiness -> BA -> scope -> analysis -> architect / tech lead -> developer.
 *
 * The same gates also run a deep dive started from Deep Dive Analysis (source 'org'): there the
 * org analysis is what the BA and the architect / tech lead decide on, every decision is applied
 * in the cockpit only, and "Add context and rerun" runs the org analysis again with the account's
 * saved login (the ADLC engine needs code, so it is not used).
 */

type Stage = 'code_check' | 'readiness' | 'ba_gate' | 'scope' | 'analysis' | 'info_request' | 'architect_gate' | 'drift_blocked' | 'build' | 'fix_review' | 'sandbox_deploy' | 'testing' | 'release_review' | 'prod_check' | 'prod_approval' | 'prod_deploy' | 'developer' | 'rejected' | 'error';

interface Dive {
  id: string;
  source: 'code' | 'org';
  /** 'support': started from the account's repos; one reviewer, no BA or scope step. */
  flow?: 'story' | 'support';
  org_analysis_id: string | null;
  stage: Stage;
  pending_action: string | null;
  progress: string | null;
  error: string | null;
  code_source: string | null;
  code_same: boolean | null;
  code_diff_files: number | null;
  code_summary: string | null;
  incident_fingerprint: string | null;
  project_fingerprint: string | null;
  incident_repo_url: string | null;
  project_repo_url: string | null;
  project_repo_branch: string | null;
  prod_repo_url: string | null;
  prod_repo_branch: string | null;
  prod_commit: string | null;
  sandbox_repo_url: string | null;
  sandbox_repo_branch: string | null;
  sandbox_commit: string | null;
  drift_files: string[] | null;
  ba_email: string | null;
  architect_email: string | null;
  developer_email: string | null;
  scope_objects: string[];
  scope_components: string[];
  readiness_verdict: string | null;
  result_md: string | null;
  cost_usd: number | null;
  imported_analysis_id: string | null;
  imported_run_id: string | null;
  imported_saved_at: string | null;
  imported_by: string | null;
  fix_branch?: string | null;
  fix_commit?: string | null;
  fix_pr_url?: string | null;
  review_verdict?: string | null;
  test_plan_number?: number | null;
  release_digest?: string | null;
  release_blocked?: boolean | null;
  sandbox_deploy_commit?: string | null;
  sandbox_deploy_url?: string | null;
  evidence_gaps?: boolean | null;
  prod_release_pr_url?: string | null;
  prod_validation_ok?: boolean | null;
  prod_drift?: { path: string; why: string }[] | null;
  prod_deployed_at?: string | null;
  prod_deployed_by?: string | null;
  prod_rolled_back_at?: string | null;
  prod_validation_id?: string | null;
  ready_for_prod_by?: string | null;
  ready_for_prod_name?: string | null;
  ready_for_prod_at?: string | null;
  version: number;
  created_by: string | null;
  created_at: string;
}

interface DiveEvent {
  id: string;
  version: number;
  kind: string;
  actor_type: 'ai' | 'human' | 'system';
  actor: string | null;
  role: string | null;
  body_md: string | null;
  data: Record<string, unknown>;
  created_at: string;
}

/** A code analysis saved on the ticket (ticket_org_analyses, connection 'code'). */
interface SavedAnalysis {
  id: string;
  created_at: string;
  created_by: string | null;
  org_name: string | null;
  extra_context: string | null;
  analysis_md: string | null;
  usage: { run_id?: string } | null;
}

interface AccountDefaults {
  name: string;
  code_repo_url: string | null;
  code_repo_branch: string | null;
  prod_repo_url: string | null;
  prod_repo_branch: string | null;
  sandbox_repo_url: string | null;
  sandbox_repo_branch: string | null;
  dd_ba_email: string | null;
  dd_architect_email: string | null;
  dd_developer_email: string | null;
  dd_consent_by: string | null;
  dd_consent_on: string | null;
  dd_consent_ref: string | null;
}

const STEPS: { stage: Stage[]; label: string }[] = [
  { stage: ['code_check', 'readiness'], label: 'Code and readiness' },
  { stage: ['ba_gate'], label: 'BA' },
  { stage: ['scope', 'analysis'], label: 'Scope and analysis' },
  { stage: ['architect_gate'], label: 'Architect / tech lead' },
  { stage: ['developer'], label: 'Developer' },
];
// A support ticket: one reviewer; the AI accepts the requirement gate when the ticket is clear.
const SUPPORT_STEPS: { stage: Stage[]; label: string }[] = [
  { stage: ['code_check', 'readiness', 'ba_gate'], label: 'Code and readiness' },
  { stage: ['scope', 'analysis', 'info_request'], label: 'Impact and investigation' },
  { stage: ['architect_gate'], label: 'Design review' },
  { stage: ['drift_blocked', 'build'], label: 'Fix on sandbox' },
  { stage: ['fix_review'], label: 'Fix review' },
  { stage: ['sandbox_deploy'], label: 'Sandbox deploy' },
  { stage: ['testing'], label: 'Developer confirms on sandbox' },
  { stage: ['release_review'], label: 'Release approval' },
  { stage: ['prod_check', 'prod_approval', 'prod_deploy'], label: 'Production' },
  { stage: ['developer'], label: 'Done' },
];
const ROLE: Record<string, string> = { ba: 'BA', architect: 'Architect / tech lead', developer: 'Developer', worker: 'ADLC worker' };
const KIND: Record<string, string> = {
  code_check: 'Code check', readiness: 'Readiness', context: 'Context', gate: 'Gate', scope: 'Scope',
  impact: 'Impact', investigation: 'Investigation', design: 'Design', report: 'Report', error: 'Error',
  imported_analysis: 'Existing analysis used', info_request: 'Information request',
  build: 'Fix built', review: 'Independent review', pull_request: 'Pull request',
  test_plan: 'Test plan', test_result: 'Test results', release: 'Release package', sandbox_deploy: 'Sandbox deploy', evidence_check: 'AI check of the test evidence', production: 'Production',
};
const ORG_KIND: Record<string, string> = { code_check: 'Org analysis started', investigation: 'Org analysis', gate: 'Gate (cockpit only)' };
const fmt = (iso: string) => new Date(iso).toLocaleString();
const splitList = (s: string) => s.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
const isDemo = (name: string) => name.trim().toLowerCase().endsWith('-demo');
const fmtDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const runOf = (a: SavedAnalysis) => a.usage?.run_id ? `run ${a.usage.run_id.slice(0, 8)}` : `analysis ${a.id.slice(0, 8)}`;
/** "imported analysis (run b815ccc6, saved 5 Dec 2026)" for a dive whose design came from a saved analysis. */
const importedLabel = (d: Dive) => `imported analysis (${d.imported_run_id ? `run ${d.imported_run_id.slice(0, 8)}` : `analysis ${(d.imported_analysis_id ?? '').slice(0, 8)}`}${d.imported_saved_at ? `, saved ${fmtDay(d.imported_saved_at)}` : ''})`;

export function CodeDeepDivePanel({ ticketId, ticketNumber, accountName, attachments }: {
  ticketId: string; ticketNumber: string; accountName: string; attachments: ConciergeAttachment[];
}) {
  const me = (useAuthStore((s) => s.currentUser)?.email ?? '').toLowerCase();
  const [dive, setDive] = useState<Dive | null>(null);
  const [events, setEvents] = useState<DiveEvent[]>([]);
  const [saved, setSaved] = useState<SavedAnalysis[]>([]);
  const [account, setAccount] = useState<AccountDefaults | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  const [orgRun, setOrgRun] = useState<{ status: string; progress: string | null; org_name: string | null } | null>(null);
  const zips = useMemo(() => attachments.filter((a) => a.fileName.toLowerCase().endsWith('.zip')), [attachments]);

  const load = useCallback(async () => {
    const { data: rows } = await supabase.from('ticket_code_dives').select('*')
      .eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(1);
    const d = (rows?.[0] as Dive | undefined) ?? null;
    setDive((prev) => {
      // An org deep dive moves on when its org analysis ends, not through the worker: ask for the
      // email to whoever it now waits for (the function sends it once per state).
      if (d && d.source === 'org' && prev?.id === d.id && prev.stage === 'code_check' && d.stage !== 'code_check') notifyDive(d.id);
      return d;
    });
    if (d?.source === 'org' && d.org_analysis_id) {
      const { data: run } = await supabase.from('ticket_org_analyses').select('status, progress, org_name')
        .eq('id', d.org_analysis_id).maybeSingle();
      setOrgRun((run as typeof orgRun) ?? null);
    } else setOrgRun(null);
    if (d) {
      const { data: evs } = await supabase.from('ticket_code_dive_events').select('*')
        .eq('dive_id', d.id).order('created_at');
      setEvents((evs ?? []) as DiveEvent[]);
    } else setEvents([]);
    // Code analyses already saved on the ticket: offered at the Scope step instead of a rerun.
    // On a deep dive from the org, any finished analysis on the ticket (org or code) can be taken.
    let q = supabase.from('ticket_org_analyses')
      .select('id, created_at, created_by, org_name, extra_context, analysis_md, usage')
      .eq('ticket_id', ticketId).eq('status', 'done');
    if (d?.source !== 'org') q = q.eq('connection', 'code');
    const { data: an } = await q.order('created_at', { ascending: false });
    setSaved(((an ?? []) as SavedAnalysis[]).filter((a) => (a.analysis_md ?? '').trim()));
  }, [ticketId]);

  const loadAccount = useCallback(async () => {
    if (!accountName.trim()) { setAccount(null); return; }
    const { data } = await supabase.from('concierge_accounts')
      .select('*')
      .ilike('name', accountName.trim()).limit(1);
    setAccount((data?.[0] as AccountDefaults | undefined) ?? null);
  }, [accountName]);

  // Load once the panel is shown (in a callback, so the first render is not redone at once).
  useEffect(() => {
    const t = window.setTimeout(() => { void load(); void loadAccount(); }, 0);
    return () => window.clearTimeout(t);
  }, [load, loadAccount]);

  useIncidentProgressChanged(ticketId, load);

  const isOrg = dive?.source === 'org';
  const isSupport = dive?.flow === 'support';
  // Support ticket: anyone with access can decide, so the cards treat the viewer as the reviewer.
  const reviewer = isSupport ? me : dive?.architect_email ?? null;
  // An org deep dive is working while its org analysis runs (no worker step).
  const orgRunning = !!dive && isOrg && dive.stage === 'code_check' && !dive.error;

  // Poll while the worker is on a step, or the org analysis runs.
  useEffect(() => {
    if (!dive?.pending_action && !orgRunning) return;
    const t = setInterval(() => { void load(); }, 4000);
    return () => clearInterval(t);
  }, [dive?.pending_action, orgRunning, load]);

  const call = async (fn: string, args: Record<string, unknown>) => {
    setBusy(true); setError(null);
    // Support ticket: anyone with access to the ticket can decide its gates. Whoever acts takes the
    // reviewer seat first, so the decision is recorded under their name.
    if (dive && dive.flow === 'support' && (dive.architect_email ?? '').toLowerCase() !== me && fn !== 'code_dive_retry') {
      const { error: takeErr } = await supabase.rpc('code_dive_take_review', { p_dive_id: dive.id });
      if (takeErr) { setBusy(false); setError(takeErr.message); return false; }
    }
    const { error: err } = await supabase.rpc(fn, args);
    setBusy(false);
    if (err) { setError(err.message); return false; }
    await load();
    announceIncidentProgress(ticketId);
    return true;
  };

  // Approvals on an imported analysis or on an org deep dive are applied in the cockpit, not by
  // the worker, so the email to whoever is next is asked for here.
  const decide = async (approve: boolean, note: string | null) => {
    if (!dive) return false;
    const ok = await call('code_dive_decide', { p_dive_id: dive.id, p_approve: approve, p_note: note });
    if (ok && (dive.source === 'org' || (dive.stage === 'architect_gate' && dive.imported_analysis_id))) notifyDive(dive.id);
    return ok;
  };

  /** Org deep dive: run the org analysis again (saved login) with every context so far, and link it. */
  const orgRerun = async (role: 'ba' | 'architect' | null, text: string, replace: boolean,
    objects: string[] = [], components: string[] = []) => {
    if (!dive) return false;
    setBusy(true); setError(null);
    try {
      const extra = orgContext(events, role && text.trim() ? { role, text, replace, actor: me } : null,
        objects.length + components.length ? [...objects, ...components] : [...dive.scope_objects, ...dive.scope_components]);
      const runId = await runOrgAnalysisWithSavedLogin(ticketId, extra);
      const { error: err } = await supabase.rpc('code_dive_org_rerun', {
        p_dive_id: dive.id, p_analysis_id: runId, p_text: text.trim() || null, p_replace: replace,
        p_objects: objects.length ? objects : null, p_components: components.length ? components : null,
      });
      if (err) throw err;
      await load();
      announceIncidentProgress(ticketId);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally { setBusy(false); }
  };

  const open = dive && !['developer', 'rejected', 'error'].includes(dive.stage);
  const running = !!dive?.pending_action || orgRunning;
  const latest = (kind: string) => [...events].reverse().find((e) => e.kind === kind);

  return (
    <section className="rounded-lg border border-violet-200 bg-violet-50/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-violet-900">
          {isOrg ? <><Cloud size={16} /> Incident progress: Deep Dive Analysis (org)</> : <><Code2 size={16} /> Deep Dive from code</>}
        </div>
        <span className="text-[11px] text-violet-900/70">
          {isOrg ? 'started from Deep Dive Analysis · gates decided in the cockpit' : 'ADLC engine · reads the client\'s code, no org login'}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <SectionTools className="order-last" />
          {!open && !formOpen && (
            <Button size="sm" onClick={() => { setFormOpen(true); setError(null); }}>
              {dive ? <RotateCcw size={14} /> : <Code2 size={14} />} {dive ? 'New deep dive' : 'Start deep dive'}
            </Button>
          )}
        </div>
      </div>

      {formOpen && !open && (
        <StartForm ticketId={ticketId} accountName={accountName} account={account} zips={zips}
          onCancel={() => setFormOpen(false)}
          onStarted={async () => { setFormOpen(false); await load(); await loadAccount(); }} />
      )}

      {dive && (
        <div className="mt-3 space-y-3">
          <Stepper stage={dive.stage} steps={isSupport ? SUPPORT_STEPS : STEPS} />
          <CodeSource dive={dive} accountName={accountName} ticketId={ticketId}
            fixFiles={(latest('pull_request')?.data as { files?: string[] } | undefined)?.files} />

          {running && (
            <div className="flex items-center gap-2 rounded border border-violet-200 bg-surface px-3 py-2 text-sm text-ink">
              <Loader2 size={14} className="animate-spin text-violet-700" />
              {isOrg ? (orgRun?.progress ?? dive.progress ?? 'Deep Dive Analysis: reading the client\'s org')
                : (dive.progress ?? 'Waiting for the ADLC worker…')}
            </div>
          )}

          {dive.error && !running && (
            <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
              <div className="flex items-center gap-2 font-medium"><AlertTriangle size={14} /> The last step failed</div>
              <div className="mt-1 whitespace-pre-wrap text-xs">{dive.error}</div>
              <Button size="sm" variant="secondary" className="mt-2" disabled={busy}
                onClick={() => void (isOrg ? orgRerun(null, '', false) : call('code_dive_retry', { p_dive_id: dive.id }))}>
                {busy ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />} {isOrg ? 'Run the org analysis again' : 'Retry'}
              </Button>
              {dive.stage === 'sandbox_deploy' && (isSupport || (dive.architect_email ?? '').toLowerCase() === me) && (
                <ResendFix busy={busy} error={dive.error ?? ''} onSend={(note) => call('code_dive_resend_fix', { p_dive_id: dive.id, p_note: note })} />
              )}
            </div>
          )}

          {!running && !dive.error && dive.stage === 'ba_gate' && isOrg && (
            <GateCard title="BA: incident accepted" role="ba" owner={dive.ba_email} me={me} busy={busy}
              summary={<><OrgBanner dive={dive} orgName={orgRun?.org_name ?? null} /><Markdown md={dive.result_md ?? ''} /></>}
              rerunNote="Add context and rerun, or Change context, runs the org analysis again with the saved login (2–5 minutes)."
              onDecide={decide}
              onContext={(text, replace) => orgRerun('ba', text, replace)} />
          )}

          {!running && !dive.error && dive.stage === 'ba_gate' && !isOrg && (
            <ReadinessReview key={`${dive.id}:${dive.version}:${latest('readiness')?.id ?? ''}`}
              report={readinessOf(latest('readiness'))} diveId={dive.id} version={dive.version}
              owner={dive.ba_email} me={me} busy={busy} support={isSupport}
              priorContext={events.filter((e) => e.kind === 'context' && e.role === 'ba' && e.body_md).map((e) => e.body_md as string)}
              onDecide={(approve, note) => call('code_dive_decide', { p_dive_id: dive.id, p_approve: approve, p_note: note })}
              onContext={(text, replace) => call('code_dive_add_context', { p_dive_id: dive.id, p_text: text, p_replace: replace })}
              onTakeOver={() => call('code_dive_set_owners', { p_dive_id: dive.id, p_ba_email: me, p_architect_email: null, p_developer_email: null })} />
          )}

          {!running && !dive.error && dive.stage === 'scope' && (
            <ScopeCard dive={dive} me={me} busy={busy} saved={saved}
              onSubmit={(objects, components) => isOrg
                ? orgRerun('architect', '', false, objects, components)
                : call('code_dive_set_scope', { p_dive_id: dive.id, p_objects: objects, p_components: components })}
              onUseExisting={(analysisId, objects, components) => call('code_dive_use_existing', {
                p_dive_id: dive.id, p_analysis_id: analysisId,
                p_objects: objects.length ? objects : null, p_components: components.length ? components : null,
              })} />
          )}

          {!running && !dive.error && dive.stage === 'architect_gate' && (
            <GateCard title={isSupport ? 'Design review' : 'Architect / tech lead: fix approach approved'} role="architect" owner={reviewer} me={me} busy={busy}
              summary={<>
                {isOrg ? <OrgBanner dive={dive} orgName={orgRun?.org_name ?? null} /> : dive.imported_analysis_id && <ImportedBanner dive={dive} />}
                <Markdown md={dive.result_md ?? latest('design')?.body_md ?? ''} />
              </>}
              needScope={!isOrg && !!dive.imported_analysis_id && dive.scope_objects.length + dive.scope_components.length === 0}
              rerunNote={isOrg ? 'Add context and rerun, or Change context, runs the org analysis again with the saved login (2–5 minutes).'
                : dive.imported_analysis_id ? 'Add context and rerun, or Change context, runs the engine\'s full analysis from the scope (about 5 minutes).' : undefined}
              onDecide={decide}
              onContext={(text, replace, objects, components) => isOrg ? orgRerun('architect', text, replace, objects, components) : call('code_dive_add_context', {
                p_dive_id: dive.id, p_text: text, p_replace: replace,
                p_objects: objects?.length ? objects : null, p_components: components?.length ? components : null,
              })} />
          )}

          {!running && !dive.error && dive.stage === 'info_request' && (
            <InfoRequestCard key={`${dive.id}:${dive.version}`} diveId={dive.id} owner={reviewer} me={me} busy={busy}
              questions={((latest('info_request')?.data as { questions?: string[] } | undefined)?.questions) ?? []}
              investigation={latest('investigation')?.body_md ?? ''}
              onAnswer={(text, skip) => call('code_dive_answer_info', { p_dive_id: dive.id, p_text: text, p_skip: skip })}
              onAnswerOne={(id, text, skip) => call('code_dive_answer_request', { p_request_id: id, p_text: text, p_skip: skip })} />
          )}

          {!running && !dive.error && dive.stage === 'drift_blocked' && (
            <RealignCard owner={reviewer} me={me} busy={busy} why={latest('build')?.body_md ?? ''}
              onBuild={(note) => call('code_dive_build_after_realign', { p_dive_id: dive.id, p_note: note })} />
          )}

          {!running && !dive.error && dive.stage === 'fix_review' && (
            <FixReviewCard key={`${dive.id}:${dive.version}`} dive={isSupport ? { ...dive, architect_email: me } : dive} me={me} busy={busy}
              review={latest('review')?.body_md ?? ''}
              onDecide={(approve, note) => call('code_dive_fix_review', { p_dive_id: dive.id, p_approve: approve, p_note: note })} />
          )}

          {!running && !dive.error && dive.stage === 'testing' && (
            <TestingCard key={`${dive.id}:${dive.version}:${latest('test_plan')?.id ?? ''}`} busy={busy}
              ticketId={ticketId} me={me} reviewer={reviewer} gaps={!!dive.evidence_gaps}
              check={dive.evidence_gaps ? latest('evidence_check') : undefined}
              onAccept={(note) => call('code_dive_accept_evidence', { p_dive_id: dive.id, p_note: note })}
              deployed={dive.sandbox_deploy_commit ? { commit: dive.sandbox_deploy_commit, url: dive.sandbox_deploy_url ?? null } : null}
              plan={latest('test_plan')?.body_md ?? ''}
              scenarios={((latest('test_plan')?.data as { scenarios?: Scenario[] } | undefined)?.scenarios) ?? []}
              onRecord={(results) => call('code_dive_record_tests', { p_dive_id: dive.id, p_results: results })} />
          )}

          {!running && !dive.error && dive.stage === 'release_review' && (
            <ReleaseCard key={`${dive.id}:${dive.version}:${latest('release')?.id ?? ''}`} dive={isSupport ? { ...dive, architect_email: me } : dive} me={me} busy={busy}
              pkg={[...events].reverse().find((e) => e.kind === 'release' && e.actor_type === 'ai')}
              onEvidence={(items) => call('code_dive_release_evidence', { p_dive_id: dive.id, p_items: items })}
              onDecide={(approve, note) => call('code_dive_release_decide', { p_dive_id: dive.id, p_approve: approve, p_note: note })} />
          )}

          {!running && !dive.error && dive.stage === 'prod_approval' && dive.prod_validation_ok == null && (
            <ReadyForProdCard key={`${dive.id}:${dive.version}`} dive={dive} busy={busy}
              summary={((([...events].reverse().find((e) => (e.data as { ready_summary?: unknown } | undefined)?.ready_summary)?.data) as { ready_summary?: ReadySummary } | undefined)?.ready_summary) ?? null}
              confirmed={((([...events].reverse().find((e) => (e.data as { ready_for_production?: boolean } | undefined)?.ready_for_production)?.data) as { summary?: string } | undefined)?.summary) ?? null}
              onConfirm={(note, summary) => call('code_dive_ready_for_prod', { p_dive_id: dive.id, p_note: note || null, p_summary: summary || null })}
              onDeploy={(note) => call('code_dive_deploy_ready', { p_dive_id: dive.id, p_note: note || null })} />
          )}

          {!running && !dive.error && dive.stage === 'prod_approval' && dive.prod_validation_ok != null && (
            <ProdApprovalCard key={`${dive.id}:${dive.version}`} dive={dive} busy={busy}
              check={[...events].reverse().find((e) => e.kind === 'production' && (e.data as { step?: string } | undefined)?.step === 'check')}
              onDeploy={(note) => call('code_dive_prod_deploy', { p_dive_id: dive.id, p_note: note || null })}
              onRecheck={() => call('code_dive_prod_recheck', { p_dive_id: dive.id })}
              onSendBack={(note) => call('code_dive_prod_send_back', { p_dive_id: dive.id, p_note: note })} />
          )}

          {!running && !dive.error && dive.stage === 'developer' && isSupport && dive.prod_deployed_at && (
            <ProdDoneCard key={`${dive.id}:${dive.version}`} dive={dive} busy={busy}
              onRollback={(note) => call('code_dive_prod_rollback', { p_dive_id: dive.id, p_note: note })} />
          )}

          {dive.stage === 'developer' && (
            <div className="rounded border border-emerald-200 bg-emerald-50/60 p-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-emerald-900">
                <ShieldCheck size={14} /> {isSupport
                  ? (dive.release_digest && dive.release_blocked === false
                    ? `Release approved by the reviewer (${dive.architect_email ?? '—'}): deploy the components in the release package from sandbox to production`
                    : dive.fix_pr_url ? `Fix approved by the reviewer (${dive.architect_email ?? '—'}): merge the pull request and deploy it to the sandbox org`
                    : `Design approved by the reviewer (${dive.architect_email ?? '—'})`)
                  : `Approved by the BA and the architect / tech lead: handed to ${dive.developer_email ?? 'the developer'}`}
              </div>
              {isOrg ? (
                <div className="mt-1.5 inline-flex items-center gap-1.5 rounded bg-sky-100 px-1.5 py-0.5 text-[11px] font-medium text-sky-900">
                  <Cloud size={11} /> Approved on the Deep Dive Analysis of the client's org · recorded in the cockpit only
                </div>
              ) : dive.imported_analysis_id && (
                <div className="mt-1.5 inline-flex items-center gap-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-900">
                  <FileInput size={11} /> Approved on an {importedLabel(dive)} · recorded in the cockpit only, not by the ADLC engine
                </div>
              )}
              {isSupport && dive.fix_pr_url && (
                <a href={dive.fix_pr_url} target="_blank" rel="noreferrer" className="mt-1.5 inline-block text-xs font-medium text-violet-900 underline">
                  {dive.fix_branch} · pull request on the sandbox repo
                </a>
              )}
              <div className="mt-2"><Markdown md={dive.result_md ?? ''} /></div>
            </div>
          )}

          {dive.stage === 'rejected' && (
            <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Rejected. {String([...events].reverse().find((e) => e.kind === 'gate' && e.actor_type === 'human')?.body_md ?? '')}
            </div>
          )}

          <Owners dive={dive} disabled={!open || running || busy}
            onSave={(ba, arch, dev) => call('code_dive_set_owners', { p_dive_id: dive.id, p_ba_email: ba, p_architect_email: arch, p_developer_email: dev })} />

          <div>
            <button type="button" className="flex items-center gap-1 text-xs font-medium text-violet-900"
              onClick={() => setHistoryOpen((v) => !v)}>
              {historyOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              History ({events.length}) · version {dive.version}
              {dive.cost_usd != null && <span className="text-muted"> · model cost ${dive.cost_usd.toFixed(2)}</span>}
            </button>
            {historyOpen && <History events={events} />}
          </div>
        </div>
      )}

      {error && <div className="mt-2 text-xs text-red-600">{error}</div>}
      {!dive && !formOpen && (
        <p className="mt-2 text-xs text-muted">
          Attach the client's code as a .zip on this ticket (or give its repository), then start. #{ticketNumber}
          {' '}Or start incident progress from Deep Dive Analysis above, with the client's org.
        </p>
      )}
    </section>
  );
}

function StartForm({ ticketId, accountName, account, zips, onCancel, onStarted }: {
  ticketId: string; accountName: string; account: AccountDefaults | null; zips: ConciergeAttachment[];
  onCancel: () => void; onStarted: () => Promise<void>;
}) {
  const hasAccountRepos = !!(account?.prod_repo_url || account?.sandbox_repo_url);
  const [source, setSource] = useState<string>(
    hasAccountRepos ? 'account' : zips[0]?.id ?? (account?.code_repo_url ? 'project' : 'repo'));
  const [repoUrl, setRepoUrl] = useState('');
  const [repoBranch, setRepoBranch] = useState('');
  const [ba, setBa] = useState(account?.dd_ba_email ?? '');
  const [arch, setArch] = useState(account?.dd_architect_email ?? '');
  const [dev, setDev] = useState(account?.dd_developer_email ?? '');
  const [projUrl, setProjUrl] = useState(account?.code_repo_url ?? '');
  const [projBranch, setProjBranch] = useState(account?.code_repo_branch ?? '');
  const [saveDefaults, setSaveDefaults] = useState(!account?.dd_ba_email);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const needsConsent = !isDemo(accountName) && !account?.dd_consent_by;

  const start = async () => {
    setErr(null);
    if (source === 'account' && !arch.trim()) { setErr('Name the reviewer.'); return; }
    if (source !== 'account' && (!ba.trim() || !arch.trim())) { setErr('Name the BA and the architect / tech lead.'); return; }
    if (source === 'repo' && !repoUrl.trim()) { setErr('Give the incident repository URL, or pick a zip.'); return; }
    if (source === 'project' && !projUrl.trim()) { setErr('Give the project repository URL.'); return; }
    if (needsConsent && source !== 'account') { setErr('Record the client\'s consent on the account page first (Code repositories).'); return; }
    setBusy(true);
    try {
      if (source !== 'account' && (saveDefaults || source === 'project')) {
        const { error } = await supabase.rpc('code_dive_set_account_defaults', {
          p_account_name: accountName, p_repo_url: projUrl, p_repo_branch: projBranch,
          p_ba_email: ba, p_architect_email: arch, p_developer_email: dev,
        });
        if (error) throw error;
      }
      const zip = source !== 'repo' && source !== 'project' && source !== 'account' ? source : null;
      const { error } = await supabase.rpc('code_dive_start', {
        p_ticket_id: ticketId, p_attachment_id: zip,
        p_repo_url: source === 'repo' ? repoUrl : (source === 'project' ? projUrl : null),
        p_repo_branch: source === 'repo' ? repoBranch : (source === 'project' ? projBranch : null),
        // a support ticket: the reviewer also holds the engine's requirement gate
        p_ba_email: source === 'account' ? arch : ba, p_architect_email: arch, p_developer_email: dev,
      });
      if (error) throw error;
      await onStarted();
    } catch (e) {
      setErr((e as Error).message);
    } finally { setBusy(false); }
  };

  const options = [
    ...(hasAccountRepos ? [{ value: 'account', label: 'Account repos: production, then sandbox' }] : []),
    ...zips.map((z) => ({ value: z.id, label: `Attached zip: ${z.fileName}` })),
    { value: 'repo', label: 'Incident repository (URL)' },
    { value: 'project', label: 'Project repository only' },
  ];

  return (
    <div className="mt-3 space-y-3 rounded border border-violet-200 bg-surface p-3 text-sm">
      <div className="flex items-center justify-between">
        <span className="font-medium text-ink">Start a deep dive from code</span>
        <button type="button" onClick={onCancel} aria-label="Close" className="text-muted hover:text-ink"><X size={14} /></button>
      </div>
      <Select label="Incident code" value={source} onChange={(e) => setSource(e.target.value)} options={options} />
      {source === 'repo' && (
        <div className="grid grid-cols-[minmax(0,1fr)_140px] gap-2">
          <Input label="Repository URL" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} placeholder="https://github.com/org/repo" />
          <Input label="Branch" value={repoBranch} onChange={(e) => setRepoBranch(e.target.value)} placeholder="main" />
        </div>
      )}
      {source === 'account' && (
        <div className="rounded border border-line bg-surface-2/70 px-2 py-1.5 text-[11px] text-muted">
          <div>Production: <span className="text-ink">{account?.prod_repo_url ? `${account.prod_repo_url}${account.prod_repo_branch ? ` (${account.prod_repo_branch})` : ''}` : 'not set, skipped'}</span></div>
          <div>Sandbox: <span className="text-ink">{account?.sandbox_repo_url ? `${account.sandbox_repo_url}${account.sandbox_repo_branch ? ` (${account.sandbox_repo_branch})` : ''}` : 'not set'}</span></div>
          <div className="mt-0.5">Change these on the account page.</div>
        </div>
      )}
      {source !== 'account' && <div className="grid grid-cols-[minmax(0,1fr)_140px] gap-2">
        <Input label="Project repository (account default, optional)" value={projUrl} onChange={(e) => setProjUrl(e.target.value)} placeholder="https://github.com/org/repo" />
        <Input label="Branch" value={projBranch} onChange={(e) => setProjBranch(e.target.value)} placeholder="main" />
      </div>}
      {source !== 'account' && <p className="text-[11px] text-muted">When both are given, the two are compared by content. The incident's code is used.</p>}
      {source === 'account' ? (
        <div className="grid grid-cols-2 gap-2">
          <Input label="Reviewer" value={arch} onChange={(e) => { setArch(e.target.value); setBa(e.target.value); }} placeholder="name@simpliigence.com" />
          <p className="self-end text-[11px] text-muted">A support ticket has one reviewer: readiness questions, information requests and the design review.</p>
        </div>
      ) : <div className="grid grid-cols-3 gap-2">
        <Input label="BA" value={ba} onChange={(e) => setBa(e.target.value)} placeholder="name@simpliigence.com" />
        <Input label="Architect / tech lead" value={arch} onChange={(e) => setArch(e.target.value)} placeholder="name@simpliigence.com" />
        <Input label="Developer" value={dev} onChange={(e) => setDev(e.target.value)} placeholder="name@simpliigence.com" />
      </div>}
      {source !== 'account' && <label className="flex items-center gap-2 text-xs text-ink">
        <input type="checkbox" checked={saveDefaults} onChange={(e) => setSaveDefaults(e.target.checked)} />
        Save the repository and these people as the defaults for {accountName || 'this account'}
      </label>}
      {needsConsent && source === 'account' && (
        <p className="rounded border border-line bg-surface-2/70 px-2 py-1.5 text-[11px] text-muted">
          No client consent is recorded for {accountName || 'this account'}. This support ticket runs under the managed-services
          agreement, recorded under the reviewer's name. A written consent can be added on the account page.
        </p>
      )}
      {needsConsent && source !== 'account' && (
        <div className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
          <div className="font-medium">Client consent is not recorded for {accountName || 'this account'}</div>
          <p className="mt-0.5 text-[11px] text-amber-900/80">
            Outside a support ticket on the account's repos, the AI cannot read a real client's code until the client's written
            consent to send it to the model provider is recorded. Record it once on the account page, under Code repositories.
          </p>
        </div>
      )}
      {account?.dd_consent_by && (
        <p className="text-[11px] text-muted">Consent recorded by {account.dd_consent_by} on {account.dd_consent_on}{account.dd_consent_ref ? ` (${account.dd_consent_ref})` : ''}.</p>
      )}
      {err && <div className="text-xs text-red-600">{err}</div>}
      <Button size="sm" disabled={busy || (needsConsent && source !== 'account')} onClick={() => void start()}>
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Code2 size={14} />} Start
      </Button>
    </div>
  );
}

function Stepper({ stage, steps }: { stage: Stage; steps: { stage: Stage[]; label: string }[] }) {
  const at = steps.findIndex((s) => s.stage.includes(stage));
  return (
    <div className={`grid ${steps.length > 5 ? 'grid-cols-4' : 'grid-cols-5'} gap-1.5 text-[11px]`}>
      {steps.map((s, i) => {
        const done = stage === 'developer' ? i <= at : i < at;
        const now = i === at && stage !== 'developer';
        return (
          <div key={s.label} className={`rounded px-2 py-1.5 text-center ${done ? 'bg-emerald-100 text-emerald-900'
            : now ? 'border border-violet-400 bg-surface font-medium text-violet-900' : 'bg-surface-2 text-muted'}`}>
            {done && <Check size={11} className="mr-1 inline" />}{s.label}
          </div>
        );
      })}
    </div>
  );
}

function CodeSource({ dive, accountName, ticketId, fixFiles }: { dive: Dive; accountName: string; ticketId: string; fixFiles?: string[] }) {
  if (!dive.code_summary && !dive.incident_fingerprint && !dive.project_fingerprint) return null;
  return (
    <div className="rounded border border-violet-200 bg-surface px-3 py-2 text-xs">
      <div className="font-medium text-ink">Code source</div>
      <div className="mt-1 grid grid-cols-[90px_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-muted">
        {dive.prod_repo_url && (<><span>Production</span><span className="text-ink">{`${dive.prod_repo_url}${dive.prod_repo_branch ? ` (${dive.prod_repo_branch})` : ''}${dive.prod_commit ? ` · commit ${dive.prod_commit.slice(0, 10)}` : ''}`}</span></>)}
        {dive.sandbox_repo_url && (<><span>Sandbox</span><span className="text-ink">{`${dive.sandbox_repo_url}${dive.sandbox_repo_branch ? ` (${dive.sandbox_repo_branch})` : ''}${dive.sandbox_commit ? ` · commit ${dive.sandbox_commit.slice(0, 10)}` : ''}`}</span></>)}
        {!dive.prod_repo_url && !dive.sandbox_repo_url && (<>
        <span>Incident</span><span className="text-ink">{dive.incident_fingerprint ? `fingerprint ${dive.incident_fingerprint.slice(0, 10)}` : '—'}</span>
        <span>Project</span><span className="text-ink">{dive.project_repo_url ? `${dive.project_repo_url}${dive.project_repo_branch ? ` (${dive.project_repo_branch})` : ''}${dive.project_fingerprint ? ` · fingerprint ${dive.project_fingerprint.slice(0, 10)}` : ''}` : '—'}</span>
        </>)}
      </div>
      {dive.code_summary && (
        <div className={`mt-1.5 inline-block rounded px-1.5 py-0.5 ${dive.code_same === false ? 'bg-amber-100 text-amber-900' : 'bg-violet-100 text-violet-900'}`}>
          {dive.code_summary}
        </div>
      )}
      {!!dive.drift_files?.length && (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-amber-900">Files that differ between production and sandbox ({dive.code_diff_files ?? dive.drift_files.length})</summary>
          <ul className="mt-1 max-h-48 overflow-auto font-mono text-[11px] text-ink">
            {dive.drift_files.map((f) => <li key={f}>{f}</li>)}
          </ul>
        </details>
      )}
      {dive.prod_repo_url && dive.sandbox_repo_url && dive.code_same === false && (
        <div className="mt-2"><DriftSyncButton accountName={accountName} ticketId={ticketId} fixFiles={fixFiles} /></div>
      )}
    </div>
  );
}

/** The readiness report kept with the event, or read from its printed text. */
function readinessOf(ev?: DiveEvent): ReadinessData {
  const r = ev?.data?.report as ReadinessData | null | undefined;
  return r ?? parseReadinessText(ev?.body_md ?? '');
}

interface AiRequest {
  id: string; round: number; kind: 'data' | 'question' | 'file'; question: string; why: string; soql: string;
  status: 'open' | 'answered' | 'skipped'; answer: string | null; answered_by: string | null;
}
const REQUEST_KIND: Record<AiRequest['kind'], string> = { data: 'Data (SOQL)', question: 'Decision', file: 'File' };

/** Support ticket: the investigation needs what the code cannot show. Each request (data with a
 * read-only SOQL query to run in your own Salesforce session, a decision, or a file) is answered or
 * skipped on its own, and every answer is saved as an internal note the AI reads. When none is open,
 * the analysis runs again with the answers (or, all skipped, the design is drafted). A deep dive that
 * raised plain questions before requests existed is answered in one go, as before. */
function InfoRequestCard({ diveId, owner, me, busy, questions, investigation, onAnswer, onAnswerOne }: {
  diveId: string; owner: string | null; me: string; busy: boolean; questions: string[]; investigation: string;
  onAnswer: (text: string, skip: boolean) => Promise<boolean>;
  onAnswerOne: (id: string, text: string, skip: boolean) => Promise<boolean>;
}) {
  const mine = !!owner && owner.toLowerCase() === me;
  const [text, setText] = useState('');
  const [showInvestigation, setShowInvestigation] = useState(false);
  const [requests, setRequests] = useState<AiRequest[] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);

  const loadRequests = useCallback(async () => {
    const { data, error } = await supabase.from('ticket_ai_requests').select('*').eq('dive_id', diveId).order('created_at');
    const rows = error ? [] : ((data ?? []) as AiRequest[]);
    const round = Math.max(...rows.map((r) => r.round), -1);
    setRequests(rows.filter((r) => r.round === round));
  }, [diveId]);
  useEffect(() => {
    const t = window.setTimeout(() => void loadRequests(), 0);
    return () => window.clearTimeout(t);
  }, [loadRequests]);

  const answerOne = async (id: string, skip: boolean) => {
    if (await onAnswerOne(id, drafts[id] ?? '', skip)) await loadRequests();
  };
  const copy = async (id: string, soql: string) => {
    try { await navigator.clipboard.writeText(soql); setCopied(id); window.setTimeout(() => setCopied(null), 1500); } catch { /* ignore */ }
  };
  const open = (requests ?? []).filter((r) => r.status === 'open').length;

  return (
    <div className="rounded border border-amber-300 bg-amber-50/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-ink">The AI needs more information</span>
        {requests && requests.length > 0 && <span className="text-xs text-muted">{open} of {requests.length} open</span>}
        <span className="ml-auto text-xs text-muted">{mine ? 'Your answer' : `Waiting for ${owner ?? '—'} (reviewer)`}</span>
      </div>
      {requests && requests.length > 0 ? (
        <>
          <p className="mt-1 text-[11px] text-muted">
            The code alone cannot answer these. Answer each one, or skip it. For data, run the SOQL in your own Salesforce session
            and paste what it returns: the AI never runs it and never logs in. Every answer is saved as an internal note on the ticket.
            When none is open, the analysis runs again with the answers.
          </p>
          <ol className="mt-2 space-y-2">
            {requests.map((r, i) => (
              <li key={r.id} className="rounded border border-line bg-surface p-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-muted">{i + 1}.</span>
                  <span className="rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-violet-900">{REQUEST_KIND[r.kind]}</span>
                  <span className="font-medium text-ink">{r.question}</span>
                  {r.status !== 'open' && (
                    <span className={`ml-auto rounded px-1.5 py-0.5 text-[10px] font-semibold ${r.status === 'answered' ? 'bg-emerald-100 text-emerald-900' : 'bg-surface-2 text-muted'}`}>
                      {r.status === 'answered' ? 'Answered' : 'Skipped'}{r.answered_by ? ` by ${r.answered_by}` : ''}
                    </span>
                  )}
                </div>
                {r.why && <p className="mt-1 text-xs text-muted">Why: {r.why}</p>}
                {r.soql && (
                  <div className="mt-1 flex items-start gap-2">
                    <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap rounded bg-surface-2 p-1.5 text-[11px] text-ink">{r.soql}</pre>
                    <Button size="sm" variant="ghost" onClick={() => void copy(r.id, r.soql)}>{copied === r.id ? 'Copied' : 'Copy'}</Button>
                  </div>
                )}
                {r.status !== 'open' && r.answer && <p className="mt-1 whitespace-pre-wrap text-xs text-ink/80">{r.answer}</p>}
                {r.status === 'open' && mine && (
                  <div className="mt-2 space-y-1.5">
                    <Textarea rows={r.kind === 'data' ? 4 : 2} value={drafts[r.id] ?? ''}
                      onChange={(e) => setDrafts((d) => ({ ...d, [r.id]: e.target.value }))}
                      placeholder={r.kind === 'data' ? 'Paste what the query returned (or a summary of it).' : 'Your answer. To widen what the AI looks at, say so here.'} />
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" disabled={busy || !(drafts[r.id] ?? '').trim()} onClick={() => void answerOne(r.id, false)}><MessageSquarePlus size={12} /> Answer</Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void answerOne(r.id, true)}><X size={12} /> Skip</Button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ol>
        </>
      ) : (
        <>
          <p className="mt-1 text-[11px] text-muted">
            The investigation read the code and left these questions about this ticket. Answer them here (from what you know, or after asking the client),
            and the investigation runs again with your answer. Or skip them, and the design is drafted with them open. The answer is saved as an internal note.
          </p>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-ink">
            {questions.map((q) => <li key={q}>{q}</li>)}
          </ol>
          {mine && requests !== null && (
            <div className="mt-3 space-y-2">
              <Textarea rows={4} value={text} onChange={(e) => setText(e.target.value)}
                placeholder="Answer each question by its number. To widen what the AI looks at, say so here." />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy || !text.trim()} onClick={() => void onAnswer(text, false)}><MessageSquarePlus size={12} /> Answer and rerun</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onAnswer(text, true)}><X size={12} /> Skip the questions</Button>
              </div>
            </div>
          )}
        </>
      )}
      <button type="button" className="mt-2 flex items-center gap-1 text-xs font-medium text-violet-900" onClick={() => setShowInvestigation((v) => !v)}>
        {showInvestigation ? <ChevronUp size={12} /> : <ChevronDown size={12} />} What the investigation found
      </button>
      {showInvestigation && <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 text-[11px] text-ink">{investigation}</pre>}
    </div>
  );
}

/** The sandbox deploy failed for a reason in the fix itself: send it back to be built again. */
function ResendFix({ busy, error, onSend }: { busy: boolean; error: string; onSend: (note: string) => Promise<boolean> }) {
  // The Salesforce errors from the deploy run, ready to send back to the AI as they are (edit if needed).
  const report = error.replace(/^The sandbox deploy failed:\s*/, '').split(/\nRun: /)[0].trim();
  const [note, setNote] = useState(report ? `The sandbox deploy failed with these Salesforce errors. Fix exactly these and keep everything else:\n${report}` : '');
  return (
    <div className="mt-3 space-y-1.5 border-t border-red-200 pt-2">
      <div className="text-xs font-medium">Send the fix back to the AI with these errors, to be built again</div>
      <Textarea rows={5} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What must change (the deploy error, for example)" />
      <Button size="sm" variant="ghost" disabled={busy || !note.trim()} onClick={() => void onSend(note)}><X size={12} /> Send the fix back</Button>
    </div>
  );
}

/** Support ticket: the production check is done (release branch, drift, validation with tests).
 * Anyone with access to the ticket approves the deploy, usually the reviewer. Drift is a hard stop:
 * the deploy then needs a written approval of the change for production. */
function ProdApprovalCard({ dive, busy, check, onDeploy, onRecheck, onSendBack }: {
  dive: Dive; busy: boolean; check?: DiveEvent;
  onDeploy: (note: string) => Promise<boolean>; onRecheck: () => Promise<boolean>; onSendBack: (note: string) => Promise<boolean>;
}) {
  const d = (check?.data ?? {}) as { run?: string; new?: string[]; removed?: string[]; tests_run?: number | null; tests_failed?: number | null;
    coverage?: string[]; problems?: string[]; test_failures?: string[] };
  const drift = dive.prod_drift ?? [];
  const valid = dive.prod_validation_ok === true;
  const [note, setNote] = useState('');
  const [back, setBack] = useState('');
  return (
    <div className="rounded border border-violet-300 bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-ink">Production: approve the deploy</span>
        <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${valid ? 'bg-emerald-100 text-emerald-900' : 'bg-red-100 text-red-900'}`}>
          {valid ? 'Validated in production' : 'Validation failed'}</span>
        <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${drift.length ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-900'}`}>
          {drift.length ? `Drift in ${drift.length} file${drift.length === 1 ? '' : 's'}` : 'No drift'}</span>
      </div>
      <p className="mt-1 text-[11px] text-muted">
        The release was validated in the client's production org with its tests. Nothing has changed there yet. A copy of the listed
        components was read from production first, for rollback. Anyone with access to this ticket can approve the deploy.
      </p>
      <div className="mt-2 space-y-1 text-xs text-ink">
        {d.tests_run != null && <div>Tests: {d.tests_run - (d.tests_failed ?? 0)} of {d.tests_run} passed{d.coverage?.length ? `. Coverage: ${d.coverage.join(', ')}` : ''}</div>}
        {d.run && <div><a className="underline" href={d.run} target="_blank" rel="noreferrer">Production check run</a>
          {dive.prod_release_pr_url && <> · <a className="underline" href={dive.prod_release_pr_url} target="_blank" rel="noreferrer">Release pull request (production repo)</a></>}</div>}
        {!!d.new?.length && <div>New in this release (a rollback cannot restore them): {d.new.join(', ')}</div>}
        {!!d.removed?.length && <div>Deleted by the fix, not deployed (remove by hand): {d.removed.join(', ')}</div>}
      </div>
      {!!drift.length && (
        <div className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
          <div className="font-semibold">Production differs from what the fix was built on</div>
          <p className="mt-0.5">The deploy would overwrite these. Look at each one in the release pull request before you approve.</p>
          <ul className="mt-1 list-disc pl-4">{drift.map((x) => <li key={x.path}><span className="font-mono">{x.path}</span>: {x.why}</li>)}</ul>
        </div>
      )}
      {!valid && !!(d.problems?.length || d.test_failures?.length) && (
        <ul className="mt-2 list-disc rounded border border-red-200 bg-red-50 p-2 pl-6 text-xs text-red-900">
          {[...(d.problems ?? []), ...(d.test_failures ?? [])].slice(0, 30).map((x) => <li key={x}>{x}</li>)}
        </ul>
      )}
      <div className="mt-3 space-y-2">
        {valid && (
          <>
            <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)}
              placeholder={drift.length ? 'Required: why this change is approved for production, given the drift' : 'Note (optional)'} />
            <Button size="sm" disabled={busy || (drift.length > 0 && !note.trim())} onClick={() => void onDeploy(note)}>
              <ShieldCheck size={12} /> Approve and deploy to production
            </Button>
          </>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void onRecheck()}><RotateCcw size={12} /> Run the production check again</Button>
        </div>
        <div className="space-y-1.5 border-t border-line pt-2">
          <Textarea rows={2} value={back} onChange={(e) => setBack(e.target.value)} placeholder="Or send the fix back: what must change" />
          <Button size="sm" variant="ghost" disabled={busy || !back.trim()} onClick={() => void onSendBack(back)}><X size={12} /> Send the fix back</Button>
        </div>
      </div>
    </div>
  );
}

/** Support ticket: tested in the sandbox and merged. First a person confirms the fix is ready for production
 * (their name is stamped and a note is posted on the ticket). Then anyone with access can deploy: the worker
 * checks production for drift and validates with tests as part of the deploy, and stops if either fails. */
interface ReadySummary { files: string[]; removed: string[]; components_md: string; steps: string[]; text: string }

function ReadyForProdCard({ dive, busy, summary, confirmed, onConfirm, onDeploy }: {
  dive: Dive; busy: boolean; summary: ReadySummary | null; confirmed: string | null;
  onConfirm: (note: string, summary: string) => Promise<boolean>; onDeploy: (note: string) => Promise<boolean>;
}) {
  const [note, setNote] = useState('');
  const [steps, setSteps] = useState((summary?.steps ?? []).map((x) => `- ${x}`).join('\n'));
  const ready = !!dive.ready_for_prod_at;
  const composed = summary
    ? `Components to deploy to production:\n${summary.components_md}`
      + (summary.removed.length ? `\n\nDeleted by the fix (remove by hand in production): ${summary.removed.join(', ')}` : '')
      + (steps.trim() ? `\n\nAfter the deploy:\n${steps.trim()}` : '\n\nAfter the deploy: nothing.')
    : '';
  return (
    <div className="rounded border border-violet-300 bg-surface p-3">
      <div className="text-sm font-semibold text-ink">{ready ? 'Ready for production' : 'Confirm the fix is ready for production'}</div>
      {ready ? (
        <div className="mt-1 inline-flex items-center gap-1.5 rounded bg-emerald-100 px-1.5 py-0.5 text-[11px] font-medium text-emerald-900">
          <ShieldCheck size={11} /> Confirmed by {dive.ready_for_prod_name ?? dive.ready_for_prod_by} on {new Date(dive.ready_for_prod_at as string).toLocaleString()}
        </div>
      ) : (
        <p className="mt-1 text-[11px] text-muted">
          The fix passed testing in the sandbox and its pull request was merged. Confirming stamps your name on the ticket and
          posts a "Ready for production" note on it. Nothing changes in production.
        </p>
      )}
      {dive.fix_pr_url && <a href={dive.fix_pr_url} target="_blank" rel="noreferrer" className="mt-1 block text-xs font-medium text-violet-900 underline">{dive.fix_branch ?? 'Fix'} · pull request</a>}
      {ready && confirmed && (
        <div className="mt-2 whitespace-pre-wrap rounded border border-line bg-surface-2 p-2 text-xs text-ink">{confirmed}</div>
      )}
      {summary && !(ready && confirmed) && (
        <div className="mt-2 rounded border border-line bg-surface-2 p-2">
          <div className="text-xs font-semibold text-ink">Components to deploy to production</div>
          <div className="text-xs"><Markdown md={summary.components_md} /></div>
          {summary.removed.length > 0 && <div className="mt-1 text-xs text-amber-900">Deleted by the fix (remove by hand in production): {summary.removed.join(', ')}</div>}
          <div className="mt-2 text-xs font-semibold text-ink">After the deploy (agreed steps)</div>
          {ready
            ? <div className="whitespace-pre-wrap text-xs text-ink">{steps.trim() || 'Nothing.'}</div>
            : <Textarea rows={3} value={steps} onChange={(e) => setSteps(e.target.value)}
                placeholder="Steps after the deploy, one per line (for example: give read/edit on Asset.Opportunity__c to the Field and Standard profiles). Leave empty if none." />}
          {!ready && <p className="mt-1 text-[11px] text-muted">Confirming puts this list into the ticket's resolution.</p>}
        </div>
      )}
      {ready && (
        <p className="mt-2 text-[11px] text-muted">
          Deploy to production: the components are first read from production (for rollback), production is checked for drift,
          and the release is validated there with its tests. It deploys only if there is no drift and the validation passes;
          otherwise it stops here for a decision.
        </p>
      )}
      <div className="mt-2 space-y-2">
        <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" />
        {ready
          ? <Button size="sm" disabled={busy} onClick={() => void onDeploy(note)}><ShieldCheck size={12} /> Deploy to production</Button>
          : <Button size="sm" disabled={busy} onClick={() => void onConfirm(note, composed)}><ShieldCheck size={12} /> Confirm ready for production</Button>}
      </div>
    </div>
  );
}

/** Deployed to production. Roll back redeploys the copy read from production before the deploy. */
function ProdDoneCard({ dive, busy, onRollback }: { dive: Dive; busy: boolean; onRollback: (note: string) => Promise<boolean> }) {
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded border border-emerald-200 bg-emerald-50/60 p-3 text-sm">
      <div className="font-semibold text-emerald-900">
        Deployed to production{dive.prod_deployed_by ? ` (approved by ${dive.prod_deployed_by})` : ''}
        {dive.prod_rolled_back_at ? ', then rolled back' : ''}
      </div>
      {!dive.prod_rolled_back_at && (
        <>
          <button type="button" className="mt-1 text-xs font-medium text-red-800 underline" onClick={() => setOpen((v) => !v)}>Roll back…</button>
          {open && (
            <div className="mt-2 space-y-1.5">
              <p className="text-[11px] text-muted">Redeploys the copy read from production before the deploy. Components new in this release are not removed: they are listed for removal by hand.</p>
              <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why it is rolled back" />
              <Button size="sm" variant="secondary" disabled={busy || !note.trim()} onClick={() => void onRollback(note)}><RotateCcw size={12} /> Roll back production</Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

interface Scenario { id: string; kind: string; priority: string; title: string }
type TestResult = 'pass' | 'fail' | 'blocked' | 'waived';

/** Support ticket: the engine's test plan for the reviewed fix. Whoever ran it on the sandbox records
 * each scenario; anything but a pass needs a note. A failure sends the fix back to be rebuilt. */
interface EvidenceCheck { scenario: string; verdict: 'supported' | 'weak' | 'missing'; reason: string }
interface ScenarioRow { result: TestResult | ''; note: string; files: { id: string; name: string }[] }

/** Support ticket: the developer confirms the fix on the sandbox. Each scenario's result comes with its
 * evidence (what was seen, screenshots or files). When all passed or were waived, the AI checks the
 * evidence against the test plan and the ticket; gaps come back here, for more evidence or for the
 * reviewer to accept with a reason. A failure sends the fix back to be built again. */
function TestingCard({ busy, ticketId, me, reviewer, gaps, check, deployed, plan, scenarios, onRecord, onAccept }: {
  busy: boolean; ticketId: string; me: string; reviewer: string | null; gaps: boolean; check?: DiveEvent;
  deployed: { commit: string; url: string | null } | null; plan: string; scenarios: Scenario[];
  onRecord: (results: { scenario: string; result: TestResult; note: string; attachments: string[] }[]) => Promise<boolean>;
  onAccept: (note: string) => Promise<boolean>;
}) {
  const uploadAttachment = useConciergeStore((s) => s.uploadAttachment);
  const checks = ((check?.data as { checks?: EvidenceCheck[] } | undefined)?.checks) ?? [];
  const verdict = (id: string) => checks.find((c) => c.scenario === id);
  const [rows, setRows] = useState<Record<string, ScenarioRow>>({});
  const [showPlan, setShowPlan] = useState(!gaps);
  const [uploading, setUploading] = useState<string | null>(null);
  const [upError, setUpError] = useState<string | null>(null);
  const [acceptNote, setAcceptNote] = useState('');
  const isReviewer = !!reviewer && reviewer.toLowerCase() === me;
  const row = (id: string): ScenarioRow => rows[id] ?? { result: '', note: '', files: [] };
  const set = (id: string, patch: Partial<ScenarioRow>) => setRows((r) => ({ ...r, [id]: { ...row(id), ...patch } }));
  const addFiles = async (id: string, list: FileList | null) => {
    if (!list?.length) return;
    setUploading(id); setUpError(null);
    const added: { id: string; name: string }[] = [];
    for (const f of Array.from(list)) {
      const res = await uploadAttachment(ticketId, f);
      if (res.ok && res.id) added.push({ id: res.id, name: f.name });
      else setUpError(res.message ?? `Upload failed for ${f.name}`);
    }
    setRows((r) => { const cur = r[id] ?? { result: '', note: '', files: [] }; return { ...r, [id]: { ...cur, files: [...cur.files, ...added] } }; });
    setUploading(null);
  };
  const chosen = scenarios.filter((sc) => row(sc.id).result);
  const missingEvidence = chosen.some((sc) => {
    const r = row(sc.id);
    return r.result === 'pass' ? !r.note.trim() && r.files.length === 0 : !r.note.trim();
  });
  return (
    <div className="rounded border border-violet-300 bg-surface p-3">
      <div className="text-sm font-semibold text-ink">Confirm the fix on the sandbox</div>
      {deployed ? (
        <p className="mt-1 text-xs text-emerald-900">
          Deployed to the sandbox org from commit {deployed.commit.slice(0, 10)}
          {deployed.url && <> (<a className="underline" href={deployed.url} target="_blank" rel="noreferrer">deploy run</a>)</>}.
        </p>
      ) : (
        <p className="mt-1 text-xs text-amber-900">Deploy the pull request to the sandbox org before you test.</p>
      )}
      <p className="mt-1 text-[11px] text-muted">
        Run each scenario on the sandbox org and record what happened, with the evidence: what you saw, and screenshots or files.
        When every scenario has passed or been waived, the AI checks the evidence against the test plan and the ticket. Gaps come
        back here. With none, the pull request is merged and the release package for production is prepared. A failure sends the fix
        back to be built again. The notes, screenshots and small text files are sent to the AI model for this check, so leave out
        client data the evidence does not need.
      </p>
      {gaps && (
        <div className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
          <div className="font-semibold">The AI check found gaps in the evidence</div>
          <p className="mt-0.5">Add evidence for the scenarios marked below and record them again, or the reviewer accepts the gaps with a reason.</p>
          {isReviewer && (
            <div className="mt-2 space-y-1.5">
              <Textarea rows={2} value={acceptNote} onChange={(e) => setAcceptNote(e.target.value)} placeholder="Why the evidence is enough" />
              <Button size="sm" variant="secondary" disabled={busy || !acceptNote.trim()} onClick={() => void onAccept(acceptNote)}>
                <Check size={12} /> Accept the gaps and go on to the release
              </Button>
            </div>
          )}
        </div>
      )}
      <button type="button" className="mt-2 flex items-center gap-1 text-xs font-medium text-violet-900" onClick={() => setShowPlan((v) => !v)}>
        {showPlan ? <ChevronUp size={12} /> : <ChevronDown size={12} />} The test plan (steps and what to expect)
      </button>
      {showPlan && <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px] text-ink">{plan}</pre>}
      {upError && <div className="mt-2 text-xs text-red-700">{upError}</div>}
      <div className="mt-3 space-y-2">
        {scenarios.map((sc) => {
          const v = verdict(sc.id);
          const r = row(sc.id);
          return (
            <div key={sc.id} className="grid grid-cols-[minmax(0,1fr)_130px] gap-2 rounded border border-line p-2">
              <div className="text-sm text-ink"><span className="font-medium">{sc.id}</span> {sc.title}
                <span className="ml-1 text-[11px] text-muted">({sc.kind}, {sc.priority})</span>
                {v && (
                  <div className={`mt-1 text-[11px] ${v.verdict === 'supported' ? 'text-emerald-800' : 'text-amber-900'}`}>
                    AI check: <span className="font-semibold">{v.verdict}</span>. {v.reason}
                  </div>
                )}
              </div>
              <Select value={r.result} onChange={(e) => set(sc.id, { result: e.target.value as TestResult | '' })}
                options={[{ value: '', label: 'Not run yet' }, { value: 'pass', label: 'Pass' }, { value: 'fail', label: 'Fail' },
                  { value: 'blocked', label: 'Blocked' }, { value: 'waived', label: 'Waived' }]} />
              {r.result && (
                <div className="col-span-2 space-y-1.5">
                  <Input value={r.note} onChange={(e) => set(sc.id, { note: e.target.value })}
                    placeholder={r.result === 'waived' ? 'Why it is not run' : 'What you saw (the record, the values, the outcome)'} />
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <label className="cursor-pointer rounded border border-line px-2 py-0.5 font-medium text-violet-900 hover:bg-surface-2">
                      {uploading === sc.id ? 'Uploading…' : 'Add screenshot or file'}
                      <input type="file" multiple className="hidden" disabled={uploading !== null}
                        onChange={(e) => { void addFiles(sc.id, e.target.files); e.target.value = ''; }} />
                    </label>
                    {r.files.map((f) => (
                      <span key={f.id} className="inline-flex items-center gap-1 rounded bg-surface-2 px-1.5 py-0.5 text-ink">
                        {f.name}
                        <button type="button" className="text-muted" onClick={() => set(sc.id, { files: r.files.filter((x) => x.id !== f.id) })}><X size={10} /></button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <Button size="sm" className="mt-2" disabled={busy || uploading !== null || !chosen.length || missingEvidence}
        onClick={() => void onRecord(chosen.map((sc) => ({ scenario: sc.id, result: row(sc.id).result as TestResult,
          note: row(sc.id).note, attachments: row(sc.id).files.map((f) => f.id) })))}>
        <Check size={12} /> Record {chosen.length} result{chosen.length === 1 ? '' : 's'}
      </Button>
      {missingEvidence && <div className="mt-1 text-[11px] text-muted">Each result needs evidence: what you saw, or a screenshot or file for a pass.</div>}
    </div>
  );
}

interface Evidence { id: string; title: string; status: 'pass' | 'failed' | 'missing'; reference: string | null }

/** Support ticket: the engine's release package for production (the components to deploy from
 * sandbox, risks, recovery). Production needs evidence from the team's own pipeline for exactly this
 * revision; then the reviewer approves exactly this package, or sends the fix back. */
function ReleaseCard({ dive, me, busy, pkg, onEvidence, onDecide }: {
  dive: Dive; me: string; busy: boolean; pkg?: DiveEvent;
  onEvidence: (items: { requirement: string; result: 'pass' | 'fail'; reference: string; detail: string }[]) => Promise<boolean>;
  onDecide: (approve: boolean, note: string | null) => Promise<boolean>;
}) {
  const mine = !!dive.architect_email && dive.architect_email.toLowerCase() === me;
  const evidence = ((pkg?.data as { evidence?: Evidence[] } | undefined)?.evidence) ?? [];
  const open = evidence.filter((e) => e.status !== 'pass');
  const [rows, setRows] = useState<Record<string, { result: 'pass' | 'fail' | ''; reference: string; detail: string }>>({});
  const [note, setNote] = useState('');
  const set = (id: string, patch: Partial<{ result: 'pass' | 'fail' | ''; reference: string; detail: string }>) =>
    setRows((r) => ({ ...r, [id]: { result: r[id]?.result ?? '', reference: r[id]?.reference ?? '', detail: r[id]?.detail ?? '', ...patch } }));
  const filled = open.filter((e) => rows[e.id]?.result && rows[e.id]?.reference.trim());
  return (
    <div className="rounded border border-violet-300 bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-ink">Release to production</span>
        <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${dive.release_blocked ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-900'}`}>
          {dive.release_blocked ? 'Waiting for evidence' : 'Ready for approval'}
        </span>
        <span className="ml-auto text-xs text-muted">{mine ? 'Your approval' : `Approval: ${dive.architect_email ?? '—'} (reviewer)`}</span>
      </div>
      <p className="mt-1 text-[11px] text-muted">
        The package lists the components to deploy from sandbox to production, in order, with the risks and how to recover.
        Nothing is deployed by the AI: after approval the developer deploys exactly these components.
      </p>
      <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px] text-ink">{pkg?.body_md ?? ''}</pre>
      {open.length > 0 && (
        <div className="mt-3 space-y-2">
          <div className="text-xs font-medium text-ink">Evidence from your pipeline, for exactly this revision</div>
          {open.map((e) => (
            <div key={e.id} className="grid grid-cols-[minmax(0,1fr)_100px] gap-2 rounded border border-line p-2">
              <div className="text-sm text-ink">{e.title} <span className="text-[11px] text-muted">({e.status})</span></div>
              <Select value={rows[e.id]?.result ?? ''} onChange={(ev) => set(e.id, { result: ev.target.value as 'pass' | 'fail' | '' })}
                options={[{ value: '', label: '—' }, { value: 'pass', label: 'Pass' }, { value: 'fail', label: 'Fail' }]} />
              <Input value={rows[e.id]?.reference ?? ''} onChange={(ev) => set(e.id, { reference: ev.target.value })} placeholder="Deployment id or link to the result" />
              <Input value={rows[e.id]?.detail ?? ''} onChange={(ev) => set(e.id, { detail: ev.target.value })} placeholder="Detail (e.g. 82%)" />
            </div>
          ))}
          <Button size="sm" variant="secondary" disabled={busy || !filled.length}
            onClick={() => void onEvidence(filled.map((e) => ({ requirement: e.id, result: rows[e.id].result as 'pass' | 'fail', reference: rows[e.id].reference, detail: rows[e.id].detail })))}>
            <Check size={12} /> Record evidence
          </Button>
        </div>
      )}
      {mine && (
        <div className="mt-3 space-y-2">
          <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional when approving. To send the fix back, say what must change." />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || !!dive.release_blocked} onClick={() => void onDecide(true, note.trim() || null)}><ShieldCheck size={12} /> Approve this release</Button>
            <Button size="sm" variant="secondary" disabled={busy || !note.trim()} onClick={() => void onDecide(false, note)}><RotateCcw size={12} /> Send back and rebuild</Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Support ticket: sandbox has drifted from production (or there is no sandbox repo), so the fix
 * waits. Once people have realigned sandbox, the reviewer says how, and the fix is built. */
function RealignCard({ owner, me, busy, why, onBuild }: {
  owner: string | null; me: string; busy: boolean; why: string; onBuild: (note: string) => Promise<boolean>;
}) {
  const mine = !!owner && owner.toLowerCase() === me;
  const [note, setNote] = useState('');
  return (
    <div className="rounded border border-amber-300 bg-amber-50/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-ink">Realign sandbox before the fix</span>
        <span className="ml-auto text-xs text-muted">{mine ? 'Your step' : `Waiting for ${owner ?? '—'} (reviewer)`}</span>
      </div>
      <p className="mt-1 text-sm text-ink">{why}</p>
      {mine && (
        <div className="mt-2 space-y-2">
          <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)}
            placeholder="How sandbox was realigned: the commit on the sandbox repo, and the sandbox deployment" />
          <Button size="sm" disabled={busy || !note.trim()} onClick={() => void onBuild(note)}><Check size={12} /> Sandbox is realigned: build the fix</Button>
        </div>
      )}
    </div>
  );
}

/** Support ticket: the fix is on a sandbox branch with a pull request, and the engine's independent
 * review has read it. The reviewer approves (with a reason when the review blocked it) or sends it
 * back with a note, and the fix is built again on the same branch. */
function FixReviewCard({ dive, me, busy, review, onDecide }: {
  dive: Dive; me: string; busy: boolean; review: string;
  onDecide: (approve: boolean, note: string | null) => Promise<boolean>;
}) {
  const mine = !!dive.architect_email && dive.architect_email.toLowerCase() === me;
  const blocked = dive.review_verdict !== 'passed';
  const [note, setNote] = useState('');
  return (
    <div className="rounded border border-violet-300 bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-ink">Fix review</span>
        <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${blocked ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-900'}`}>
          Independent review: {dive.review_verdict ?? 'not read'}
        </span>
        <span className="ml-auto text-xs text-muted">{mine ? 'Your decision' : `Waiting for ${dive.architect_email ?? '—'} (reviewer)`}</span>
      </div>
      {dive.fix_pr_url && (
        <a href={dive.fix_pr_url} target="_blank" rel="noreferrer" className="mt-1.5 inline-block text-xs font-medium text-violet-900 underline">
          {dive.fix_branch} at {(dive.fix_commit ?? '').slice(0, 10)} · pull request on the sandbox repo
        </a>
      )}
      <ReviewSummary review={review} />
      {mine && (
        <div className="mt-3 space-y-2">
          {parseReview(review).must.length > 0 && !note.trim() && (
            <button type="button" className="text-xs font-medium text-violet-900 underline"
              onClick={() => setNote(sendBackText(parseReview(review)))}>Fill in the must-fix items to send back</button>
          )}
          <Textarea rows={note.length > 200 ? 6 : 3} value={note} onChange={(e) => setNote(e.target.value)}
            placeholder={blocked ? 'To approve anyway, say why the blocking findings are acceptable. To send it back, say what must change.'
              : 'Optional when approving. To send it back, say what must change.'} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || (blocked && !note.trim())} onClick={() => void onDecide(true, note.trim() || null)}>
              <Check size={12} /> {blocked ? 'Approve anyway (override)' : 'Approve the fix'}
            </Button>
            <Button size="sm" variant="secondary" disabled={busy || !note.trim()} onClick={() => void onDecide(false, note)}>
              <RotateCcw size={12} /> Send back and rebuild
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

interface ReviewFinding { severity: string; title: string; why: string; fix: string; where: string }
interface ParsedReview { verdict: string; summary: string; must: ReviewFinding[]; other: ReviewFinding[]; notChecked: string[] }

/** The engine's review text, read into what a reviewer needs: the verdict, a short summary, what must be
 * fixed, what is worth a decision, and what the review could not check. */
function parseReview(text: string): ParsedReview {
  const verdict = (text.match(/^Review \d+ of implementation attempt \d+: (\w+)/m) ?? [])[1] ?? '';
  const summary = ((text.split(/^Summary: /m)[1] ?? '').split(/\n\s*\n/)[0]).replace(/\s+/g, ' ').trim();
  const findings: ReviewFinding[] = [];
  const block = (text.split(/^Findings:\s*$/m)[1] ?? '').split(/^Not checked:/m)[0];
  let cur: (ReviewFinding & { lines: string[] }) | null = null;
  for (const line of block.split('\n')) {
    const head = line.match(/^ {2}(BLOCKING|note|warning|major|minor|info)\s+(\S+)\s+(.*?)\s*(?:\[\w+\])?\s*$/i);
    if (head) {
      if (cur) findings.push(cur);
      cur = { severity: head[1].toLowerCase(), where: head[3].replace(/^\(|\)$/g, ''), title: '', why: '', fix: '', lines: [] };
    } else if (cur && line.trim()) cur.lines.push(line.trim());
  }
  if (cur) findings.push(cur);
  for (const f of findings as (ReviewFinding & { lines: string[] })[]) {
    f.title = f.lines[0] ?? '';
    const fix = f.lines.findIndex((l) => l.startsWith('Fix:'));
    f.why = f.lines.slice(1, fix < 0 ? undefined : fix).join(' ');
    f.fix = fix < 0 ? '' : f.lines.slice(fix).join(' ').replace(/^Fix:\s*/, '');
  }
  const nc = ((text.split(/^Not checked:/m)[1] ?? '').trim()).split(/;\s+/).map((x) => x.replace(/\.$/, '').trim()).filter(Boolean);
  // The ticket-level "acceptance criterion not met" repeats a concrete finding; show it only when it is alone.
  const blocking = findings.filter((f) => f.severity === 'blocking');
  const concrete = blocking.filter((f) => !/^Acceptance criterion not met/i.test(f.title));
  return {
    verdict, summary,
    must: concrete.length ? concrete : blocking,
    other: findings.filter((f) => f.severity !== 'blocking'),
    notChecked: nc,
  };
}

function sendBackText(r: ParsedReview): string {
  return 'Fix these review findings and keep everything else:\n' + r.must.map((f, i) => `${i + 1}. ${f.title}${f.fix ? `: ${f.fix}` : ''}`).join('\n');
}

function ReviewSummary({ review }: { review: string }) {
  const r = parseReview(review);
  if (!r.verdict) return <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px] text-ink">{review}</pre>;
  const item = (f: ReviewFinding, i: number) => (
    <li key={i} className="text-xs">
      <span className="font-medium text-ink">{f.title}</span>
      {f.fix && <div className="text-muted">Fix: {f.fix}</div>}
    </li>
  );
  return (
    <div className="mt-2 space-y-2 text-sm">
      {r.summary && <p className="text-xs text-ink">{r.summary}</p>}
      {r.must.length > 0 && (
        <div className="rounded border border-red-200 bg-red-50 p-2">
          <div className="text-xs font-semibold text-red-900">Must fix ({r.must.length})</div>
          <ol className="mt-1 list-decimal space-y-1 pl-4 text-red-900">{r.must.map(item)}</ol>
        </div>
      )}
      {r.other.length > 0 && (
        <div className="rounded border border-amber-200 bg-amber-50 p-2">
          <div className="text-xs font-semibold text-amber-900">Worth a decision ({r.other.length})</div>
          <ol className="mt-1 list-decimal space-y-1 pl-4 text-amber-900">{r.other.map(item)}</ol>
        </div>
      )}
      {r.notChecked.length > 0 && (
        <details className="text-xs text-muted"><summary className="cursor-pointer">The review could not check ({r.notChecked.length})</summary>
          <ul className="mt-1 list-disc pl-4">{r.notChecked.map((x) => <li key={x}>{x}</li>)}</ul></details>
      )}
      <details className="text-xs text-muted"><summary className="cursor-pointer">Full review</summary>
        <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px] text-ink">{review}</pre></details>
    </div>
  );
}

function GateCard({ title, role, owner, me, busy, summary, needScope, rerunNote, onDecide, onContext }: {
  title: string; role: 'ba' | 'architect'; owner: string | null; me: string; busy: boolean;
  summary: React.ReactNode;
  /** An imported analysis with no scope: the rerun is the engine's first analysis and needs one. */
  needScope?: boolean;
  rerunNote?: string;
  onDecide: (approve: boolean, note: string | null) => Promise<boolean>;
  onContext: (text: string, replace: boolean, objects?: string[], components?: string[]) => Promise<boolean>;
}) {
  const mine = !!owner && owner.toLowerCase() === me;
  const [text, setText] = useState('');
  const [objects, setObjects] = useState('');
  const [components, setComponents] = useState('');
  const [mode, setMode] = useState<'add' | 'change' | 'reject' | null>(null);
  const askScope = !!needScope && (mode === 'add' || mode === 'change');
  const scopeGiven = !!(objects.trim() || components.trim());
  const submit = async () => {
    const ok = mode === 'reject' ? await onDecide(false, text)
      : await onContext(text, mode === 'change', splitList(objects), splitList(components));
    if (ok) { setText(''); setObjects(''); setComponents(''); setMode(null); }
  };
  return (
    <div className="rounded border border-violet-300 bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-ink">{title}</span>
        <span className="ml-auto text-xs text-muted">
          {mine ? 'Your decision' : `Waiting for ${owner ?? '—'} (${ROLE[role]})`}
        </span>
      </div>
      <div className="mt-2">{summary}</div>
      {mine && (
        <div className="mt-3 space-y-2">
          {rerunNote && <p className="text-[11px] text-muted">{rerunNote}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => void onDecide(true, null)}><Check size={12} /> Approve</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setMode('add')}><MessageSquarePlus size={12} /> Add context and rerun</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setMode('change')}><PencilLine size={12} /> Change context</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setMode('reject')}><X size={12} /> Reject</Button>
          </div>
          {mode && (
            <div>
              <Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)}
                placeholder={mode === 'reject' ? 'Why it is rejected'
                  : mode === 'change' ? `Your context replaces the ${ROLE[role]}'s earlier context`
                    : role === 'ba' ? 'Answers to the questions, scope, rules, acceptance criteria' : 'Constraints or decisions for the design'} />
              {askScope && (
                <div className="mt-2 space-y-2 rounded border border-violet-200 bg-violet-50/40 p-2">
                  <p className="text-[11px] text-muted">The engine has not analysed this ticket yet. Name what the incident touches for its analysis.</p>
                  <Input label="Objects" value={objects} onChange={(e) => setObjects(e.target.value)} placeholder="Crew_Resource_Time_Log__c" />
                  <Textarea label="Fields, classes, flows or screens (one per line)" rows={2} value={components} onChange={(e) => setComponents(e.target.value)} />
                </div>
              )}
              <div className="mt-1 flex gap-2">
                <Button size="sm" disabled={busy || !text.trim() || (askScope && !scopeGiven)} onClick={() => void submit()}>
                  {mode === 'reject' ? 'Reject' : mode === 'change' ? 'Replace context and rerun' : 'Add and rerun'}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => { setMode(null); setText(''); }}>Cancel</Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ScopeCard({ dive, me, busy, saved, onSubmit, onUseExisting }: {
  dive: Dive; me: string; busy: boolean; saved: SavedAnalysis[];
  onSubmit: (objects: string[], components: string[]) => Promise<boolean>;
  onUseExisting: (analysisId: string, objects: string[], components: string[]) => Promise<boolean>;
}) {
  const mine = (dive.architect_email ?? '').toLowerCase() === me;
  const [objects, setObjects] = useState('');
  const [components, setComponents] = useState('');
  const [picking, setPicking] = useState(false);
  const [pick, setPick] = useState<string>(saved[0]?.id ?? '');
  const chosen = saved.find((a) => a.id === pick) ?? saved[0];
  return (
    <div className="rounded border border-violet-300 bg-surface p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-ink">Scope for the impact analysis</span>
        <span className="ml-auto text-xs text-muted">{mine ? 'Your step' : `Waiting for ${dive.architect_email ?? '—'} (Architect / tech lead)`}</span>
      </div>
      <p className="mt-1 text-xs text-muted">
        {dive.source === 'org'
          ? 'Take the org analysis the BA approved as the design, or name what the incident touches and run the org analysis again with that scope.'
          : 'Name what the incident touches. The engine matches names exactly; it does not guess from the ticket\'s words.'}
      </p>
      {mine && (
        <div className="mt-2 space-y-2">
          <Input label="Objects" value={objects} onChange={(e) => setObjects(e.target.value)} placeholder="Crew_Resource_Time_Log__c" />
          <Textarea label="Fields, classes, flows or screens (one per line)" rows={3} value={components} onChange={(e) => setComponents(e.target.value)}
            placeholder={'Crew_Resource_Time_Log__c.LabourHours__c\nApex: WorkAreaAllocationController'} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || !(objects.trim() || components.trim())}
              onClick={() => void onSubmit(splitList(objects), splitList(components))}>
              {dive.source === 'org' ? 'Run the org analysis again with this scope' : 'Run the analysis'}
            </Button>
            {saved.length > 0 && !picking && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => { setPick(saved[0].id); setPicking(true); }}>
                <FileInput size={12} /> {dive.source === 'org' ? 'Use the org analysis' : 'Use existing analysis'}
              </Button>
            )}
          </div>
          {picking && chosen && (
            <div className="space-y-2 rounded border border-amber-200 bg-amber-50/40 p-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-ink">Use an analysis already saved on this ticket</span>
                <button type="button" onClick={() => setPicking(false)} aria-label="Close" className="text-muted hover:text-ink"><X size={14} /></button>
              </div>
              <Select label="Saved analysis" value={chosen.id} onChange={(e) => setPick(e.target.value)}
                options={saved.map((a, i) => ({
                  value: a.id,
                  label: `${runOf(a)} · saved ${fmtDay(a.created_at)}${a.org_name ? ` · ${a.org_name}` : ''}${i === 0 ? ' (latest)' : ''}`,
                }))} />
              {chosen.extra_context && <p className="text-[11px] text-muted">Context of that run: {chosen.extra_context}</p>}
              <div className="rounded border border-line bg-surface p-2"><Markdown md={chosen.analysis_md ?? ''} /></div>
              <p className="text-[11px] text-muted">
                {dive.source === 'org'
                  ? 'No new run. The deep dive goes to your architect / tech lead gate with this analysis as the design; your decision there is recorded in the cockpit only. Any scope typed above is kept for a later rerun.'
                  : 'No engine run and no model cost. The dive goes to your architect / tech lead gate with this analysis as the design. Your decision there is recorded in the cockpit only (the ADLC engine never ran this design) and is labelled as approved on an imported analysis. Any scope typed above is kept for a later rerun.'}
              </p>
              <div className="flex gap-2">
                <Button size="sm" disabled={busy}
                  onClick={async () => { if (await onUseExisting(chosen.id, splitList(objects), splitList(components))) setPicking(false); }}>
                  {busy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} Use this analysis
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setPicking(false)}>Cancel</Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Owners({ dive, disabled, onSave }: {
  dive: Dive; disabled: boolean; onSave: (ba: string, arch: string, dev: string) => Promise<boolean>;
}) {
  const [edit, setEdit] = useState(false);
  const [ba, setBa] = useState(dive.ba_email ?? '');
  const [arch, setArch] = useState(dive.architect_email ?? '');
  const [dev, setDev] = useState(dive.developer_email ?? '');
  if (!edit) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        <span>BA: <span className="text-ink">{dive.ba_email ?? '—'}</span></span>
        <span>Architect / tech lead: <span className="text-ink">{dive.architect_email ?? '—'}</span></span>
        <span>Developer: <span className="text-ink">{dive.developer_email ?? '—'}</span></span>
        {!disabled && <button type="button" className="text-violet-900 underline" onClick={() => setEdit(true)}>Change</button>}
      </div>
    );
  }
  return (
    <div className="grid grid-cols-[1fr_1fr_1fr_auto] items-end gap-2">
      <Input label="BA" value={ba} onChange={(e) => setBa(e.target.value)} />
      <Input label="Architect / tech lead" value={arch} onChange={(e) => setArch(e.target.value)} />
      <Input label="Developer" value={dev} onChange={(e) => setDev(e.target.value)} />
      <Button size="sm" onClick={async () => { if (await onSave(ba, arch, dev)) setEdit(false); }}>Save</Button>
    </div>
  );
}

function History({ events }: { events: DiveEvent[] }) {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <ul className="mt-2 space-y-1">
      {events.map((e) => {
        const Icon = e.actor_type === 'ai' ? Bot : e.actor_type === 'human' ? User : Cog;
        const who = e.actor_type === 'ai' ? `AI (${e.actor ?? 'model'})` : e.actor_type === 'human'
          ? `${e.actor ?? '—'}${e.role ? ` · ${ROLE[e.role] ?? e.role}` : ''}` : 'System';
        const long = (e.body_md ?? '').length > 160;
        return (
          <li key={e.id} className="rounded border border-line bg-surface px-2 py-1.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Icon size={12} className={e.actor_type === 'ai' ? 'text-violet-700' : e.actor_type === 'human' ? 'text-emerald-700' : 'text-muted'} />
              <span className="font-medium text-ink">{e.data?.source === 'org' ? (ORG_KIND[e.kind] ?? KIND[e.kind] ?? e.kind) : (KIND[e.kind] ?? e.kind)}</span>
              {(e.kind === 'imported_analysis' || (e.kind === 'gate' && e.data?.imported === true)) && (
                <span className="rounded bg-amber-100 px-1 text-[10px] font-medium text-amber-900">
                  {e.kind === 'gate' ? `${e.data?.approve ? 'approved' : 'rejected'} on an imported analysis · cockpit only` : 'imported analysis · not rerun'}
                </span>
              )}
              <span className="text-muted">{who}</span>
              <span className="text-muted">v{e.version}</span>
              <span className="ml-auto text-muted">{fmt(e.created_at)}</span>
            </div>
            <div className="mt-1 whitespace-pre-wrap text-ink">
              {long && openId !== e.id ? `${(e.body_md ?? '').slice(0, 160)}…` : e.body_md}
            </div>
            {long && (
              <button type="button" className="mt-0.5 text-violet-900 underline" onClick={() => setOpenId(openId === e.id ? null : e.id)}>
                {openId === e.id ? 'Less' : 'More'}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function ImportedBanner({ dive }: { dive: Dive }) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5 rounded bg-amber-100 px-2 py-1 text-[11px] text-amber-900">
      <FileInput size={11} />
      <span className="font-medium">Existing analysis, not rerun</span>
      <span>· {importedLabel(dive)}{dive.imported_by ? ` · used by ${dive.imported_by}` : ''} · decisions here are recorded in the cockpit only</span>
    </div>
  );
}

function Markdown({ md }: { md: string }) {
  if (!md.trim()) return null;
  return <div className={`${proseClass} max-h-[28rem] overflow-auto`} dangerouslySetInnerHTML={{ __html: markdownToHtml(md) }} />;
}

function OrgBanner({ dive, orgName }: { dive: Dive; orgName: string | null }) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5 rounded bg-sky-100 px-2 py-1 text-[11px] text-sky-900">
      <Cloud size={11} />
      <span className="font-medium">Deep Dive Analysis of the client's org{orgName ? ` (${orgName})` : ''}</span>
      <span>· analysis {(dive.imported_analysis_id ?? dive.org_analysis_id ?? '').slice(0, 8)} · decisions here are recorded in the cockpit only</span>
    </div>
  );
}

/** The context for a new org analysis: every BA and architect / tech lead context so far (a
 * "Change context" replaces that role's earlier ones), the one being added, and the scope. */
function orgContext(events: DiveEvent[], add: { role: 'ba' | 'architect'; text: string; replace: boolean; actor: string } | null,
  scope: string[]): string {
  const all = events.filter((e) => e.kind === 'context' && (e.role === 'ba' || e.role === 'architect') && e.body_md)
    .map((e) => ({ role: e.role as 'ba' | 'architect', text: e.body_md as string, replace: e.data?.replace === true, actor: e.actor ?? '' }));
  if (add) all.push(add);
  let kept: typeof all = [];
  for (const c of all) {
    if (c.replace) kept = kept.filter((k) => k.role !== c.role);
    kept.push(c);
  }
  const parts = kept.map((k) => `${k.role === 'ba' ? 'BA' : 'Architect / tech lead'}${k.actor ? ` (${k.actor})` : ''}: ${k.text}`);
  if (scope.length) parts.push(`Scope named by the architect / tech lead (focus the analysis on these): ${scope.join(', ')}`);
  return parts.join('\n\n');
}
