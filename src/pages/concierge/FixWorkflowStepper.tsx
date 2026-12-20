/**
 * One guided path through a Concierge ticket: Diagnose → Fix → Review → Deploy.
 *
 * The ticket carries five analysis panels (ADLC Incident analysis, Deep Dive from the org,
 * Deep Dive from code, Review fix checklist, Independent code review). Each is right on its
 * own, but together nobody can tell which to press next. This bar reads how far the ticket
 * has got from the same tables the panels write to, marks each stage done / current / to do,
 * and gives the current stage one main button that opens its panel and folds the others away.
 * Nothing is hidden for good: every panel stays on the ticket and "Show all" brings them back.
 *
 *   Diagnose  done when an ADLC Incident analysis, an org deep dive or a code deep dive exists
 *   Fix       Review fix checklist stages 1–4 (symptom, scope, changes, tests); done at stage 5
 *   Review    done when an Independent code review exists and is not blocking
 *   Deploy    Review fix stage 5: done when the build is deployed to production
 *             (or the checklist is closed)
 */
import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Circle, Loader2, Stethoscope, Wrench, ShieldCheck, Rocket, ArrowRight, AlertTriangle } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { openSection, setAllSections } from './sectionControls';
import { useIncidentProgressChanged } from './incidentProgressBus';

const WORKFLOW_SECTIONS = ['incident-analysis', 'org-deep-dive', 'code-deep-dive', 'review-checklist', 'fix-review'];

type StageKey = 'diagnose' | 'fix' | 'review' | 'deploy';
type StageState = 'done' | 'current' | 'todo' | 'blocked';

interface Status {
  incident: boolean;
  orgDone: boolean;
  orgRunning: boolean;
  codeDive: boolean;
  session: { stage: number; status: string; deploy_status: string; prod_deploy_status: string; generating: string | null } | null;
  review: { blocking: boolean | null } | null;
}

const EMPTY: Status = { incident: false, orgDone: false, orgRunning: false, codeDive: false, session: null, review: null };

async function loadStatus(ticketId: string): Promise<Status> {
  const [inc, org, code, sess, rev] = await Promise.all([
    supabase.from('ticket_incident_analyses').select('id', { count: 'exact', head: true }).eq('ticket_id', ticketId),
    supabase.from('ticket_org_analyses').select('status').eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(5),
    supabase.from('ticket_code_dives').select('id', { count: 'exact', head: true }).eq('ticket_id', ticketId),
    supabase.from('ticket_review_sessions').select('stage, status, deploy_status, prod_deploy_status, generating')
      .eq('ticket_id', ticketId).neq('status', 'archived').order('created_at', { ascending: false }).limit(1),
    supabase.from('ticket_fix_reviews').select('blocking').eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(1),
  ]);
  const orgRows = (org.data ?? []) as { status: string }[];
  return {
    incident: (inc.count ?? 0) > 0,
    orgDone: orgRows.some((r) => r.status === 'done'),
    orgRunning: orgRows.some((r) => r.status === 'running'),
    codeDive: (code.count ?? 0) > 0,
    session: ((sess.data ?? [])[0] as Status['session']) ?? null,
    review: ((rev.data ?? [])[0] as Status['review']) ?? null,
  };
}

interface StageDef {
  key: StageKey; name: string; icon: typeof Stethoscope;
  sections: string[]; action: string; hint: string;
}

const STAGES: StageDef[] = [
  { key: 'diagnose', name: 'Diagnose', icon: Stethoscope, sections: ['incident-analysis', 'org-deep-dive', 'code-deep-dive'],
    action: 'Run ADLC analysis', hint: 'Diagnose from the thread and attachments. Go deeper against the org or the code if needed.' },
  { key: 'fix', name: 'Fix', icon: Wrench, sections: ['review-checklist'],
    action: 'Design the fix', hint: 'Symptom, scope, proposed changes and tests in the Review fix checklist.' },
  { key: 'review', name: 'Review', icon: ShieldCheck, sections: ['fix-review'],
    action: 'Run independent review', hint: 'Independent code review of the written fix against the accepted diagnosis.' },
  { key: 'deploy', name: 'Deploy', icon: Rocket, sections: ['review-checklist'],
    action: 'Build & deploy', hint: 'Build from the org, deploy to sandbox, then promote to production after sign-off.' },
];

