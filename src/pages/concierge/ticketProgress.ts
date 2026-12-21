/**
 * Where a Concierge ticket stands, read once from the tables its panels write to, and the one
 * thing to do next. Shared by the ticket guide (the step bar) and the "At a glance" summary, so
 * both always agree.
 *
 *   1 Diagnose       an ADLC Incident analysis, an org or code deep dive, or a Review fix exists
 *   2 Design the fix Review fix stages 1–4 (problem, scope, changes, tests) are submitted
 *   3 Build & deploy the build is deployed to production (or the review is closed)
 *   4 Close          the ticket is Resolved / Closed
 *
 * The Independent code review is an optional check. It never holds a ticket back, but a
 * blocking finding is shown as a warning.
 */
import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { isTicketClosed } from '../../lib/ticketStatus';
import { useIncidentProgressChanged } from './incidentProgressBus';
import { readAnalysis } from './analysisText';

export type StageKey = 'diagnose' | 'design' | 'deploy' | 'close';
export type StageState = 'done' | 'current' | 'todo';

export interface ReviewItem { kind: 'analysis' | 'scope' | 'change' | 'test'; code: string; title: string; area: string | null; decision: string | null }

export interface TicketProgress {
  loaded: boolean;
  incident: { summary: string | null; rootCause: string | null; accepted: boolean } | null;
  orgDone: boolean;
  orgRunning: boolean;
  codeDive: { stage: string; pendingAction: string | null; source: string | null } | null;
  session: {
    stage: number; status: string; symptom: string | null; impact: string | null;
    deployStatus: string; deployKind: string | null; deployTarget: string | null;
    prodStatus: string; prodDeployStatus: string; approver: string | null; generating: string | null;
  } | null;
  items: ReviewItem[];
  build: { version: number; status: string } | null;
  review: { blocking: boolean | null } | null;
}

const EMPTY: TicketProgress = {
  loaded: false, incident: null, orgDone: false, orgRunning: false, codeDive: null,
  session: null, items: [], build: null, review: null,
};

async function load(ticketId: string): Promise<TicketProgress> {
  const [inc, org, code, sess, rev] = await Promise.all([
    supabase.from('ticket_incident_analyses').select('analysis_md, accepted_at')
      .eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(5),
    supabase.from('ticket_org_analyses').select('status').eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(5),
    supabase.from('ticket_code_dives').select('stage, pending_action, source').eq('ticket_id', ticketId)
      .order('created_at', { ascending: false }).limit(1),
    supabase.from('ticket_review_sessions').select('*')
      .eq('ticket_id', ticketId).neq('status', 'archived').order('created_at', { ascending: false }).limit(1),
    supabase.from('ticket_fix_reviews').select('blocking').eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(1),
  ]);

  // The accepted analysis is the one to work from; otherwise the latest.
  const incRows = (inc.data ?? []) as { analysis_md: string; accepted_at: string | null }[];
  const incRow = incRows.find((r) => r.accepted_at) ?? incRows[0];
  const orgRows = (org.data ?? []) as { status: string }[];
  const dive = (code.data ?? [])[0] as { stage: string; pending_action: string | null; source: string | null } | undefined;
  // select('*') so the bar keeps working on a database without the production columns yet.
  const s = (sess.data ?? [])[0] as Record<string, unknown> | undefined;

  let items: ReviewItem[] = [];
  let build: TicketProgress['build'] = null;
  if (s) {
    const [it, bl] = await Promise.all([
      supabase.from('ticket_review_items').select('kind, code, title, area, decision')
        .eq('session_id', s.id as string).eq('superseded', false).order('sort'),
      supabase.from('ticket_review_builds').select('version, status')
        .eq('session_id', s.id as string).eq('superseded', false).order('version', { ascending: false }).limit(1),
    ]);
    items = (it.data ?? []) as ReviewItem[];
    build = ((bl.data ?? [])[0] as TicketProgress['build']) ?? null;
  }

  return {
    loaded: true,
    incident: incRow ? { ...readAnalysis(incRow.analysis_md), accepted: !!incRow.accepted_at } : null,
    orgDone: orgRows.some((r) => r.status === 'done'),
    orgRunning: orgRows.some((r) => r.status === 'running'),
    codeDive: dive ? { stage: dive.stage, pendingAction: dive.pending_action, source: dive.source } : null,
    session: s ? {
      stage: Number(s.stage ?? 1),
      status: String(s.status ?? 'open'),
      symptom: (s.symptom_md as string | null) ?? null,
      impact: (s.impact_md as string | null) ?? null,
      deployStatus: String(s.deploy_status ?? 'not_deployed'),
      deployKind: (s.deploy_kind as string | null) ?? null,
      deployTarget: (s.deploy_target as string | null) ?? null,
      prodStatus: String(s.prod_status ?? 'locked'),
      prodDeployStatus: String(s.prod_deploy_status ?? 'not_deployed'),
      approver: (s.approver_email as string | null) ?? null,
      generating: (s.generating as string | null) ?? null,
    } : null,
    items,
    build,
    review: ((rev.data ?? [])[0] as TicketProgress['review']) ?? null,
  };
}

