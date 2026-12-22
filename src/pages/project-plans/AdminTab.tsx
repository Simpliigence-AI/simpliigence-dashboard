/**
 * Admin — who the PM and BA are on this project, each one's connections, and
 * the project's SharePoint folder (its files list under Documents).
 *
 * A person connects their own Outlook and their own notetaker; nobody can do
 * it for them. Connections belong to the person, so connecting once covers
 * every project they are PM or BA on. Project mail is then read for issues and
 * sign-offs, and client meeting notes are attached to the project.
 */
import { useCallback, useEffect, useState } from 'react';
import { Mail, Mic, UserPlus, Trash2, Loader2, CheckCircle2, AlertTriangle, Clock, Copy, RefreshCw, Plug, Unplug, ExternalLink, ShieldCheck } from 'lucide-react';
import { Card, Button, Badge } from '../../components/ui';
import { alertError, toast } from '../../lib/planToast';
import { useAuthStore } from '../../store/useAuthStore';
import { useDeliveryStore } from '../../store/useDeliveryStore';
import { fmtAgo } from '../../lib/deliveryHome';
import {
  loadMembers, addMember, removeMember, connectGranola, connectReadAi, disconnectNotetaker, syncMyNotetaker, loadNotetakerDocs, checkSourcesNow,
  type ProjectMember, type MemberRole, type Connection, type NotetakerProvider,
} from '../../lib/projectAdmin';
import type { DeliveryProject } from '../../types/delivery';
import { SharePointPanel } from './SharePointPanel';

const ROLE_LABEL: Record<MemberRole, string> = { pm: 'Project manager', ba: 'Business analyst' };
const PROVIDER_LABEL: Record<NotetakerProvider, string> = { granola: 'Granola', read_ai: 'Read AI' };
const input = 'w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-primary/30';

