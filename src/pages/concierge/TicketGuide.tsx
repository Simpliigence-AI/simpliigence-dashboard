/**
 * The ticket's guide: four steps (Diagnose → Design the fix → Build & deploy → Close), the one
 * thing to do next with the exact button to press, and a plain list of what every button does.
 * Replaces the old Fix workflow bar and the separate Incident progress box, which could
 * disagree with each other and with the panels.
 *
 * Client tickets get five steps instead (Analyze → Design review → Fix on sandbox → Test &
 * release → Close), all worked in the Deep Dive from code panel. See ticketProgress.ts.
 */
import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2, Circle, Loader2, Stethoscope, PencilRuler, Rocket, Flag, ArrowRight,
  AlertTriangle, ShieldCheck, HelpCircle, ChevronDown, ChevronRight, MousePointerClick, GitPullRequest,
} from 'lucide-react';
import { openSection, setAllSections } from './sectionControls';
import { nextStep, stageStates, type GuideKind, type StageKey, type TicketProgress } from './ticketProgress';

const WORKFLOW_SECTIONS = ['incident-analysis', 'org-deep-dive', 'code-deep-dive', 'review-checklist', 'fix-review'];

type Stage = { key: StageKey; name: string; icon: typeof Stethoscope; sections: string[]; what: string };

const STAGES: Stage[] = [
  { key: 'diagnose', name: 'Diagnose', icon: Stethoscope, sections: ['incident-analysis'], what: 'Find out what is wrong and why.' },
  { key: 'design', name: 'Design the fix', icon: PencilRuler, sections: ['review-checklist'], what: 'Agree the problem, what it touches, the changes and the tests.' },
  { key: 'deploy', name: 'Build & deploy', icon: Rocket, sections: ['review-checklist'], what: 'Write the change, review it, deploy, then promote to production.' },
  { key: 'close', name: 'Close', icon: Flag, sections: [], what: 'Tell the client what was done and resolve.' },
];

/** Client tickets: the support flow on the ADLC engine, all in the Deep Dive from code panel. */
const CLIENT_STAGES: Stage[] = [
  { key: 'analyze', name: 'Analyze', icon: Stethoscope, sections: ['code-deep-dive'], what: 'The AI reads the repos and the ticket, and asks only what the ticket needs.' },
  { key: 'review', name: 'Design review', icon: PencilRuler, sections: ['code-deep-dive'], what: 'Approve the impact and the fix approach.' },
  { key: 'fix', name: 'Fix on sandbox', icon: GitPullRequest, sections: ['code-deep-dive'], what: 'The AI builds the fix on a sandbox branch; you review the PR.' },
  { key: 'release', name: 'Test & release', icon: Rocket, sections: ['code-deep-dive'], what: 'Run the test plan on sandbox, then approve the release package.' },
  { key: 'close', name: 'Close', icon: Flag, sections: [], what: 'Deploy to production, tell the client, resolve.' },
];

const CLIENT_BUTTONS: { step: string; rows: [string, string][] }[] = [
  { step: '1 · Analyze — "Deep Dive from code" panel', rows: [
    ['Start deep dive', 'Choose "Account repos: production, then sandbox" and name the reviewer. The AI reads production, compares sandbox, and checks the ticket is clear. The repos are set on the account page.'],
    ['Send answers and rerun readiness', 'When the ticket is unclear, the AI asks questions about what it changes only. Your answers go back in and readiness runs again.'],
    ['Answer and rerun / Skip the questions', 'When the code cannot answer, the AI asks for data as SOQL. Run it in your own Salesforce session and paste the result, or skip.'],
  ] },
  { step: '2 · Design review', rows: [
    ['Approve', 'Accepts the impact and the fix approach. The AI then builds the fix.'],
    ['Add context and rerun / Change context', 'Your note goes into the AI\'s context and the step runs again. Notes never go to the client.'],
  ] },
  { step: '3 · Fix on sandbox', rows: [
    ['Sandbox is realigned: build the fix', 'Only when sandbox had drifted: push production to the sandbox repo and deploy it, then press this.'],
    ['Approve the fix / Send back and rebuild', 'Read the sandbox pull request and the independent review. Sending it back rebuilds on the same branch.'],
  ] },
  { step: '4 · Test & release', rows: [
    ['Record results', 'After merging and deploying to the sandbox org, record pass, fail, blocked or waived per scenario. A failure rebuilds the fix.'],
    ['Record evidence', 'Check-only deploy, Apex test and coverage results from your pipeline, for this exact commit.'],
    ['Approve this release', 'Approves the package: the components to deploy from sandbox to production.'],
  ] },
  { step: '5 · Close', rows: [
    ['Resolve ticket', 'After the developer deploys to production, write what was done for the client and close the ticket.'],
  ] },
];

