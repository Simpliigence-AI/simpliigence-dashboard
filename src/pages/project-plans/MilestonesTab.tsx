/**
 * Milestones — the project's checklist with the sign-off itself, not just a
 * ticked task. Approvals are found in email, Slack, Teams and meeting notes:
 * a clear approval the client emailed confirms the milestone on its own;
 * anything weaker waits here as a possible sign-off for the PM to confirm.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Circle, CircleSlash, Sparkles, Mail, Hash, MessageSquare, Mic, PenLine, ExternalLink, Loader2, Search, Plus, Trash2, Check, X, Undo2 } from 'lucide-react';
import { Card, Button, Badge } from '../../components/ui';
import { alertError, toast } from '../../lib/planToast';
import { EditCell } from './planUi';
import {
  loadMilestones, decideEvidence, markMilestone, updateMilestone, addMilestone, removeMilestone, scanForSignoffs, EVIDENCE_LABEL,
  type Milestone, type Evidence, type EvidenceSource,
} from '../../lib/projectAdmin';

const ICON: Record<EvidenceSource, typeof Mail> = { email: Mail, slack: Hash, teams: MessageSquare, meeting: Mic, manual: PenLine };
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const input = 'w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-primary/30';

export function MilestonesTab({ projectId, canEdit, onChanged }: { projectId: string; canEdit: boolean; onChanged?: () => void }) {
  const [milestones, setMilestones] = useState<Milestone[] | null>(null);
  const [evidence, setEvidence] = useState<Evidence[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanNote, setScanNote] = useState<string | null>(null);
  const [marking, setMarking] = useState<Milestone | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [newNeeds, setNewNeeds] = useState(true);

  const load = useCallback(async () => {
    try {
      const r = await loadMilestones(projectId);
      setMilestones(r.milestones); setEvidence(r.evidence);
      onChanged?.();
    } catch (e) { alertError(e); setMilestones([]); }
  }, [projectId, onChanged]);
  useEffect(() => { void load(); }, [load]);

  const byMilestone = useMemo(() => {
    const m = new Map<string, Evidence[]>();
    for (const e of evidence) (m.get(e.milestoneId) ?? m.set(e.milestoneId, []).get(e.milestoneId)!).push(e);
    return m;
  }, [evidence]);

  const act = async (key: string, fn: () => Promise<void>, done?: string) => {
    setBusy(key);
    try { await fn(); if (done) toast(done, 'ok'); await load(); } catch (e) { alertError(e); } finally { setBusy(null); }
  };

  const scan = async () => {
    setScanning(true); setScanNote(null);
    try {
      const r = await scanForSignoffs(projectId, 180);
      const failed = Object.keys(r.boxErrors ?? {});
      setScanNote(
        `Looked through ${r.mailboxes} mailbox${r.mailboxes === 1 ? '' : 'es'} for the last 6 months: ${r.matched} project email${r.matched === 1 ? '' : 's'} mention an approval, ${r.checked} read, ${r.found} sign-off${r.found === 1 ? '' : 's'} found${r.confirmed ? ` (${r.confirmed} confirmed on their own)` : ''}.`
        + (r.remaining ? ` ${r.remaining} more to read — run it again.` : '')
        + (failed.length ? ` Could not read: ${failed.join(', ')}.` : ''),
      );
      await load();
    } catch (e) { alertError(e); } finally { setScanning(false); }
  };

  if (milestones === null) return <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted"><Loader2 size={16} className="animate-spin" /> Loading milestones…</div>;

  const live = milestones.filter((m) => m.status !== 'not_applicable');
  const doneCount = live.filter((m) => m.status === 'signed_off' || m.status === 'done').length;
  const waiting = evidence.filter((e) => e.state === 'suggested').length;
  const nextUp = live.find((m) => m.status === 'pending');

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Tile label="Milestones met" value={`${doneCount} of ${live.length}`} />
        <Tile label="Possible sign-offs to confirm" value={String(waiting)} tone={waiting ? 'gold' : undefined} />
        <Tile label="Next milestone" value={nextUp?.name ?? 'All met'} small />
        <div className="rounded-xl border border-line/70 bg-surface px-4 py-3 flex flex-col justify-between gap-2">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">Sign-offs already given</div>
          <Button size="sm" variant="secondary" disabled={!canEdit || scanning} onClick={scan} title={canEdit ? 'Search the project mailboxes for approvals from the last 6 months' : 'Needs Project Plans edit access'}>
            {scanning ? <><Loader2 size={13} className="animate-spin" /> Searching mail… up to 2 min</> : <><Search size={13} /> Search past mail</>}
          </Button>
        </div>
      </div>
      {scanNote && <div className="rounded-lg border border-line bg-surface-2/60 px-4 py-2.5 text-xs text-ink/80">{scanNote}</div>}

      <Card flush>
        <div className="flex flex-wrap items-center gap-3 px-5 py-3 border-b border-line/60">
          <Sparkles size={16} className="text-violet-500" />
          <div className="font-bold text-ink">Milestones and sign-offs</div>
          <div className="text-xs text-muted">Checked every Sunday at 9 am Eastern, or on demand, against project email, Slack, Teams and meeting notes. Each sign-off shows who approved, when, and the line that says so.</div>
        </div>
        <ul className="divide-y divide-line/50">
          {milestones.map((m) => {
            const ev = byMilestone.get(m.id) ?? [];
            const confirmed = ev.find((e) => e.id === m.evidenceId) ?? ev.find((e) => e.state === 'confirmed');
            const suggested = ev.filter((e) => e.state === 'suggested');
            const met = m.status === 'signed_off' || m.status === 'done';
            const na = m.status === 'not_applicable';
            const late = !met && !na && m.targetDate && m.targetDate < new Date().toISOString().slice(0, 10);
            return (
              <li key={m.id} className={`px-5 py-3 ${na ? 'opacity-55' : ''}`}>
                <div className="flex flex-wrap items-start gap-3">
                  <span className="mt-1 shrink-0">{met ? <CheckCircle2 size={18} className="text-green" /> : na ? <CircleSlash size={18} className="text-muted" /> : <Circle size={18} className="text-muted" />}</span>
                  <div className="flex-1 min-w-[16rem]">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="min-w-[14rem] flex-1 max-w-xl"><EditCell value={m.name} disabled={!canEdit} onSave={(v) => (v.trim() ? updateMilestone(m.id, { name: v }).then(load) : Promise.reject(new Error('Name can’t be empty')))} className="font-semibold !px-0" /></div>
                      {met && <Badge variant="success">{m.status === 'signed_off' ? 'Signed off' : 'Done'}</Badge>}
                      {na && <Badge variant="neutral">Not applicable</Badge>}
                      {!met && !na && suggested.length > 0 && <Badge variant="warning">Possible sign-off</Badge>}
                      {!met && !na && suggested.length === 0 && <Badge variant={late ? 'danger' : 'neutral'}>{late ? 'Overdue' : m.needsSignoff ? 'Awaiting sign-off' : 'Not done'}</Badge>}
                    </div>
                    {met && (
                      <div className="mt-1 text-xs text-muted">
                        {m.signedOffBy ? <><span className="text-ink font-medium">{m.signedOffBy}</span> · </> : null}{day(m.signedOffAt)}
                        {confirmed?.autoConfirmed && <span className="ml-2 rounded bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-violet-600">found automatically</span>}
                      </div>
                    )}
                    {confirmed && <EvidenceLine e={confirmed} open={open === confirmed.id} onToggle={() => setOpen(open === confirmed.id ? null : confirmed.id)} />}
                    {suggested.map((e) => (
                      <div key={e.id} className="mt-2 rounded-lg border border-gold/40 bg-gold/5 px-3 py-2">
                        <EvidenceLine e={e} open={open === e.id} onToggle={() => setOpen(open === e.id ? null : e.id)} bare />
                        {canEdit && (
                          <div className="mt-2 flex gap-2">
                            <Button size="sm" disabled={busy === e.id} onClick={() => act(e.id, () => decideEvidence(e.id, true), 'Sign-off confirmed')}><Check size={13} /> This is the sign-off</Button>
                            <Button size="sm" variant="ghost" disabled={busy === e.id} onClick={() => act(e.id, () => decideEvidence(e.id, false), 'Dismissed')}><X size={13} /> Not a sign-off</Button>
                          </div>
                        )}
                      </div>
                    ))}
                    {m.note && na && <div className="mt-1 text-xs text-muted">{m.note}</div>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <label className="text-[11px] text-muted">Target
                      <EditCell type="date" value={m.targetDate} disabled={!canEdit} onSave={(v) => updateMilestone(m.id, { targetDate: v || null }).then(load)} className={`!w-36 ${late ? 'text-rose' : ''}`} />
                    </label>
                    {canEdit && (
                      <div className="flex items-center gap-1">
                        {!met && !na && <Button size="sm" variant="secondary" onClick={() => setMarking(m)}>{m.needsSignoff ? 'Record sign-off' : 'Mark done'}</Button>}
                        {met && confirmed && (
                          <button title="This is not right — reopen the milestone" className="p-1.5 text-muted hover:text-rose" disabled={busy === m.id}
                            onClick={() => { if (window.confirm(`Reopen “${m.name}”? The recorded sign-off is set aside.`)) void act(m.id, () => (confirmed.source === 'manual' ? markMilestone(m.id, 'pending') : decideEvidence(confirmed.id, false)), 'Reopened'); }}>
                            <Undo2 size={15} />
                          </button>
                        )}
                        {!met && (
                          <button title={na ? 'Applies to this project after all' : 'Does not apply to this project'} className="p-1.5 text-muted hover:text-ink" disabled={busy === m.id}
                            onClick={() => act(m.id, () => markMilestone(m.id, na ? 'pending' : 'not_applicable'))}>
                            {na ? <Undo2 size={15} /> : <CircleSlash size={15} />}
                          </button>
                        )}
                        {m.key.startsWith('custom_') && (
                          <button title="Delete this milestone" className="p-1.5 text-muted/60 hover:text-rose" onClick={() => { if (window.confirm(`Delete “${m.name}”?`)) void act(m.id, () => removeMilestone(m.id)); }}><Trash2 size={14} /></button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
        {canEdit && (
          <form className="flex flex-wrap items-end gap-3 px-5 py-3 border-t border-line/60"
            onSubmit={(e) => { e.preventDefault(); void act('add', async () => { await addMilestone(projectId, newName, newNeeds, (milestones.at(-1)?.sortOrder ?? 80) + 10); setNewName(''); }); }}>
            <label className="text-xs text-muted flex-1 min-w-[14rem]">Add a milestone
              <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="e.g. Data migration sign-off" className={`mt-1 ${input}`} />
            </label>
            <label className="flex items-center gap-2 text-xs text-muted pb-2.5"><input type="checkbox" checked={newNeeds} onChange={(e) => setNewNeeds(e.target.checked)} className="accent-primary" /> Needs the client’s sign-off</label>
            <Button type="submit" disabled={busy === 'add' || !newName.trim()}><Plus size={14} /> Add</Button>
          </form>
        )}
      </Card>

      {marking && <MarkDialog m={marking} onClose={() => setMarking(null)} onSaved={async () => { setMarking(null); await load(); }} />}
    </div>
  );
}

function Tile({ label, value, tone, small }: { label: string; value: string; tone?: 'gold'; small?: boolean }) {
  return (
    <div className="rounded-xl border border-line/70 bg-surface px-4 py-3">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">{label}</div>
      <div className={`${small ? 'text-sm' : 'text-xl tabular-nums'} font-bold ${tone === 'gold' ? 'text-gold' : 'text-ink'}`}>{value}</div>
    </div>
  );
}

function EvidenceLine({ e, open, onToggle, bare }: { e: Evidence; open: boolean; onToggle: () => void; bare?: boolean }) {
  const Icon = ICON[e.source] ?? Mail;
  return (
    <div className={bare ? '' : 'mt-2 rounded-lg bg-surface-2/60 px-3 py-2'}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
        <span className="inline-flex items-center gap-1 font-semibold text-ink/80"><Icon size={12} /> {EVIDENCE_LABEL[e.source]}</span>
        {(e.signer || e.from) && <span>{e.signer ?? e.from}{e.fromEmail && e.source === 'email' ? ` <${e.fromEmail}>` : ''}</span>}
        {e.at && <span>{day(e.at)}</span>}
        {e.title && e.source !== 'manual' && <span className="truncate max-w-[22rem]" title={e.title}>“{e.title}”</span>}
        {e.state === 'suggested' && <span className="uppercase font-semibold">{e.confidence} confidence</span>}
        {e.excerpt && <button type="button" className="underline hover:text-ink" onClick={onToggle}>{open ? 'Hide message' : 'Show message'}</button>}
        {e.url && <a href={e.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 font-semibold text-primary hover:underline">Open <ExternalLink size={10} /></a>}
      </div>
      {e.quote && <div className="mt-1 border-l-2 border-primary/40 pl-2 text-sm text-ink">{e.quote}</div>}
      {open && e.excerpt && <div className="mt-2 rounded bg-surface px-3 py-2 text-xs text-ink/80 whitespace-pre-wrap">{e.excerpt}</div>}
    </div>
  );
}

function MarkDialog({ m, onClose, onSaved }: { m: Milestone; onClose: () => void; onSaved: () => Promise<void> }) {
  const [signer, setSigner] = useState('');
  const [at, setAt] = useState(new Date().toISOString().slice(0, 10));
  const [note, setNote] = useState('');
  const [url, setUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try { await markMilestone(m.id, m.needsSignoff ? 'signed_off' : 'done', { signer, at, note, url }); toast(m.needsSignoff ? 'Sign-off recorded' : 'Marked done', 'ok'); await onSaved(); }
    catch (e) { alertError(e); } finally { setSaving(false); }
  };
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="w-full max-w-lg rounded-2xl border border-line bg-surface p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="font-bold text-ink">{m.needsSignoff ? 'Record sign-off' : 'Mark done'} — {m.name}</div>
        <p className="mt-1 text-xs text-muted">Use this when the approval was given somewhere the cockpit can’t read — a call, a signed document, a client portal. Say where it is so anyone can check.</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-xs font-semibold text-muted">{m.needsSignoff ? 'Signed off by' : 'Confirmed by'}{m.needsSignoff ? ' *' : ''}
            <input value={signer} onChange={(e) => setSigner(e.target.value)} placeholder="Name of the person at the client" className={`mt-1 font-normal ${input}`} />
          </label>
          <label className="text-xs font-semibold text-muted">Date
            <input type="date" value={at} onChange={(e) => setAt(e.target.value)} className={`mt-1 font-normal ${input}`} />
          </label>
          <label className="text-xs font-semibold text-muted sm:col-span-2">Link to the approval (email, document, recording)
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" className={`mt-1 font-normal ${input}`} />
          </label>
          <label className="text-xs font-semibold text-muted sm:col-span-2">What was said
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} placeholder="e.g. Approved on the 12 Dec steering call, no open items." className={`mt-1 font-normal ${input}`} />
          </label>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={saving || (m.needsSignoff && !signer.trim())} onClick={save}>{saving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} Save</Button>
        </div>
      </div>
    </div>
  );
}