export function AdminTab({ project, canEdit, onMembers }: { project: DeliveryProject; canEdit: boolean; onMembers?: (n: number) => void }) {
  const me = useAuthStore((s) => s.currentUser?.email?.toLowerCase() ?? '');
  const people = useDeliveryStore((s) => s.people);
  const loadPeople = useDeliveryStore((s) => s.loadPeople);
  const refreshDocuments = useDeliveryStore((s) => s.refreshDocuments);
  const [members, setMembers] = useState<ProjectMember[] | null>(null);
  const [docs, setDocs] = useState<Awaited<ReturnType<typeof loadNotetakerDocs>>>([]);

  const fetchAll = useCallback(() => Promise.all([loadMembers(project.id), loadNotetakerDocs(project.id)]), [project.id]);
  const load = useCallback(async () => {
    try {
      const [m, d] = await fetchAll();
      setMembers(m); setDocs(d);
      onMembers?.(m.length);
    } catch (e) { alertError(e); }
  }, [fetchAll, onMembers]);
  useEffect(() => {
    let alive = true;
    fetchAll()
      .then(([m, d]) => { if (alive) { setMembers(m); setDocs(d); onMembers?.(m.length); } })
      .catch((e) => { alertError(e); if (alive) setMembers([]); });
    return () => { alive = false; };
  }, [fetchAll, onMembers]);
  useEffect(() => { void loadPeople(); }, [loadPeople]);

  const nameOf = (email: string) => people.find((p) => p.email.toLowerCase() === email)?.fullName ?? email.split('@')[0];
  const mine = members?.find((m) => m.email === me) ?? null;

  if (members === null) return <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted"><Loader2 size={16} className="animate-spin" /> Loading…</div>;

  return (
    <div className="space-y-4">
      <TeamCard project={project} members={members} canEdit={canEdit} me={me} nameOf={nameOf} onChanged={load} />

      {mine ? (
        <MyConnections key={me} connection={mine.connection} onChanged={async () => { await load(); await refreshDocuments(project.id).catch(() => undefined); }} />
      ) : (
        <Card>
          <div className="flex items-start gap-3 text-sm">
            <ShieldCheck size={18} className="mt-0.5 text-muted shrink-0" />
            <div>
              <div className="font-bold text-ink">Mail and meeting notes are read for the project’s PM and BA only</div>
              <p className="mt-0.5 text-muted">You are not listed as PM or BA on this project. Outlook is read automatically for whoever is named above. A notetaker is connected by its owner, because it needs their own Granola key or Read AI address{canEdit ? ' — add yourself above to connect yours' : ''}.</p>
            </div>
          </div>
        </Card>
      )}

      <SharePointPanel projectId={project.id} canEdit={canEdit} />

      <Card flush>
        <div className="flex flex-wrap items-center gap-3 px-5 py-3 border-b border-line/60">
          <Mic size={16} className="text-muted" />
          <div className="font-bold text-ink">Meeting notes pulled in <span className="text-muted font-normal tabular-nums">{docs.length}</span></div>
          <div className="text-xs text-muted">From the PM’s and BA’s notetakers. They also show under Documents (type Meeting) and feed user stories, suggested issues and milestone sign-offs.</div>
        </div>
        {docs.length === 0 ? (
          <div className="px-5 py-4 text-sm text-muted">Nothing yet. Notes are pulled every Sunday at 9 am Eastern, or when you press Check now, once a PM or BA has connected a notetaker.</div>
        ) : (
          <ul className="divide-y divide-line/50">
            {docs.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-2.5 text-sm">
                <span className="flex-1 min-w-[14rem] text-ink">{d.name}</span>
                <span className="text-xs text-muted">{d.by ? nameOf(d.by) : ''}</span>
                <span className="text-xs text-muted tabular-nums w-20 text-right">{fmtAgo(d.at)}</span>
                {d.url && <a href={d.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline">Open <ExternalLink size={11} /></a>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

/* ── Team ─────────────────────────────────────────────────────────────── */

function TeamCard({ project, members, canEdit, me, nameOf, onChanged }: {
  project: DeliveryProject; members: ProjectMember[]; canEdit: boolean; me: string; nameOf: (e: string) => string; onChanged: () => Promise<void>;
}) {
  const people = useDeliveryStore((s) => s.people);
  const [who, setWho] = useState('');
  const [role, setRole] = useState<MemberRole>('ba');
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);

  const checkNow = async () => {
    setChecking(true);
    try {
      const r = await checkSourcesNow();
      const found = `${r.suggested} suggested issue${r.suggested === 1 ? '' : 's'}, ${r.documents} emailed document${r.documents === 1 ? '' : 's'}, ${r.notes} meeting note${r.notes === 1 ? '' : 's'}`;
      toast(r.failed.length ? `Checked, but could not read: ${r.failed.join(', ')}. New: ${found}` : `Checked mail and notes. New: ${found}`, r.failed.length ? 'error' : 'ok');
      await onChanged();
    } catch (e) { alertError(e); } finally { setChecking(false); }
  };

  // The plan header already names a PM; offer to add that person rather than retyping.
  const headerPm = people.find((p) => project.pm && (p.fullName.toLowerCase() === project.pm.toLowerCase() || p.fullName.toLowerCase().startsWith(`${project.pm.toLowerCase()} `) || project.pm.toLowerCase().startsWith(p.fullName.toLowerCase().split(' ')[0])));
  const suggestPm = headerPm && !members.some((m) => m.email === headerPm.email.toLowerCase()) ? headerPm : null;

  const add = async (email: string, r: MemberRole) => {
    setBusy(true);
    try {
      // Accept a name picked from the list as well as an email.
      const match = people.find((p) => p.email.toLowerCase() === email.trim().toLowerCase() || p.fullName.toLowerCase() === email.trim().toLowerCase());
      await addMember(project.id, match?.email ?? email, r, me || null);
      setWho('');
      await onChanged();
    } catch (e) { alertError(e); } finally { setBusy(false); }
  };

  return (
    <Card flush>
      <div className="flex flex-wrap items-center gap-3 px-5 py-3 border-b border-line/60">
        <UserPlus size={16} className="text-muted" />
        <div className="font-bold text-ink">Project manager and business analyst</div>
        <div className="text-xs text-muted">Their Outlook is read for this project every Sunday at 9 am Eastern, or when you press Check now. Developers are never read.</div>
        {canEdit && members.length > 0 && (
          <Button size="sm" variant="ghost" className="ml-auto" disabled={checking} onClick={checkNow}>
            {checking ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} {checking ? 'Checking… up to 2 minutes' : 'Check now'}
          </Button>
        )}
      </div>
      {members.length === 0 ? (
        <div className="px-5 py-4 text-sm text-muted">
          Nobody is named yet, so no project mail or meeting notes are being pulled for this project from personal mailboxes.
          {suggestPm && canEdit && <Button size="sm" className="ml-3" disabled={busy} onClick={() => add(suggestPm.email, 'pm')}>Add {suggestPm.fullName} as PM</Button>}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted border-b border-line/60">
                <th className="pl-5 py-2 font-semibold">Person</th>
                <th className="py-2 font-semibold w-40">Role</th>
                <th className="py-2 font-semibold">Outlook</th>
                <th className="py-2 font-semibold">Notetaker</th>
                <th className="pr-5 w-10" />
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.email} className="border-b border-line/40 align-top">
                  <td className="pl-5 py-2.5">
                    <div className="font-semibold text-ink">{nameOf(m.email)}{m.email === me && <span className="ml-1.5 text-[11px] font-normal text-muted">(you)</span>}</div>
                    <div className="text-[11px] text-muted">{m.email}</div>
                  </td>
                  <td className="py-2.5">{ROLE_LABEL[m.role]}</td>
                  <td className="py-2.5"><OutlookStatus c={m.connection} /></td>
                  <td className="py-2.5"><NotetakerStatus c={m.connection} /></td>
                  <td className="pr-5 py-2.5 text-right">
                    {canEdit && (
                      <button title="Remove from this project" className="text-muted/60 hover:text-rose"
                        onClick={async () => { if (!window.confirm(`Remove ${nameOf(m.email)} from this project? Their mailbox and notetaker stay connected for their other projects.`)) return; try { await removeMember(project.id, m.email); await onChanged(); } catch (e) { alertError(e); } }}>
                        <Trash2 size={14} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {canEdit && (
        <form className="flex flex-wrap items-end gap-3 px-5 py-3 border-t border-line/60" onSubmit={(e) => { e.preventDefault(); if (who.trim()) void add(who, role); }}>
          <label className="text-xs text-muted flex-1 min-w-[14rem]">Add a person
            <input value={who} onChange={(e) => setWho(e.target.value)} list="admin-people" placeholder="Start typing a name" className={`mt-1 ${input}`} />
            <datalist id="admin-people">{people.map((p) => <option key={p.email} value={p.email}>{p.fullName}</option>)}</datalist>
          </label>
          <label className="text-xs text-muted">Role
            <select value={role} onChange={(e) => setRole(e.target.value as MemberRole)} className={`mt-1 block ${input}`}>
              <option value="ba">Business analyst</option>
              <option value="pm">Project manager</option>
            </select>
          </label>
          <Button type="submit" disabled={busy || !who.trim()}>{busy ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />} Add</Button>
        </form>
      )}
    </Card>
  );
}

function OutlookStatus({ c }: { c: Connection | null }) {
  if (!c?.outlookEnabled) return <span className="inline-flex items-center gap-1.5 text-muted"><Clock size={13} /> Starting</span>;
  if (c.outlookLastError) return <span className="inline-flex items-start gap-1.5 text-rose" title={c.outlookLastError}><AlertTriangle size={13} className="mt-0.5 shrink-0" /> <span>Can’t be read<span className="block text-[11px]">{c.outlookLastError.slice(0, 90)}</span></span></span>;
  return <span className="inline-flex items-start gap-1.5 text-ink"><CheckCircle2 size={13} className="mt-0.5 text-green shrink-0" /> <span>Read automatically<span className="block text-[11px] text-muted">{c.outlookLastReadAt ? `Last read ${fmtAgo(c.outlookLastReadAt)}` : 'First read on Sunday, or press Check now'}</span></span></span>;
}

function NotetakerStatus({ c }: { c: Connection | null }) {
  if (!c?.notetakerProvider || c.notetakerStatus === 'none') return <span className="inline-flex items-center gap-1.5 text-muted"><Clock size={13} /> Not connected</span>;
  const name = PROVIDER_LABEL[c.notetakerProvider];
  if (c.notetakerStatus === 'error') return <span className="inline-flex items-start gap-1.5 text-rose" title={c.notetakerLastError ?? ''}><AlertTriangle size={13} className="mt-0.5 shrink-0" /> <span>{name} stopped<span className="block text-[11px]">{(c.notetakerLastError ?? '').slice(0, 90)}</span></span></span>;
  if (c.notetakerStatus === 'waiting') return <span className="inline-flex items-start gap-1.5 text-ink"><Clock size={13} className="mt-0.5 text-gold shrink-0" /> <span>{name}<span className="block text-[11px] text-muted">Waiting for the first meeting</span></span></span>;
  return <span className="inline-flex items-start gap-1.5 text-ink"><CheckCircle2 size={13} className="mt-0.5 text-green shrink-0" /> <span>{name}<span className="block text-[11px] text-muted">{c.notetakerLastNoteAt ? `Last note ${fmtAgo(c.notetakerLastNoteAt)}` : c.notetakerLastSyncAt ? `Checked ${fmtAgo(c.notetakerLastSyncAt)}` : 'Connected'}</span></span></span>;
}

/* ── My connections ───────────────────────────────────────────────────── */

function MyConnections({ connection, onChanged }: { connection: Connection | null; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [provider, setProvider] = useState<NotetakerProvider>(connection?.notetakerProvider ?? 'granola');
  const [apiKey, setApiKey] = useState('');
  const [hookUrl, setHookUrl] = useState<string | null>(null);
  const c = connection;
  const connected = !!c?.notetakerProvider && c.notetakerStatus !== 'none';

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try { await fn(); await onChanged(); } catch (e) { alertError(e); } finally { setBusy(null); }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <div className="flex items-start gap-3">
          <Mail size={18} className="mt-0.5 text-primary shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <div className="font-bold text-ink">My Outlook</div>
              <Badge variant={c?.outlookLastError ? 'danger' : 'success'}>{c?.outlookLastError ? 'Can’t be read' : 'Read automatically'}</Badge>
            </div>
            <p className="mt-1 text-xs text-muted">
              Delivery Cockpit reads mail in your mailbox that belongs to a project you run — recognised by the client’s email domain or the project’s keywords. Other mail is skipped after its subject line and never stored. It is used to suggest issues, find milestone sign-offs and add emailed attachments to the project’s Documents.
            </p>
            {!c?.outlookLastError && <p className="mt-2 text-xs text-muted">{c?.outlookLastReadAt ? `Last read ${fmtAgo(c.outlookLastReadAt)}.` : 'Your mailbox is first read on Sunday at 9 am Eastern, or when someone presses Check now.'}</p>}
            {c?.outlookLastError && <p className="mt-2 text-xs text-rose">{c.outlookLastError}</p>}
            <p className="mt-2 text-xs text-muted">On automatically for every project PM and BA. It stops when you are no longer PM or BA on a live project.</p>
          </div>
        </div>
      </Card>

      <Card>
        <div className="flex items-start gap-3">
          <Mic size={18} className="mt-0.5 text-primary shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <div className="font-bold text-ink">My notetaker</div>
              {connected
                ? <Badge variant={c!.notetakerStatus === 'error' ? 'danger' : c!.notetakerStatus === 'waiting' ? 'warning' : 'success'}>{PROVIDER_LABEL[c!.notetakerProvider!]} · {c!.notetakerStatus === 'error' ? 'stopped' : c!.notetakerStatus === 'waiting' ? 'waiting for first meeting' : 'connected'}</Badge>
                : <Badge variant="neutral">Not connected</Badge>}
            </div>
            <p className="mt-1 text-xs text-muted">
              Notes and transcripts of your client meetings are attached to the project they belong to. A meeting is only kept when it matches a project you are PM or BA on — a client attendee, the project’s keywords in the title, or the project’s invite at that time. Everything else is ignored.
            </p>

            {connected && (
              <div className="mt-3 rounded-lg bg-surface-2/60 px-3 py-2 text-xs text-ink/80 space-y-1">
                {c!.notetakerKeyHint && <div>API key ending {c!.notetakerKeyHint}</div>}
                <div>{c!.notetakerLastSyncAt ? `Last checked ${fmtAgo(c!.notetakerLastSyncAt)}` : 'Not checked yet'}{c!.notetakerLastNoteAt ? ` · last note attached ${fmtAgo(c!.notetakerLastNoteAt)}` : ''}</div>
                {(c!.notetakerStats.attached != null || c!.notetakerStats.unmatched != null) && (
                  <div>Last run: {c!.notetakerStats.attached ?? 0} attached, {c!.notetakerStats.updated ?? 0} updated, {c!.notetakerStats.unmatched ?? 0} not about a project of yours.</div>
                )}
                {!!c!.notetakerStats.unmatchedExamples?.length && (
                  <details><summary className="cursor-pointer text-muted">Why some were skipped</summary>
                    <ul className="mt-1 list-disc pl-4 text-muted">{c!.notetakerStats.unmatchedExamples.map((x, i) => <li key={i}>{x}</li>)}</ul>
                  </details>
                )}
                {c!.notetakerLastError && <div className="text-rose">{c!.notetakerLastError}</div>}
              </div>
            )}

            {hookUrl && (
              <div className="mt-3 rounded-lg border border-gold/40 bg-gold/10 px-3 py-2 text-xs">
                <div className="font-semibold text-ink">Your Read AI webhook address — shown once, copy it now</div>
                <div className="mt-1 flex items-center gap-2">
                  <code className="flex-1 min-w-0 truncate rounded bg-surface px-2 py-1 text-[11px]">{hookUrl}</code>
                  <Button size="sm" variant="secondary" onClick={() => { void navigator.clipboard.writeText(hookUrl); toast('Copied', 'ok'); }}><Copy size={12} /> Copy</Button>
                </div>
                <ol className="mt-2 list-decimal pl-4 text-muted space-y-0.5">
                  <li>In Read AI open <b>Apps &amp; Integrations</b> → <b>Webhooks</b> → <b>Add webhook</b>.</li>
                  <li>Paste the address above as the URL and choose the <b>Meeting end</b> trigger.</li>
                  <li>Save. Your next finished meeting arrives here on its own.</li>
                </ol>
              </div>
            )}

            {!connected && (
              <div className="mt-3 space-y-3">
                <div className="inline-flex rounded-lg border border-line bg-surface p-0.5">
                  {(['granola', 'read_ai'] as const).map((p) => (
                    <button key={p} type="button" onClick={() => setProvider(p)} className={`px-3 py-1.5 text-xs font-semibold rounded-md ${provider === p ? 'bg-primary text-white' : 'text-muted hover:text-ink'}`}>{PROVIDER_LABEL[p]}</button>
                  ))}
                </div>
                {provider === 'granola' ? (
                  <form className="space-y-2" onSubmit={(e) => {
                    e.preventDefault();
                    void run('notetaker', async () => {
                      const r = await connectGranola(apiKey);
                      setApiKey('');
                      const f = r.first;
                      toast(f?.error ? `Connected, but the first sync failed: ${f.error}` : `Granola connected — ${f?.attached ?? 0} meeting${f?.attached === 1 ? '' : 's'} attached from the last 30 days`, f?.error ? 'error' : 'ok');
                    });
                  }}>
                    <ol className="list-decimal pl-4 text-xs text-muted space-y-0.5">
                      <li>In Granola open <b>Settings</b> → <b>Connect</b> → <b>API keys</b> → <b>Create key</b>.</li>
                      <li>Turn on <b>Personal notes</b> and leave <b>Read transcripts</b> on. Copy the key (it starts with <code>grn_</code>).</li>
                      <li>Paste it here. It is checked with Granola and stored encrypted; nobody can read it back.</li>
                    </ol>
                    <input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="grn_…" className={input} />
                    <Button size="sm" type="submit" disabled={!!busy || apiKey.trim().length < 12}>{busy === 'notetaker' ? <><Loader2 size={13} className="animate-spin" /> Checking and pulling the last 30 days…</> : <><Plug size={13} /> Connect Granola</>}</Button>
                  </form>
                ) : (
                  <div className="space-y-2">
                    <p className="text-xs text-muted">Read AI sends each finished meeting to a private address that belongs to you. Get the address, then paste it into Read AI.</p>
                    <Button size="sm" disabled={!!busy} onClick={() => run('notetaker', async () => { const r = await connectReadAi(); setHookUrl(r.webhookUrl); })}>
                      {busy === 'notetaker' ? <Loader2 size={13} className="animate-spin" /> : <Plug size={13} />} Get my webhook address
                    </Button>
                  </div>
                )}
              </div>
            )}

            {connected && (
              <div className="mt-3 flex flex-wrap gap-2">
                {c!.notetakerProvider === 'granola' && (
                  <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => run('sync', async () => {
                    const r = await syncMyNotetaker();
                    const p = r.people[0];
                    toast(p?.error ? p.error : `Checked Granola — ${p?.attached ?? 0} new, ${p?.updated ?? 0} updated`, p?.error ? 'error' : 'ok');
                  })}>{busy === 'sync' ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Check now</Button>
                )}
                {c!.notetakerProvider === 'read_ai' && !hookUrl && (
                  <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => { if (window.confirm('Issue a new webhook address? The old one stops working, so you will need to paste the new one into Read AI.')) void run('notetaker', async () => { const r = await connectReadAi(); setHookUrl(r.webhookUrl); }); }}>
                    <RefreshCw size={13} /> New webhook address
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => { if (window.confirm('Disconnect your notetaker? Notes already attached to projects stay.')) void run('disconnect', async () => { await disconnectNotetaker(); setHookUrl(null); toast('Notetaker disconnected', 'ok'); }); }}>
                  <Unplug size={13} /> Disconnect
                </Button>
              </div>
            )}
          </div>
        </div>
      </Card>
    </div>
  );
}