/** What each button does, step by step. Labels match the panels exactly. */
const BUTTONS: { step: string; rows: [string, string][] }[] = [
  { step: '1 · Diagnose — "ADLC Incident analysis" panel', rows: [
    ['Analyze incident', 'AI reads the emails and attachments on this ticket and writes the diagnosis: cause, fix, questions for the client. 1–2 min.'],
    ['Accept diagnosis', 'Marks this diagnosis as the one everyone works from. Use "Re-run analysis" if it missed something.'],
    ['Deep Dive Analysis (optional)', 'Logs in to the client\'s Salesforce org (read only) and checks the issue against the real setup. Use when the emails are not enough.'],
    ['Start deep dive (optional)', '"Deep Dive from code": reads attached code or the repo, with BA and architect sign-offs. Use for Apex / LWC bugs.'],
  ] },
  { step: '2 · Design the fix — "Review fix" panel, steps 1–4', rows: [
    ['Start review', 'Opens the checklist. Name an approver if the client must sign off production.'],
    ['Applicable / Impacted / Approve / tick', 'Your decision on each AI item. Every item needs one before the step can be submitted.'],
    ['Confirm and go to scope → Submit impact assessment → Go to testing → Go to deployment', 'Submits the step and unlocks the next one.'],
  ] },
  { step: '3 · Build & deploy — "Review fix" panel, step 5–6', rows: [
    ['Generate build (AI)', 'AI writes the change from the approved items, reading the org or the attached files.'],
    ['Approve code / Reject', 'A person reads the diff. Deploy stays locked until approved.'],
    ['Deploy build / Validate only', 'Deploy to a sandbox and run tests, or check against production without changing it.'],
    ['Generate design document', 'Writes the change record from your decisions and files it in the knowledge base.'],
    ['Approve for production → Promote to production', 'The approver records sign-off, then the build goes to the production org.'],
  ] },
  { step: 'Optional — "Independent code review" panel', rows: [
    ['Run independent review', 'A separate AI checks the written fix against the diagnosis. Advice only; it never blocks the ticket.'],
  ] },
  { step: '4 · Close', rows: [
    ['Resolve ticket', 'Write what was done for the client and close the ticket.'],
  ] },
];

function focusStage(stages: Stage[], key: StageKey | string, section?: string) {
  const st = stages.find((s) => s.key === key);
  const target = section ?? st?.sections[0];
  if (!target) return;
  setAllSections(true, WORKFLOW_SECTIONS.filter((id) => id !== target));
  openSection(target);
}