/** Live progress for an open ticket: reloads when a panel announces a change, and every 15 s. */
export function useTicketProgress(ticketId: string): TicketProgress {
  const [p, setP] = useState<TicketProgress>(EMPTY);
  const refresh = useCallback(() => {
    void load(ticketId).then(setP).catch(() => setP((x) => ({ ...x, loaded: true })));
  }, [ticketId]);
  useEffect(() => {
    const first = window.setTimeout(refresh, 0);
    const t = window.setInterval(refresh, 15_000);
    return () => { window.clearTimeout(first); window.clearInterval(t); };
  }, [refresh]);
  useIncidentProgressChanged(ticketId, refresh);
  return p;
}

export function stageStates(p: TicketProgress, ticketStatus: string): Record<StageKey, StageState> {
  const s = p.session;
  const done: Record<StageKey, boolean> = {
    diagnose: !!p.incident || p.orgDone || !!p.codeDive || !!s,
    design: !!s && (s.stage >= 5 || s.status === 'done'),
    deploy: !!s && (s.prodDeployStatus === 'succeeded' || s.status === 'done'),
    close: isTicketClosed(ticketStatus),
  };
  // A resolved ticket is finished whatever was skipped on the way (not every ticket needs a code change).
  if (done.close) return { diagnose: 'done', design: done.design ? 'done' : 'todo', deploy: done.deploy ? 'done' : 'todo', close: 'done' };
  const out = {} as Record<StageKey, StageState>;
  let current = false;
  for (const k of ['diagnose', 'design', 'deploy', 'close'] as StageKey[]) {
    if (done[k]) out[k] = 'done';
    else if (!current) { out[k] = 'current'; current = true; }
    else out[k] = 'todo';
  }
  return out;
}

export interface NextStep {
  stage: StageKey;
  /** One line: what to do now. */
  title: string;
  /** Why, and what happens when you press the button. */
  detail: string;
  /** The button on the panel to press. */
  button: string;
  /** Panel to open. 'resolve' opens the Resolve box. */
  section: string;
}

const DESIGN_STEPS = ['', 'Step 1 · Problem & cause', 'Step 2 · Scope & impact', 'Step 3 · Proposed changes', 'Step 4 · Testing'];
const DESIGN_BUTTONS = ['', 'Confirm and go to scope', 'Submit impact assessment', 'Go to testing', 'Go to deployment'];

