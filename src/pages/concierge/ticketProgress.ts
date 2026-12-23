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
 *
 * Client tickets (any account but Simpliigence-Internal) follow the support flow on the ADLC
 * engine instead, read from the ticket's latest Deep Dive from code:
 *
 *   1 Analyze          code check, readiness, impact and investigation, information requests
 *   2 Design review    the reviewer approves the fix approach
 *   3 Fix on sandbox   the fix is built on a sandbox branch, independently reviewed, then approved
 *   4 Test & release   the test plan is run on sandbox and the release package approved
 *   5 Close            the components are deployed to production and the ticket resolved
 *
 * A client ticket that already has a Review fix keeps the internal guide, so work in flight is
 * not stranded.
 */
import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { isTicketClosed } from '../../lib/ticketStatus';
import { useIncidentProgressChanged } from './incidentProgressBus';
import { readAnalysis } from './analysisText';

export type StageKey = 'diagnose' | 'design' | 'deploy' | 'close' | 'analyze' | 'review' | 'fix' | 'release';
export type GuideKind = 'internal' | 'client';

export const STAGE_ORDER: Record<GuideKind, StageKey[]> = {
  internal: ['diagnose', 'design', 'deploy', 'close'],
  client: ['analyze', 'review', 'fix', 'release', 'close'],
};

/** Same test as migration 071: the account name, ignoring case, spaces, dashes and underscores. */
export function isInternalAccount(account: string | null | undefined): boolean {
  return (account ?? '').toLowerCase().replace(/[\s_-]+/g, '') === 'simpliigenceinternal';
}

/** Which guide a ticket follows. A client ticket with a Review fix already started stays on it. */
export function guideKind(account: string | null | undefined, p: TicketProgress): GuideKind {
  return isInternalAccount(account) || !!p.session ? 'internal' : 'client';
}
export type StageState = 'done' | 'current' | 'todo';

export interface ReviewItem { kind: 'analysis' | 'scope' | 'change' | 'test'; code: string; title: string; area: string | null; decision: string | null }

export interface TicketProgress {
  loaded: boolean;
  incident: { summary: string | null; rootCause: string | null; accepted: boolean } | null;
  orgDone: boolean;
  orgRunning: boolean;
  codeDive: {
    stage: string; pendingAction: string | null; source: string | null; flow: string | null; error: string | null;
    fixPrUrl: string | null; releaseDigest: string | null; releaseBlocked: boolean | null;
  } | null;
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
    supabase.from('ticket_code_dives').select('*').eq('ticket_id', ticketId)
      .order('created_at', { ascending: false }).limit(1),
    supabase.from('ticket_review_sessions').select('*')
      .eq('ticket_id', ticketId).neq('status', 'archived').order('created_at', { ascending: false }).limit(1),
    supabase.from('ticket_fix_reviews').select('blocking').eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(1),
  ]);

  // The accepted analysis is the one to work from; otherwise the latest.
  const incRows = (inc.data ?? []) as { analysis_md: string; accepted_at: string | null }[];
  const incRow = incRows.find((r) => r.accepted_at) ?? incRows[0];
  const orgRows = (org.data ?? []) as { status: string }[];
  // select('*') above so this works before the support-flow columns (migrations 074-076) exist.
  const dive = (code.data ?? [])[0] as Record<string, unknown> | undefined;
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
    codeDive: dive ? {
      stage: String(dive.stage ?? ''),
      pendingAction: (dive.pending_action as string | null) ?? null,
      source: (dive.source as string | null) ?? null,
      flow: (dive.flow as string | null) ?? null,
      error: (dive.error as string | null) ?? null,
      fixPrUrl: (dive.fix_pr_url as string | null) ?? null,
      releaseDigest: (dive.release_digest as string | null) ?? null,
      releaseBlocked: (dive.release_blocked as boolean | null) ?? null,
    } : null,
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

