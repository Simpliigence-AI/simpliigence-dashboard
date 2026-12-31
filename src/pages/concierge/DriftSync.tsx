/**
 * Selective drift sync: every component that differs between an account's production and sandbox
 * repos, each with a comment, and a sync of the picked ones from production to the sandbox.
 * Opened from the account page and from a ticket's "Code source" card. The ADLC worker compares
 * and syncs (workers/adlc-deep-dive/drift.py); this only asks (migration 090). Anyone in the
 * Concierge can compare. Only the people on the list can sync; admins and managers keep the list.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ChevronDown, ChevronRight, GitCompare, Loader2, RotateCcw, Undo2, X } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { Button } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { Drawer } from '../../components/ui/Drawer';
import { Input } from '../../components/ui/Input';
import { UserPicker } from '../../components/UserPicker';
import { useAuthStore } from '../../store/useAuthStore';

interface Scan {
  id: string; status: 'queued' | 'running' | 'ready' | 'error'; progress: string | null; error: string | null;
  prod_read_at: string | null; sandbox_read_at: string | null; created_at: string;
}
interface Item {
  key: string; grp: string; type: string; name: string; state: 'differs' | 'prod_only' | 'sandbox_only';
  selectable: boolean; no_effect: boolean; risk: string | null; comment: string; comment_by: 'rule' | 'ai';
  open_work: string | null; files: string[];
}
interface Sync {
  id: string; status: 'queued' | 'running' | 'done' | 'stopped' | 'failed'; progress: string | null; report: string | null;
  keys: string[]; undo_of: string | null; pr_url: string | null; requested_by: string; created_at: string;
}

const GROUP_ORDER = ['Custom code', 'Custom labels', 'Fields and object parts', 'Flows', 'Layouts and Lightning pages',
  'Translated labels', 'Access', 'Settings and integrations', 'Other'];
const QUIET = 'No real difference';
const PAGE = 1000;
const STATE_LABEL = { differs: 'Differs', prod_only: 'Only in production', sandbox_only: 'Only in sandbox' };
const SYNC_LABEL = { queued: 'Waiting', running: 'Running', done: 'Done', stopped: 'Stopped, nothing changed', failed: 'Failed' };
const when = (t: string | null) => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'unknown');
const busyNow = (s?: { status: string } | null) => s?.status === 'queued' || s?.status === 'running';
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

async function loadItems(scanId: string): Promise<Item[]> {
  const out: Item[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from('concierge_drift_items')
      .select('key, grp, type, name, state, selectable, no_effect, risk, comment, comment_by, open_work, files')
      .eq('scan_id', scanId).order('key').range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as Item[]));
    if ((data ?? []).length < PAGE) return out;
  }
}

export function DriftSyncButton({ accountName, ticketId, fixFiles }: { accountName: string; ticketId?: string; fixFiles?: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}><GitCompare size={12} /> Sync from production</Button>
      {open && createPortal(
        <Drawer open onClose={() => setOpen(false)} title={`Sync from production: ${accountName}`} width="max-w-3xl" maximizeKey="drift-sync">
          <DriftSync accountName={accountName} ticketId={ticketId} fixFiles={fixFiles} />
        </Drawer>, document.body)}
    </>
  );
}

function DriftSync({ accountName, ticketId, fixFiles = [] }: { accountName: string; ticketId?: string; fixFiles?: string[] }) {
  const account = accountName.trim().toLowerCase();
  const [scan, setScan] = useState<Scan | null>(null);
  const [syncs, setSyncs] = useState<Sync[]>([]);
  const [canSync, setCanSync] = useState(false);
  const [list, setList] = useState<{ scanId: string; items: Item[] } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set(['Custom code', 'Custom labels']));
  const [query, setQuery] = useState('');
  const [confirm, setConfirm] = useState<'sync' | Sync | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [a, b, c] = await Promise.all([
      supabase.from('concierge_drift_scans').select('id, status, progress, error, prod_read_at, sandbox_read_at, created_at')
        .eq('account_key', account).order('created_at', { ascending: false }).limit(1).maybeSingle(),
      supabase.from('concierge_drift_syncs').select('id, status, progress, report, keys, undo_of, pr_url, requested_by, created_at')
        .eq('account_key', account).order('created_at', { ascending: false }).limit(10),
      supabase.rpc('drift_can_sync'),
    ]);
    const bad = a.error ?? b.error ?? c.error;
    if (bad) setErr(bad.message);
    setScan((a.data ?? null) as Scan | null);
    setSyncs((b.data ?? []) as Sync[]);
    setCanSync(c.data === true);
    setLoaded(true);
  }, [account]);

  const running = syncs.find((s) => busyNow(s));
  const waiting = busyNow(scan) || !!running;
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    const every = waiting ? window.setInterval(() => void load(), 5000) : undefined;
    return () => { window.clearTimeout(first); window.clearInterval(every); };
  }, [load, waiting]);

  const readyId = scan?.status === 'ready' ? scan.id : null;
  useEffect(() => {
    if (!readyId) return;
    let live = true;
    loadItems(readyId)
      .then((items) => { if (live) { setList({ scanId: readyId, items }); setPicked(new Set()); } })
      .catch((e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [readyId]);

  const items = useMemo(() => (list && list.scanId === readyId ? list.items : null), [list, readyId]);
  const touched = useMemo(() => new Set((items ?? [])
    .filter((i) => i.files.some((f) => fixFiles.some((x) => x.endsWith(`/main/default/${f}`)))).map((i) => i.key)), [items, fixFiles]);
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const by = new Map<string, Item[]>();
    for (const g of ['Custom code', 'Custom labels']) by.set(g, []);
    for (const i of items ?? []) {
      if (q && !`${i.name} ${i.type} ${i.comment}`.toLowerCase().includes(q)) continue;
      const g = i.no_effect ? QUIET : i.grp;
      by.set(g, [...(by.get(g) ?? []), i]);
    }
    const rank = (g: string) => (g === QUIET ? 99 : GROUP_ORDER.indexOf(g));
    return [...by.entries()].sort((a, b) => rank(a[0]) - rank(b[0]))
      .map(([name, rows]) => ({ name, rows: [...rows].sort((a, b) => Number(touched.has(b.key)) - Number(touched.has(a.key))) }));
  }, [items, query, touched]);
  const chosen = (items ?? []).filter((i) => picked.has(i.key));
  const risks = [...new Set(chosen.map((i) => i.risk).filter(Boolean))] as string[];

  const ask = async (fn: string, args: Record<string, unknown>) => {
    setErr(null); setBusy(true);
    const { error } = await supabase.rpc(fn, args);
    setBusy(false); setConfirm(null);
    if (error) { setErr(error.message); return; }
    await load();
  };
  const toggle = (keys: string[], on: boolean) => setPicked((p) => {
    const n = new Set(p);
    for (const k of keys) { if (on) n.add(k); else n.delete(k); }
    return n;
  });
  const toggleGroup = (g: string) => setOpenGroups((p) => {
    const n = new Set(p);
    if (n.has(g)) n.delete(g); else n.add(g);
    return n;
  });

  if (!loaded) return <div className="flex items-center gap-2 text-sm text-muted"><Loader2 size={14} className="animate-spin" /> Loading</div>;
  return (
    <div className="space-y-4 text-sm text-ink">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted">
          {readyId ? <>Production as of {when(scan!.prod_read_at)}, sandbox as of {when(scan!.sandbox_read_at)} (their last backups).</>
            : 'Compares the production and sandbox repos. Production is only read.'}
        </p>
        <Button size="sm" variant="secondary" disabled={busy || waiting} onClick={() => void ask('drift_scan_request', { p_account_name: accountName })}>
          <RotateCcw size={12} /> {scan ? 'Compare again' : 'Compare now'}
        </Button>
      </div>

      {busyNow(scan) && <Working text={scan?.progress ?? 'Waiting for the worker'} />}
      {running && <Working text={`${running.undo_of ? 'Undo' : 'Sync'}: ${running.progress ?? 'waiting for the worker'}`} />}
      {scan?.status === 'error' && <Problem text={`The comparison failed: ${scan.error ?? 'no reason given'}`} />}
      {err && <Problem text={err} />}
      {readyId && !items && !err && <Working text="Loading the differences" />}

      {items && (
        <>
          <Input aria-label="Find a component" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Find in ${plural(items.length, 'difference')}`} />
          {groups.map(({ name, rows }) => {
            const can = rows.filter((i) => i.selectable).map((i) => i.key);
            const on = can.filter((k) => picked.has(k)).length;
            const shown = openGroups.has(name) || !!query.trim();
            return (
              <section key={name} className="rounded-lg border border-line bg-surface">
                <div className="flex flex-wrap items-center gap-2 px-3 py-2">
                  <button type="button" className="inline-flex items-center gap-1 font-semibold" aria-expanded={shown} onClick={() => toggleGroup(name)}>
                    {shown ? <ChevronDown size={14} /> : <ChevronRight size={14} />} {name}
                  </button>
                  <span className="text-xs text-muted">{rows.length ? `${rows.length}${on ? `, ${on} picked` : ''}` : 'No differences'}</span>
                  {canSync && can.length > 0 && (
                    <button type="button" className="ml-auto text-xs text-primary hover:underline" onClick={() => toggle(can, on < can.length)}>
                      {on < can.length ? `Select all ${can.length}` : 'Clear'}
                    </button>
                  )}
                </div>
                {shown && rows.length > 0 && (
                  <ul className="divide-y divide-line border-t border-line">
                    {rows.map((i) => (
                      <Row key={i.key} item={i} scanId={readyId!} checked={picked.has(i.key)} touched={touched.has(i.key)}
                        canPick={canSync && i.selectable} onPick={(v) => toggle([i.key], v)} />
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </>
      )}

      {syncs.length > 0 && (
        <section>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">Earlier syncs</h3>
          <ul className="mt-1 divide-y divide-line">
            {syncs.map((s) => {
              const undone = syncs.some((x) => x.undo_of === s.id && (busyNow(x) || x.status === 'done'));
              return (
                <li key={s.id} className="py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{s.undo_of ? 'Undo' : 'Sync'} of {plural(s.keys.length, 'component')}</span>
                    <span className="text-muted">{SYNC_LABEL[s.status]}, {s.requested_by}, {when(s.created_at)}</span>
                    {s.pr_url && <a href={s.pr_url} target="_blank" rel="noreferrer" className="text-primary hover:underline">Pull request</a>}
                    {canSync && s.status === 'done' && !s.undo_of && !undone && !waiting && (
                      <button type="button" className="inline-flex items-center gap-1 text-primary hover:underline" onClick={() => setConfirm(s)}><Undo2 size={12} /> Undo</button>
                    )}
                  </div>
                  <details className="mt-1 text-muted">
                    <summary className="cursor-pointer">Details</summary>
                    {s.report && <p className="mt-1 whitespace-pre-wrap break-words text-ink">{s.report}</p>}
                    <p className="mt-1 break-words font-mono text-[11px]">{s.keys.join(', ')}</p>
                  </details>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <Syncers onChanged={load} />

      {items && (
        <div className="sticky -bottom-6 -mx-6 -mb-6 space-y-2 border-t border-line bg-surface px-6 py-3">
          {risks.map((r) => <p key={r} className="flex items-start gap-1.5 text-xs text-amber-800"><AlertTriangle size={13} className="mt-px shrink-0" /> {r}</p>)}
          {canSync ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button disabled={busy || waiting || chosen.length === 0} onClick={() => setConfirm('sync')}>Sync {chosen.length} to sandbox</Button>
              <span className="text-xs text-muted">Checked in the sandbox first. If the check fails, nothing changes.</span>
            </div>
          ) : <p className="text-xs text-muted">You can review the differences. Only the people on the list can sync.</p>}
        </div>
      )}

      <ConfirmDialog open={confirm !== null} confirmLabel={confirm === 'sync' ? 'Sync to sandbox' : 'Undo the sync'} onCancel={() => setConfirm(null)}
        title={confirm === 'sync' ? `Replace ${plural(chosen.length, 'component')} in the sandbox?` : 'Undo this sync?'}
        message={confirm === 'sync'
          ? `Production's version replaces the sandbox's for: ${chosen.slice(0, 8).map((i) => i.name).join(', ')}${chosen.length > 8 ? ` and ${chosen.length - 8} more` : ''}. Your name is recorded.`
          : 'The sandbox versions from before the sync are deployed again. Components that were new to the sandbox stay, and are listed for you to remove.'}
        onConfirm={() => {
          if (busy || !confirm) return;
          if (confirm === 'sync') void ask('drift_sync_request', { p_scan_id: readyId, p_keys: chosen.map((i) => i.key), p_ticket_id: ticketId ?? null });
          else void ask('drift_undo_request', { p_sync_id: confirm.id });
        }} />
    </div>
  );
}

function Working({ text }: { text: string }) {
  return <div role="status" className="flex items-center gap-2 break-all rounded border border-line bg-surface-2 px-3 py-2 text-xs"><Loader2 size={13} className="shrink-0 animate-spin" /> {text}</div>;
}

function Problem({ text }: { text: string }) {
  return <div role="alert" className="whitespace-pre-wrap rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">{text}</div>;
}

function Row({ item, scanId, checked, touched, canPick, onPick }: {
  item: Item; scanId: string; checked: boolean; touched: boolean; canPick: boolean; onPick: (on: boolean) => void;
}) {
  const [diff, setDiff] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const show = async () => {
    setShown((v) => !v);
    if (diff !== null) return;
    const { data, error } = await supabase.from('concierge_drift_items').select('diff').eq('scan_id', scanId).eq('key', item.key).maybeSingle();
    setDiff(error ? error.message : ((data?.diff as string | null) || 'No text to show.'));
  };
  return (
    <li className="px-3 py-2">
      <div className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" aria-label={`Sync ${item.name}`} checked={checked} disabled={!canPick} onChange={(e) => onPick(e.target.checked)} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="break-all font-medium">{item.name}</span>
            <span className="text-xs text-muted">{item.type}{item.state !== 'differs' ? `, ${STATE_LABEL[item.state].toLowerCase()}` : ''}</span>
            {touched && <span className="rounded bg-violet-100 px-1.5 text-[11px] text-violet-900">In this ticket's fix</span>}
            <button type="button" className="text-xs text-primary hover:underline" aria-expanded={shown} onClick={() => void show()}>{shown ? 'Hide difference' : 'Show difference'}</button>
          </div>
          <p className="mt-0.5 break-words text-xs text-muted">{item.comment}</p>
          {item.open_work && <p className="mt-0.5 text-xs text-amber-800">Open work on it: {item.open_work}</p>}
          {shown && (
            <pre className="mt-1.5 max-h-80 overflow-auto rounded border border-line bg-surface-2 p-2 text-[11px] leading-relaxed">
              {diff === null ? 'Loading' : diff.split('\n').map((l, n) => (
                <div key={n} className={/^\+(?!\+\+ )/.test(l) ? 'text-emerald-800' : /^-(?!-- )/.test(l) ? 'text-red-700' : 'text-muted'}>{l || ' '}</div>
              ))}
            </pre>
          )}
        </div>
      </div>
    </li>
  );
}

/** Who may sync. Everyone sees the list; admins and managers change it. */
function Syncers({ onChanged }: { onChanged: () => Promise<void> }) {
  const role = useAuthStore((s) => s.currentUser?.role);
  const canEdit = role === 'admin' || role === 'manager';
  const [emails, setEmails] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    const { data, error } = await supabase.from('concierge_drift_syncers').select('email').order('email');
    if (error) setErr(error.message); else setEmails((data ?? []).map((r) => r.email as string));
  }, []);
  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(t);
  }, [load]);
  const change = async (email: string, add: boolean) => {
    setErr(null);
    const table = supabase.from('concierge_drift_syncers');
    const { error } = add ? await table.insert({ email: email.trim().toLowerCase() }) : await table.delete().eq('email', email);
    if (error) { setErr(error.message); return; }
    await load();
    await onChanged();
  };
  return (
    <section>
      <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">Who can sync (all accounts)</h3>
      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
        {emails.length === 0 && <span className="text-muted">Nobody yet.{canEdit ? '' : ' An admin or manager adds people.'}</span>}
        {emails.map((e) => (
          <span key={e} className="inline-flex items-center gap-1 rounded bg-surface-2 px-2 py-1">
            {e}
            {canEdit && <button type="button" aria-label={`Remove ${e}`} className="text-muted hover:text-ink" onClick={() => void change(e, false)}><X size={12} /></button>}
          </span>
        ))}
        {canEdit && <UserPicker value={null} placeholder="Add a person" allowClear={false} onChange={(e) => { if (e && !emails.includes(e.toLowerCase())) void change(e, true); }} />}
      </div>
      {err && <p className="mt-1 text-xs text-red-600">{err}</p>}
    </section>
  );
}