export function TicketGuide({ ticketId, status, progress, kind = 'internal', onResolve }: {
  ticketId: string; status: string; progress: TicketProgress; kind?: GuideKind; onResolve: () => void;
}) {
  const [help, setHelp] = useState(false);
  const client = kind === 'client';
  const stages = client ? CLIENT_STAGES : STAGES;
  const buttons = client ? CLIENT_BUTTONS : BUTTONS;
  const states = stageStates(progress, status, kind);
  const next = progress.loaded ? nextStep(progress, status, kind) : null;
  const working = progress.orgRunning || !!progress.session?.generating || (client && !!progress.codeDive?.pendingAction);

  const focus = (key: StageKey | string, section?: string) => focusStage(stages, key, section);
  const go = (section: string, stage: StageKey) => (section === 'resolve' ? onResolve() : focus(stage, section));

  // Opening a ticket shows only the panel for the step it is on; the rest fold away (still one click off).
  const focused = useRef<string | null>(null);
  useEffect(() => {
    if (!next || focused.current === ticketId) return;
    focused.current = ticketId;
    if (next.section === 'resolve') setAllSections(true, WORKFLOW_SECTIONS);
    else focusStage(client ? CLIENT_STAGES : STAGES, next.stage, next.section);
  }, [next, ticketId, client]);

  const blocking = progress.review?.blocking === true;

  return (
    <section aria-label="Ticket guide" className="rounded-xl border border-line bg-surface p-4">
      <ol className={`grid grid-cols-2 gap-2 ${client ? '@3xl:grid-cols-5' : '@3xl:grid-cols-4'}`}>
        {stages.map((st, i) => {
          const state = states[st.key] ?? 'todo';
          const Icon = st.icon;
          const tone = state === 'done' ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
            : state === 'current' ? 'border-primary bg-primary/10 text-primary ring-1 ring-primary/30'
            : 'border-line bg-surface text-muted';
          return (
            <li key={st.key}>
              <button type="button" onClick={() => (st.key === 'close' ? onResolve() : focus(st.key))}
                aria-current={state === 'current' ? 'step' : undefined}
                className={`flex h-full w-full items-start gap-2 rounded-lg border px-3 py-2 text-left transition-colors hover:shadow-sm ${tone}`}>
                <span className="mt-0.5 shrink-0">
                  {state === 'done' ? <CheckCircle2 size={16} /> : state === 'current' ? <Icon size={16} /> : <Circle size={16} />}
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold">{i + 1}. {st.name}</span>
                  <span className="block text-[11px] font-normal opacity-80">
                    {state === 'done' ? 'Done' : state === 'current' ? 'You are here' : st.what}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <div className="mt-3 rounded-lg border border-primary/30 bg-primary/5 p-3">
        {!progress.loaded ? (
          <span className="inline-flex items-center gap-1 text-sm text-muted"><Loader2 size={14} className="animate-spin" /> Reading where this ticket is…</span>
        ) : !next ? (
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-700"><CheckCircle2 size={16} /> This ticket is resolved. Nothing left to do.</span>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-[240px] flex-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-primary">Next step</div>
              <div className="text-base font-semibold text-ink">
                {next.title}
                {working && <span className="ml-2 inline-flex items-center gap-1 text-xs font-normal text-primary"><Loader2 size={12} className="animate-spin" /> AI working</span>}
              </div>
              <p className="mt-0.5 text-sm text-ink/80">{next.detail}</p>
              <p className="mt-1 inline-flex items-center gap-1 text-xs text-muted">
                <MousePointerClick size={12} /> Button to press: <span className="rounded border border-line bg-surface px-1.5 py-0.5 font-semibold text-ink">{next.button}</span>
              </p>
            </div>
            <button type="button" onClick={() => go(next.section, next.stage)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary-dark">
              {next.section === 'resolve' ? 'Resolve ticket' : 'Take me there'} <ArrowRight size={14} />
            </button>
          </div>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {!client && states.diagnose !== 'todo' && (
          <>
            <button type="button" className="text-primary hover:underline" onClick={() => focus('diagnose', 'org-deep-dive')}>Check against the org</button>
            <button type="button" className="text-primary hover:underline" onClick={() => focus('diagnose', 'code-deep-dive')}>Check the code</button>
          </>
        )}
        {client && (
          <button type="button" className="text-primary hover:underline" onClick={() => focus('analyze', 'incident-analysis')}>Optional: diagnose from the emails</button>
        )}
        {!client && (
          <button type="button" onClick={() => focus('deploy', 'fix-review')}
            className={`inline-flex items-center gap-1 hover:underline ${blocking ? 'font-semibold text-rose-700' : 'text-primary'}`}>
            {blocking ? <AlertTriangle size={12} /> : <ShieldCheck size={12} />}
            {blocking ? 'Independent review found a blocking issue' : progress.review ? 'Independent review done' : 'Optional: independent review'}
          </button>
        )}
        <button type="button" className="text-muted hover:text-ink hover:underline" onClick={() => setAllSections(false, WORKFLOW_SECTIONS)}>Show every panel</button>
        <button type="button" onClick={() => setHelp((h) => !h)} className="ml-auto inline-flex items-center gap-1 font-semibold text-ink/80 hover:text-ink">
          <HelpCircle size={13} /> What do the buttons do? {help ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      </div>

      {help && (
        <div className="mt-3 grid gap-3 @3xl:grid-cols-2 @7xl:grid-cols-3">
          {buttons.map((g) => (
            <div key={g.step} className="rounded-lg border border-line bg-surface-2/50 p-3">
              <div className="mb-1.5 text-xs font-semibold text-ink">{g.step}</div>
              <dl className="space-y-1.5 text-xs">
                {g.rows.map(([b, d]) => (
                  <div key={b}>
                    <dt className="font-semibold text-primary">{b}</dt>
                    <dd className="text-ink/80">{d}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