const AFTER_ANALYZE = ['architect_gate', 'drift_blocked', 'build', 'fix_review', 'sandbox_deploy', 'testing', 'release_review', 'prod_check', 'prod_approval', 'prod_deploy', 'developer'];
const AFTER_REVIEW = ['drift_blocked', 'build', 'fix_review', 'sandbox_deploy', 'testing', 'release_review', 'prod_check', 'prod_approval', 'prod_deploy', 'developer'];

function doneMap(p: TicketProgress, ticketStatus: string, kind: GuideKind): Partial<Record<StageKey, boolean>> {
  const close = isTicketClosed(ticketStatus);
  if (kind === 'client') {
    const d = p.codeDive;
    const st = d?.stage ?? '';
    const released = st === 'developer' && !!d?.releaseDigest && d?.releaseBlocked === false;
    return {
      analyze: AFTER_ANALYZE.includes(st),
      review: AFTER_REVIEW.includes(st),
      fix: st === 'testing' || st === 'release_review' || released,
      release: released,
      close,
    };
  }
  const s = p.session;
  return {
    diagnose: !!p.incident || p.orgDone || !!p.codeDive || !!s,
    design: !!s && (s.stage >= 5 || s.status === 'done'),
    deploy: !!s && (s.prodDeployStatus === 'succeeded' || s.status === 'done'),
    close,
  };
}

