/**
 * "At a glance": the four things anyone opening a ticket needs, in one row —
 * the problem, the functionality it touches, what to fix, and where it stands.
 * Read from the diagnosis and the Review fix decisions; says plainly when a part is not known yet.
 */
import { FileWarning, Boxes, Wrench, MapPin } from 'lucide-react';
import type { ReactNode } from 'react';
import type { TicketProgress } from './ticketProgress';
import { isTicketClosed } from '../../lib/ticketStatus';

/** Markdown to one readable line: drop emphasis, code ticks and links. */
function plain(md: string | null | undefined, max = 320): string | null {
  if (!md) return null;
  const firstPara = md.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !p.startsWith('#')) ?? md;
  const t = firstPara.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|[*`>]/g, '').replace(/(^|\s)__?([^_\s][^_]*?)__?(?=\s|[.,;:]|$)/g, '$1$2').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

function Card({ icon, title, children, tone = 'default' }: { icon: ReactNode; title: string; children: ReactNode; tone?: 'default' | 'good' | 'warn' }) {
  const ring = tone === 'good' ? 'border-emerald-300' : tone === 'warn' ? 'border-amber-300' : 'border-line';
  return (
    <div className={`min-w-0 rounded-xl border ${ring} bg-surface p-4`}>
      <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">{icon}{title}</div>
      <div className="text-sm text-ink">{children}</div>
    </div>
  );
}

function List({ rows, more }: { rows: { code: string; title: string; tag?: string | null }[]; more: number }) {
  return (
    <ul className="space-y-1">
      {rows.map((r) => (
        <li key={r.code} className="flex gap-2">
          <span className="shrink-0 rounded bg-surface-2 px-1 font-mono text-[10px] leading-5 text-muted">{r.code}</span>
          <span className="min-w-0">{r.title}{r.tag && <span className="ml-1 text-[11px] text-muted">· {r.tag}</span>}</span>
        </li>
      ))}
      {more > 0 && <li className="text-[11px] text-muted">+{more} more in Review fix</li>}
    </ul>
  );
}

const SUPPORT_WHERE: Record<string, string> = {
  code_check: 'AI is checking the account repos.',
  readiness: 'AI is checking the ticket is clear enough to act on.',
  ba_gate: 'Waiting on answers to the AI\'s questions.',
  analysis: 'AI is working out the impact and the fix.',
  info_request: 'AI needs more information (SOQL or a question).',
  architect_gate: 'Fix designed. Waiting for design review.',
  drift_blocked: 'Sandbox differs from production. Realign it before the fix.',
  build: 'AI is building the fix on a sandbox branch.',
  fix_review: 'Fix is in a sandbox pull request. Waiting for fix review.',
  sandbox_deploy: 'Fix approved. Deploying it to the sandbox org.',
  testing: 'Fix deployed to sandbox. Waiting for the developer to confirm it there.',
  release_review: 'Tested. Waiting for the release evidence and approval.',
  prod_check: 'Release approved. Checking production and validating.',
  prod_approval: 'Tested and merged. Waiting for someone to confirm it is ready for production.',
  prod_deploy: 'Deploying to production.',
};

/** Where a client ticket on the support flow stands, from its Deep Dive from code. */
function supportWhere(d: NonNullable<TicketProgress['codeDive']>): { where: string; whereTone: 'default' | 'good' | 'warn' } {
  if (d.error && !d.pendingAction) return { where: 'The last AI step failed. See Deep Dive from code.', whereTone: 'warn' };
  if (d.stage === 'developer') return d.releaseDigest && d.releaseBlocked === false
    ? { where: 'Release approved. Deploy the components to production, then resolve.', whereTone: 'good' }
    : { where: 'Approved. Waiting for the developer.', whereTone: 'default' };
  return { where: SUPPORT_WHERE[d.stage] ?? 'In progress on Deep Dive from code.', whereTone: d.stage === 'drift_blocked' ? 'warn' : 'default' };
}

const Unknown = ({ children }: { children: ReactNode }) => <p className="text-sm italic text-muted">{children}</p>;

export function TicketBrief({ progress, description, status }: { progress: TicketProgress; description: string | null; status: string }) {
  const p = progress;
  const s = p.session;
  const problem = plain(s?.symptom) ?? plain(p.incident?.summary) ?? plain(description, 260);
  const problemSource = s?.symptom ? 'From the agreed review' : p.incident?.summary ? `From the ${p.incident.accepted ? 'accepted' : 'draft'} diagnosis` : 'Client\'s words — not diagnosed yet';

  const impacted = p.items.filter((i) => i.kind === 'scope' && i.decision === 'impacted');
  const approved = p.items.filter((i) => i.kind === 'change' && i.decision === 'approved');
  const cap = 5;

  let where: string; let whereTone: 'default' | 'good' | 'warn' = 'default';
  if (isTicketClosed(status)) { where = 'Resolved.'; whereTone = 'good'; }
  else if (s?.prodDeployStatus === 'succeeded') { where = 'Fix is live in production. Resolve the ticket.'; whereTone = 'good'; }
  else if (s?.prodDeployStatus === 'failed') { where = 'Production deploy failed. See Review fix.'; whereTone = 'warn'; }
  else if (s?.deployStatus === 'succeeded') where = s.deployKind === 'production_validation' ? 'Passed production validation. Waiting for sign-off and promotion.' : `Deployed to sandbox${s.deployTarget ? ` (${s.deployTarget})` : ''}. Waiting for production.`;
  else if (p.build) where = p.build.status === 'approved' ? `Build v${p.build.version} approved, not deployed yet.` : `Build v${p.build.version} waiting for code review.`;
  else if (s) where = s.stage <= 4 ? `Designing the fix (step ${s.stage} of 4).` : 'Fix designed. Build not generated yet.';
  else if (p.codeDive?.flow === 'support') ({ where, whereTone } = supportWhere(p.codeDive));
  else if (p.incident || p.orgDone || p.codeDive) where = 'Diagnosed. Fix not designed yet.';
  else { where = 'New. Not diagnosed yet.'; whereTone = 'warn'; }
  if (p.review?.blocking) { where += ' Independent review flagged a blocking issue.'; whereTone = 'warn'; }

  return (
    <section aria-label="At a glance" className="grid gap-3 @3xl:grid-cols-2 @7xl:grid-cols-4">
      <Card icon={<FileWarning size={13} />} title="The problem">
        {problem ? <p>{problem}</p> : <Unknown>No description on the ticket.</Unknown>}
        <p className="mt-1.5 text-[11px] text-muted">{problemSource}</p>
      </Card>
      <Card icon={<Boxes size={13} />} title="Functionality affected">
        {impacted.length > 0
          ? <List rows={impacted.slice(0, cap).map((i) => ({ code: i.code, title: i.title, tag: i.area }))} more={impacted.length - cap} />
          : plain(s?.impact) ? <p>{plain(s?.impact, 260)}</p>
          : <Unknown>Not mapped yet. Filled in at Design the fix, step 2 (Scope & impact).</Unknown>}
      </Card>
      <Card icon={<Wrench size={13} />} title="What to fix">
        {approved.length > 0
          ? <List rows={approved.slice(0, cap).map((i) => ({ code: i.code, title: i.title }))} more={approved.length - cap} />
          : p.incident?.rootCause ? <><p>{plain(p.incident.rootCause, 300)}</p><p className="mt-1.5 text-[11px] text-muted">Root cause from the diagnosis. Changes are agreed at Design the fix, step 3.</p></>
          : <Unknown>Not decided yet. Run the diagnosis, then agree the changes in Design the fix.</Unknown>}
      </Card>
      <Card icon={<MapPin size={13} />} title="Where it stands" tone={whereTone}>
        <p className="font-medium">{where}</p>
      </Card>
    </section>
  );
}