function stageStates(s: Status): Record<StageKey, StageState> {
  const diagnosed = s.incident || s.orgDone || s.codeDive;
  const sess = s.session;
  const fixDone = !!sess && (sess.stage >= 5 || sess.status === 'done');
  const reviewDone = !!s.review && s.review.blocking === false;
  const reviewBlocked = !!s.review && s.review.blocking === true;
  const deployDone = !!sess && (sess.prod_deploy_status === 'succeeded' || sess.status === 'done');
  const done: Record<StageKey, boolean> = { diagnose: diagnosed, fix: fixDone, review: reviewDone, deploy: deployDone };
  const out = {} as Record<StageKey, StageState>;
  let currentSet = false;
  for (const st of STAGES) {
    if (done[st.key]) { out[st.key] = 'done'; continue; }
    if (!currentSet) {
      out[st.key] = st.key === 'review' && reviewBlocked ? 'blocked' : 'current';
      currentSet = true;
    } else out[st.key] = 'todo';
  }
  return out;
}

export function FixWorkflowStepper({ ticketId }: { ticketId: string }) {
  const [status, setStatus] = useState<Status>(EMPTY);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(() => {
    void loadStatus(ticketId).then((s) => { setStatus(s); setLoaded(true); }).catch(() => setLoaded(true));
  }, [ticketId]);

  useEffect(() => {
    refresh();
    // The panels write without telling us; a light poll keeps the bar honest while the ticket is open.
    const t = window.setInterval(refresh, 20_000);
    return () => window.clearInterval(t);
  }, [refresh]);
  useIncidentProgressChanged(ticketId, refresh);

  const states = stageStates(status);
  const current = STAGES.find((s) => states[s.key] === 'current' || states[s.key] === 'blocked');
  const allDone = !current;

  const focus = (st: StageDef) => {
    setAllSections(true, WORKFLOW_SECTIONS.filter((id) => !st.sections.includes(id)));
    // Diagnose opens the ADLC analysis first; the two deep dives stay one click away.
    const primary = st.key === 'diagnose' ? ['incident-analysis'] : st.sections;
    primary.forEach((id) => openSection(id));
  };

  const working = status.orgRunning || !!status.session?.generating;

  return (
    <section aria-label="Fix workflow" className="rounded-lg border border-line bg-surface p-3">
      <ol className="grid grid-cols-4 gap-1">
        {STAGES.map((st, i) => {
          const state = states[st.key];
          const Icon = st.icon;
          const tone = state === 'done' ? 'text-emerald-700 border-emerald-300 bg-emerald-50'
            : state === 'blocked' ? 'text-rose-700 border-rose-300 bg-rose-50'
            : state === 'current' ? 'text-primary border-primary bg-primary/5'
            : 'text-muted border-line bg-surface';
          return (
            <li key={st.key}>
              <button type="button" onClick={() => focus(st)}
                className={`w-full flex items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs font-semibold transition-colors hover:shadow-sm ${tone}`}
                title={`${st.name}: ${st.hint}`} aria-current={state === 'current' ? 'step' : undefined}>
                {state === 'done' ? <CheckCircle2 size={14} /> : state === 'blocked' ? <AlertTriangle size={14} /> : state === 'current' ? <Icon size={14} /> : <Circle size={14} />}
                <span className="truncate">{i + 1}. {st.name}</span>
              </button>
            </li>
          );
        })}
      </ol>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {!loaded ? (
          <span className="inline-flex items-center gap-1 text-xs text-muted"><Loader2 size={12} className="animate-spin" /> Reading progress…</span>
        ) : allDone ? (
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700"><CheckCircle2 size={14} /> Diagnosed, fixed, reviewed and deployed.</span>
        ) : current && (
          <>
            <span className="text-xs text-muted flex-1 min-w-[200px]">
              {states[current.key] === 'blocked'
                ? 'The independent review found a blocking issue. Rework the fix, then review again.'
                : current.hint}
              {working && <span className="ml-1 inline-flex items-center gap-1 text-primary"><Loader2 size={11} className="animate-spin" /> AI working</span>}
            </span>
            <button type="button" onClick={() => focus(current)}
              className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary-dark">
              {states[current.key] === 'blocked' ? 'Open the review' : current.action} <ArrowRight size={12} />
            </button>
            {current.key === 'diagnose' && (
              <>
                <button type="button" onClick={() => openSection('org-deep-dive')} className="text-xs font-semibold text-primary hover:underline">Deep dive: org</button>
                <button type="button" onClick={() => openSection('code-deep-dive')} className="text-xs font-semibold text-primary hover:underline">Deep dive: code</button>
              </>
            )}
          </>
        )}
        <button type="button" onClick={() => setAllSections(false, WORKFLOW_SECTIONS)}
          className="ml-auto text-xs text-muted hover:text-ink hover:underline">Show all panels</button>
      </div>
    </section>
  );
}