export function stageStates(p: TicketProgress, ticketStatus: string, kind: GuideKind = 'internal'): Partial<Record<StageKey, StageState>> {
  const order = STAGE_ORDER[kind];
  const done = doneMap(p, ticketStatus, kind);
  const out: Partial<Record<StageKey, StageState>> = {};
  // A resolved ticket is finished whatever was skipped on the way (not every ticket needs a code change).
  if (done.close) {
    for (const k of order) out[k] = done[k] || k === order[0] || k === 'close' ? 'done' : 'todo';
    return out;
  }
  let current = false;
  for (const k of order) {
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
export function nextStep(p: TicketProgress, ticketStatus: string, kind: GuideKind = 'internal'): NextStep | null {
  if (kind === 'client') return nextClientStep(p, ticketStatus);
  const st = stageStates(p, ticketStatus, 'internal');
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


const WORKER_STAGES = ['code_check', 'readiness', 'scope', 'analysis', 'build', 'sandbox_deploy', 'prod_check', 'prod_deploy'];

/** Next step on a client ticket: the support flow in the Deep Dive from code panel. */
function nextClientStep(p: TicketProgress, ticketStatus: string): NextStep | null {
  if (isTicketClosed(ticketStatus)) return null;
  const d = p.codeDive;
  const sec = 'code-deep-dive';
  if (!d) return { stage: 'analyze', title: 'Start the analysis', detail: 'Open "Deep Dive from code", choose "Account repos: production, then sandbox", name the reviewer and press Start. The AI reads the account\'s production repo, compares the sandbox repo, and checks whether the ticket says enough to act on. If the account has no repos yet, add them on the account page first.', button: 'Start deep dive', section: sec };

  const stage = d.stage;
  const where: StageKey = ['architect_gate'].includes(stage) ? 'review'
    : ['drift_blocked', 'build', 'fix_review', 'sandbox_deploy'].includes(stage) ? 'fix'
    : ['testing', 'release_review', 'prod_check', 'prod_approval', 'prod_deploy'].includes(stage) ? 'release'
    : stage === 'developer' ? 'close' : 'analyze';

  if (d.error && !d.pendingAction) return { stage: where, title: 'The last AI step failed', detail: 'The error is shown on the panel. Fix the cause (a repo setting or a missing token, for example), then retry the step.', button: 'Retry', section: sec };
  if (d.pendingAction || WORKER_STAGES.includes(stage)) {
    const what = stage === 'build' || d.pendingAction === 'build_fix' ? 'The AI is building the fix on a sandbox branch and reviewing it'
      : stage === 'sandbox_deploy' || d.pendingAction === 'apply_fix_review' ? 'The fix is being deployed to the sandbox org'
      : stage === 'testing' || d.pendingAction === 'record_tests' ? 'The AI is updating the test plan'
      : stage === 'prod_check' || d.pendingAction === 'recheck_prod' ? 'Production check: reading production, checking drift, validating with tests'
      : stage === 'prod_deploy' || d.pendingAction === 'deploy_prod' ? 'Deploying to production'
      : d.pendingAction === 'rollback_prod' ? 'Rolling production back'
      : stage === 'release_review' ? 'The AI is updating the release package'
      : 'The AI is analysing the ticket against the repos';
    return { stage: where, title: what, detail: 'Each step takes a few minutes. This page updates by itself.', button: 'Wait — nothing to press', section: sec };
  }
  switch (stage) {
    case 'ba_gate': return { stage: 'analyze', title: 'Answer the AI\'s questions on the ticket', detail: 'The ticket does not say enough to act on yet. The questions stay within what the ticket changes. Answer them (or ask the client), and readiness runs again. If it is clear enough as it is, approve it.', button: 'Send answers and rerun readiness', section: sec };
    case 'info_request': return { stage: 'analyze', title: 'The AI needs more information', detail: 'The code alone cannot answer these questions. Run any SOQL it gives in your own Salesforce session and paste the result, or skip, and the AI carries on.', button: 'Answer and rerun', section: sec };
    case 'architect_gate': return { stage: 'review', title: 'Design review', detail: 'Read the impact, the investigation and the proposed fix. Approve it, or add a note and rerun if the approach is not the one you want.', button: 'Approve', section: sec };
    case 'drift_blocked': return { stage: 'fix', title: 'Realign sandbox with production', detail: 'Sandbox differs from production, so the fix waits. Push production to the sandbox repo and deploy it to the sandbox org, then say what you did.', button: 'Sandbox is realigned: build the fix', section: sec };
    case 'fix_review': return { stage: 'fix', title: 'Fix review', detail: 'The fix is on a sandbox branch with a pull request, and the independent review has read it. Approve it, or send it back with what must change.', button: 'Approve the fix', section: sec };
    case 'testing': return { stage: 'release', title: 'Test the fix on sandbox', detail: 'The fix is deployed to the sandbox org. Run the test plan there and record a result for each scenario: that is the developer\'s confirmation. A failure rebuilds the fix; when all pass, the pull request is merged.', button: 'Record results', section: sec };
    case 'release_review':
      if (d.releaseBlocked !== false) return { stage: 'release', title: 'Record the release evidence', detail: 'Add the check-only deploy, Apex test and coverage results from your pipeline. The release can be approved once nothing is missing.', button: 'Record evidence', section: sec };
      return { stage: 'release', title: 'Approve the release', detail: 'The release package lists the components to deploy from sandbox to production, with the evidence for this exact commit. Approve it, or send it back.', button: 'Approve this release', section: sec };
    case 'prod_approval': return { stage: 'release', title: 'Confirm ready for production', detail: 'The fix passed testing in the sandbox and was merged. Confirm it is ready for production (your name is stamped and a note is posted on the ticket), then deploy: production is checked for drift and validated first.', button: 'Open', section: sec };
    case 'developer':
      if (d.releaseDigest && d.releaseBlocked === false) return { stage: 'close', title: 'Deploy to production, then resolve', detail: 'The release is approved. Deploy the components in the release package from sandbox to production, then write a short resolution for the client.', button: 'Resolve ticket', section: 'resolve' };
      return { stage: 'close', title: 'Resolve the ticket', detail: 'Write a short resolution and resolve the ticket.', button: 'Resolve ticket', section: 'resolve' };
  }
  return { stage: where, title: 'Continue on the Deep Dive from code panel', detail: 'Open the panel to see the current step.', button: 'Take me there', section: sec };
}