/** The one thing to do next on this ticket. */
export function nextStep(p: TicketProgress, ticketStatus: string): NextStep | null {
  const st = stageStates(p, ticketStatus);
  const s = p.session;
  if (st.close === 'done') return null;

  if (st.diagnose === 'current') {
    if (p.orgRunning) return { stage: 'diagnose', title: 'The org analysis is running', detail: 'Reading the client\'s org against the ticket. It takes a few minutes; this page updates by itself.', button: 'Wait — nothing to press', section: 'org-deep-dive' };
    return { stage: 'diagnose', title: 'Diagnose the issue', detail: 'The AI reads the client\'s emails and attachments and says what is wrong, why, and what to ask the client. Takes 1–2 minutes. Read it, then press "Accept diagnosis".', button: 'Analyze incident', section: 'incident-analysis' };
  }
  if (st.design === 'current') {
    if (!s) return { stage: 'design', title: 'Design the fix', detail: 'Start the Review fix. The AI drafts the problem, what it touches, the changes and the tests; you decide each item. Name an approver if a client must sign off production.', button: 'Start review', section: 'review-checklist' };
    if (s.generating) return { stage: 'design', title: `${DESIGN_STEPS[s.stage] ?? 'Review fix'} — AI drafting`, detail: 'The AI is drafting this step. It updates by itself when ready.', button: 'Wait — nothing to press', section: 'review-checklist' };
    return { stage: 'design', title: DESIGN_STEPS[s.stage] ?? 'Design the fix', detail: 'Decide every item in this step (Applicable / Not applicable, Impacted, Approve / Reject, or tick the test). The button at the bottom unlocks when all are decided.', button: DESIGN_BUTTONS[s.stage] ?? 'Next step', section: 'review-checklist' };
  }
  if (st.deploy === 'current' && s) {
    if (s.generating) return { stage: 'deploy', title: 'AI is writing the build', detail: 'The change is being written from the org or the attached files. It updates by itself.', button: 'Wait — nothing to press', section: 'review-checklist' };
    if (s.stage >= 6 && s.deployStatus === 'succeeded' && s.prodDeployStatus !== 'succeeded') {
      if (s.prodStatus !== 'approved') return { stage: 'deploy', title: 'Get production sign-off', detail: `The build passed ${s.deployKind === 'production_validation' ? 'production validation' : 'the sandbox'}. ${s.approver ? `${s.approver} records` : 'The named approver records'} the change approval (CAB / client sign-off). On internal tickets with no approver, the reviewer can approve.`, button: 'Approve for production', section: 'review-checklist' };
      return { stage: 'deploy', title: 'Promote to production', detail: 'Sign-off is recorded. Promote the approved build to the production org.', button: 'Promote to production', section: 'review-checklist' };
    }
    if (!p.build || p.build.status === 'rejected') return { stage: 'deploy', title: 'Generate the build', detail: 'The AI writes the change (code or configuration) from the approved changes, reading the client\'s org or the files on the ticket.', button: 'Generate build (AI)', section: 'review-checklist' };
    if (p.build.status === 'ready') return { stage: 'deploy', title: `Review the code (build v${p.build.version})`, detail: 'Read the line diff. Approve it, or reject it with a reason so the AI builds again. Deploy stays locked until a person approves.', button: 'Approve code', section: 'review-checklist' };
    if (s.deployStatus !== 'succeeded') return { stage: 'deploy', title: 'Deploy to a sandbox, or validate against production', detail: 'Deploy puts the approved build in a sandbox and runs the tests. "Validate only" checks it against production without changing anything.', button: `Deploy build v${p.build.version}`, section: 'review-checklist' };
    return { stage: 'deploy', title: 'Write the design document', detail: 'Built from your decisions. It is filed in the knowledge base and unlocks production sign-off.', button: 'Generate design document', section: 'review-checklist' };
  }
  return { stage: 'close', title: 'Resolve the ticket', detail: s?.prodDeployStatus === 'succeeded' ? 'The fix is live in production. Write a short resolution for the client and resolve the ticket.' : 'Write a short resolution and resolve the ticket.', button: 'Resolve ticket', section: 'resolve' };
}
