import { useCallback, useEffect, useRef, useState } from 'react';
import { SectionTools } from './TicketSection';
import { supabase } from '../../lib/supabase';
import { markdownToHtml, proseClass } from '../../lib/markdown';
import { Button } from '../../components/ui/Button';
import { Input, Select, Textarea } from '../../components/ui/Input';
import { useConciergeStore } from '../../store/useConciergeStore';
import { useAuthStore } from '../../store/useAuthStore';
import {
  Cloud, Loader2, RotateCcw, StickyNote, Copy, ChevronDown, ChevronUp, KeyRound, Trash2, ShieldCheck, X, Workflow,
} from 'lucide-react';
import { announceIncidentProgress, functionError, useIncidentProgressChanged } from './incidentProgressBus';

/**
 * "Deep Dive Analysis" on a Concierge ticket. Asks for the client's Salesforce
 * org login (or uses the one saved for the ticket's account), then the
 * concierge-org-deep-dive edge function reads the org — metadata, code,
 * automation, recent setup changes — against the ticket and writes a
 * first-pass analysis. Runs take a few minutes, so the function returns a run
 * id at once and this panel polls ticket_org_analyses for progress.
 *
 * It can also start the ticket's incident progress (BA gate -> scope -> architect / tech lead
 * gate -> developer) with the analysis: ticked on "Connect and analyze", or with "Start incident
 * progress" on a run. The gates are shown and decided in the deep dive section below.
 */

interface Run {
  id: string;
  status: 'running' | 'done' | 'error';
  org_id: string | null;
  org_name: string | null;
  org_type: string | null;
  is_sandbox: boolean | null;
  sf_username: string | null;
  connection: string | null;
  analysis_md: string | null;
  progress: string | null;
  tool_log: unknown[] | null;
  error: string | null;
  created_by: string | null;
  created_at: string;
  finished_at: string | null;
}

interface SavedConn {
  account_name: string;
  login_url: string;
  sf_username: string;
  last_org_name: string | null;
  saved_by: string | null;
  saved_at: string;
  last_used_at: string | null;
}

const RUN_COLS = 'id, status, org_id, org_name, org_type, is_sandbox, sf_username, connection, analysis_md, progress, tool_log, error, created_by, created_at, finished_at';
const fmt = (iso: string) => new Date(iso).toLocaleString();
const ENV_OPTIONS = [
  { value: 'production', label: 'Production (login.salesforce.com)' },
  { value: 'sandbox', label: 'Sandbox (test.salesforce.com)' },
  { value: 'custom', label: 'My Domain URL' },
];
const envLabel = (url: string) =>
  url.includes('test.salesforce.com') ? 'Sandbox' : url.includes('login.salesforce.com') ? 'Production' : url.replace(/^https:\/\//, '');

export function OrgDeepDivePanel({ ticketId, ticketNumber, accountName }: {
  ticketId: string; ticketNumber: string; accountName: string;
}) {
  const addInternalNote = useConciergeStore((s) => s.addInternalNote);
  const loadMessages = useConciergeStore((s) => s.loadMessages);
  const currentUser = useAuthStore((s) => s.currentUser);

  const [runs, setRuns] = useState<Run[]>([]);
  const [shown, setShown] = useState(0);
  const [saved, setSaved] = useState<SavedConn | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // form
  const [env, setEnv] = useState('production');
  const [customUrl, setCustomUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [save, setSave] = useState(true);
  const [useSaved, setUseSaved] = useState(true);
  const [extraContext, setExtraContext] = useState('');

  const [noteState, setNoteState] = useState<'idle' | 'posting' | 'posted'>('idle');
  const [copied, setCopied] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const poll = useRef<number | null>(null);

  // Incident progress: the ticket's open deep dive (if any) and who holds each gate by default.
  const [openDive, setOpenDive] = useState<OpenDive | null>(null);
  const [owners, setOwners] = useState({ ba: '', arch: '', dev: '' });
  const [startProgress, setStartProgress] = useState(true);
  const [progressFormFor, setProgressFormFor] = useState<string | null>(null);
  const [progressBusy, setProgressBusy] = useState(false);

  const loadRuns = useCallback(async () => {
    const { data } = await supabase.from('ticket_org_analyses').select(RUN_COLS)
      .eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(20);
    const rows = (data ?? []) as Run[];
    setRuns(rows);
    return rows;
  }, [ticketId]);

  const loadSaved = useCallback(async () => {
    const { data } = !accountName.trim() ? { data: null } : await supabase.from('concierge_org_connections')
      .select('account_name, login_url, sf_username, last_org_name, saved_by, saved_at, last_used_at')
      .eq('account_key', accountName.trim().toLowerCase()).maybeSingle();
    setSaved((data as SavedConn | null) ?? null);
    setUseSaved(!!data);
  }, [accountName]);

  const loadDive = useCallback(async () => {
    const { data } = await supabase.from('ticket_code_dives').select('id, source, stage, org_analysis_id')
      .eq('ticket_id', ticketId).not('stage', 'in', '(developer,rejected,error)')
      .order('created_at', { ascending: false }).limit(1);
    setOpenDive((data?.[0] as OpenDive | undefined) ?? null);
  }, [ticketId]);
  const onProgressChanged = useCallback(() => { void loadDive(); void loadRuns(); }, [loadDive, loadRuns]);
  useIncidentProgressChanged(ticketId, onProgressChanged);

  useEffect(() => {
    let live = true;
    void supabase.from('ticket_code_dives').select('id, source, stage, org_analysis_id')
      .eq('ticket_id', ticketId).not('stage', 'in', '(developer,rejected,error)')
      .order('created_at', { ascending: false }).limit(1)
      .then(({ data }) => { if (live) setOpenDive((data?.[0] as OpenDive | undefined) ?? null); });
    if (accountName.trim()) {
      void supabase.from('concierge_accounts').select('dd_ba_email, dd_architect_email, dd_developer_email')
        .ilike('name', accountName.trim()).limit(1)
        .then(({ data }) => {
          const a = data?.[0] as { dd_ba_email: string | null; dd_architect_email: string | null; dd_developer_email: string | null } | undefined;
          if (live && a) setOwners({ ba: a.dd_ba_email ?? '', arch: a.dd_architect_email ?? '', dev: a.dd_developer_email ?? '' });
        });
    }
    return () => { live = false; };
  }, [ticketId, accountName]);

  /** Start the ticket's incident progress with this org analysis (running or done). */
  const startIncidentProgress = async (runId: string): Promise<boolean> => {
    if (!owners.ba.trim() || !owners.arch.trim()) {
      setError('To start incident progress, name the BA and the architect / tech lead.');
      return false;
    }
    setProgressBusy(true);
    const { error: err } = await supabase.rpc('code_dive_start_org', {
      p_ticket_id: ticketId, p_analysis_id: runId,
      p_ba_email: owners.ba.trim(), p_architect_email: owners.arch.trim(), p_developer_email: owners.dev.trim() || null,
    });
    setProgressBusy(false);
    if (err) { setError(`Incident progress was not started: ${err.message}`); return false; }
    setProgressFormFor(null);
    await loadDive();
    announceIncidentProgress(ticketId);
    return true;
  };

  // Initial load, written inline (not via the callbacks) so state is only set in promise callbacks.
  useEffect(() => {
    let live = true;
    void supabase.from('ticket_org_analyses').select(RUN_COLS)
      .eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(20)
      .then(({ data }) => { if (live) setRuns((data ?? []) as Run[]); });
    const key = accountName.trim().toLowerCase();
    if (key) {
      void supabase.from('concierge_org_connections')
        .select('account_name, login_url, sf_username, last_org_name, saved_by, saved_at, last_used_at')
        .eq('account_key', key).maybeSingle()
        .then(({ data }) => { if (live) { setSaved((data as SavedConn | null) ?? null); setUseSaved(!!data); } });
    }
    return () => { live = false; };
  }, [ticketId, accountName]);

  // Poll while the newest run is still going.
  const running = runs[0]?.status === 'running';
  useEffect(() => {
    if (!running) return;
    poll.current = window.setInterval(() => {
      void loadRuns().then((rows) => {
        if (rows[0] && rows[0].status !== 'running') void loadMessages(ticketId);
      });
    }, 4000);
    return () => { if (poll.current) window.clearInterval(poll.current); };
  }, [running, loadRuns, loadMessages, ticketId]);

  const start = async () => {
    setError(null); setStarting(true); setNoteState('idle');
    const body: Record<string, unknown> = { action: 'start', ticketId, extraContext: extraContext.trim() || undefined };
    if (saved && useSaved) {
      body.useSaved = true;
    } else {
      if (!username.trim() || !password) { setStarting(false); setError('Enter the username and password.'); return; }
      if (env === 'custom' && !customUrl.trim()) { setStarting(false); setError('Enter the My Domain URL.'); return; }
      Object.assign(body, {
        loginUrl: env === 'custom' ? customUrl.trim() : env,
        username: username.trim(), password, token: token.trim(),
        save: save && !!accountName.trim(),
      });
    }
    const { data, error: err } = await supabase.functions.invoke<{ ok: boolean; runId?: string; error?: string }>(
      'concierge-org-deep-dive', { body });
    setStarting(false);
    if (err || !data?.ok) { setError(data?.error ?? await functionError(err, 'Could not start the deep dive')); return; }
    setPassword(''); setToken('');
    setFormOpen(false); setShown(0); setCollapsed(false);
    await Promise.all([loadRuns(), loadSaved()]);
    void loadMessages(ticketId);
    if (startProgress && !openDive && data.runId) await startIncidentProgress(data.runId);
  };

  const forget = async () => {
    if (!accountName.trim()) return;
    if (!window.confirm(`Forget the saved org login for ${accountName}?`)) return;
    const { error: err } = await supabase.rpc('org_conn_forget', { p_account_name: accountName });
    if (err) { setError(`Could not forget the login: ${err.message}`); return; }
    setSaved(null); setUseSaved(false);
  };

  const current = runs[shown];

  const postAsNote = async () => {
    if (!current?.analysis_md) return;
    setNoteState('posting');
    await addInternalNote(ticketId,
      `Deep Dive Analysis (#${ticketNumber}, org ${current.org_name ?? current.org_id ?? ''}, ${fmt(current.created_at)})\n\n${current.analysis_md}`,
      currentUser?.email ?? 'unknown');
    setNoteState('posted');
  };

  const copy = async () => {
    if (!current?.analysis_md) return;
    await navigator.clipboard.writeText(current.analysis_md);
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  };

  const busy = starting || running;

  return (
    <section className="rounded-lg border border-sky-200 bg-sky-50/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-sky-900">
          <Cloud size={16} /> Deep Dive Analysis
        </div>
        {saved && !formOpen && (
          <span className="inline-flex items-center gap-1 rounded border border-sky-200 bg-surface px-1.5 py-0.5 text-[11px] text-sky-900">
            <ShieldCheck size={11} /> Saved org: {saved.last_org_name ?? envLabel(saved.login_url)} · {saved.sf_username}
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          <SectionTools className="order-last" />
          {!formOpen && (
            <Button size="sm" disabled={busy} onClick={() => { setFormOpen(true); setError(null); }}>
              {busy ? <Loader2 size={14} className="animate-spin" /> : current ? <RotateCcw size={14} /> : <Cloud size={14} />}
              {busy ? 'Analyzing org…' : current ? 'Run again' : 'Deep Dive Analysis'}
            </Button>
          )}
        </div>
      </div>

      {formOpen && (
        <div className="mt-3 space-y-3 rounded border border-sky-200 bg-surface p-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-ink"><KeyRound size={13} /> Connect to the client's Salesforce org</div>
            <button type="button" className="text-muted hover:text-ink" onClick={() => setFormOpen(false)} aria-label="Close"><X size={14} /></button>
          </div>

          {saved && (
            <div className="space-y-1.5 text-xs">
              <label className="flex items-center gap-2">
                <input type="radio" checked={useSaved} onChange={() => setUseSaved(true)} />
                Use the saved login for <b>{saved.account_name}</b>: {saved.sf_username} ({envLabel(saved.login_url)})
                <span className="text-muted">· saved by {saved.saved_by ?? '—'} {fmt(saved.saved_at)}</span>
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" checked={!useSaved} onChange={() => setUseSaved(false)} />
                Enter different credentials
              </label>
            </div>
          )}

          {(!saved || !useSaved) && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Select label="Org" options={ENV_OPTIONS} value={env} onChange={(e) => setEnv(e.target.value)} />
              {env === 'custom'
                ? <Input label="My Domain URL" placeholder="acme.my.salesforce.com" value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} />
                : <div className="hidden sm:block" />}
              <Input label="Username" autoComplete="off" placeholder="integration.user@client.com" value={username} onChange={(e) => setUsername(e.target.value)} />
              <Input label="Password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              <Input label="Security token" type="password" autoComplete="off" placeholder="Leave blank if the org trusts our IPs" value={token} onChange={(e) => setToken(e.target.value)} />
              <label className="flex items-end gap-2 pb-2 text-xs text-ink">
                <input type="checkbox" checked={save} disabled={!accountName.trim()} onChange={(e) => setSave(e.target.checked)} />
                {accountName.trim() ? <>Save this login for <b>{accountName}</b> (encrypted)</> : 'Set an account on the ticket to save the login'}
              </label>
            </div>
          )}

          <Textarea rows={2} value={extraContext} onChange={(e) => setExtraContext(e.target.value)}
            placeholder="Optional: object, record Id, user, steps to reproduce — anything not on the ticket." />

          {openDive ? (
            <p className="text-[11px] text-muted">Incident progress is already open on this ticket ({openDive.source === 'org' ? 'from the org' : 'from code'}): this run does not change it.</p>
          ) : (
            <div className="space-y-2 rounded border border-sky-200 bg-sky-50/40 p-2">
              <label className="flex items-center gap-2 text-xs font-medium text-ink">
                <input type="checkbox" checked={startProgress} onChange={(e) => setStartProgress(e.target.checked)} />
                <Workflow size={12} /> Start incident progress with this analysis (BA → architect / tech lead → developer)
              </label>
              {startProgress && <OwnerInputs owners={owners} onChange={setOwners} />}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={starting} onClick={() => { void start(); }}>
              {starting ? <Loader2 size={14} className="animate-spin" /> : <Cloud size={14} />}
              {starting ? 'Connecting…' : 'Connect and analyze'}
            </Button>
            <span className="text-[11px] text-muted">Read-only: it queries metadata, code, automation and audit trail. Nothing in the org is changed.</span>
            {saved && (
              <button type="button" className="ml-auto inline-flex items-center gap-1 text-[11px] text-red-700 hover:underline" onClick={() => { void forget(); }}>
                <Trash2 size={11} /> Forget saved login
              </button>
            )}
          </div>
        </div>
      )}

      {error && <div className="mt-3 text-xs text-red-600">{error}</div>}

      {!current && !formOpen && !error && (
        <p className="mt-2 text-xs text-muted">
          Logs in to the client's org and reads the objects, automation, code and recent setup changes behind this ticket, then gives a first-pass diagnosis with evidence.
          Use an integration user with API access and "View Setup and Configuration".
        </p>
      )}

      {current && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
            <span>
              {current.status === 'running' ? 'Started' : 'Run'} {fmt(current.created_at)} by {current.created_by ?? '—'}
              {' · '}org <b className="text-ink/80">{current.org_name ?? current.org_id ?? '—'}</b>
              {current.is_sandbox ? ' (sandbox)' : ''} as {current.sf_username ?? '—'}
            </span>
            {Array.isArray(current.tool_log) && current.tool_log.length > 0 && <span>· {current.tool_log.length} org reads</span>}
            {runs.length > 1 && (
              <select className="ml-1 rounded border border-line bg-surface px-1 py-0.5 text-[11px]"
                value={shown} onChange={(e) => { setShown(Number(e.target.value)); setNoteState('idle'); }}>
                {runs.map((r, i) => <option key={r.id} value={i}>{i === 0 ? 'Latest' : fmt(r.created_at)}</option>)}
              </select>
            )}
            {openDive?.org_analysis_id === current.id && (
              <span className="inline-flex items-center gap-1 rounded bg-sky-100 px-1.5 py-0.5 font-medium text-sky-900">
                <Workflow size={11} /> In incident progress
              </span>
            )}
            {!openDive && current.status !== 'error' && progressFormFor !== current.id && (
              <button type="button" className="inline-flex items-center gap-1 font-medium text-sky-900 hover:underline"
                onClick={() => { setProgressFormFor(current.id); setError(null); }}>
                <Workflow size={12} /> Start incident progress
              </button>
            )}
            {current.status === 'done' && (
              <span className="ml-auto flex items-center gap-3">
                <button type="button" className="inline-flex items-center gap-1 hover:text-ink" onClick={() => { void copy(); }}>
                  <Copy size={12} /> {copied ? 'Copied' : 'Copy'}
                </button>
                <button type="button" className="inline-flex items-center gap-1 hover:text-ink disabled:opacity-50"
                  disabled={noteState !== 'idle'} onClick={() => { void postAsNote(); }}>
                  <StickyNote size={12} /> {noteState === 'posted' ? 'Posted as note' : noteState === 'posting' ? 'Posting…' : 'Post as internal note'}
                </button>
                <button type="button" className="inline-flex items-center gap-1 hover:text-ink" onClick={() => setCollapsed((c) => !c)}>
                  {collapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />} {collapsed ? 'Show' : 'Hide'}
                </button>
              </span>
            )}
          </div>

          {progressFormFor === current.id && !openDive && (
            <div className="mt-2 space-y-2 rounded border border-sky-200 bg-surface p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 font-semibold text-ink"><Workflow size={13} /> Start incident progress with this analysis</span>
                <button type="button" className="text-muted hover:text-ink" onClick={() => setProgressFormFor(null)} aria-label="Close"><X size={14} /></button>
              </div>
              <p className="text-muted">
                The BA reviews this analysis first, then the architect / tech lead decides the fix approach, then it goes to the developer.
                Decisions are made in the deep dive section below and recorded in the cockpit only (the ADLC engine needs code).
              </p>
              <OwnerInputs owners={owners} onChange={setOwners} />
              <Button size="sm" disabled={progressBusy} onClick={() => { void startIncidentProgress(current.id); }}>
                {progressBusy ? <Loader2 size={14} className="animate-spin" /> : <Workflow size={14} />} Start incident progress
              </Button>
            </div>
          )}

          {current.status === 'running' && (
            <div className="mt-2 flex items-start gap-2 rounded border border-sky-200 bg-surface p-3 text-xs text-sky-900">
              <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin" />
              <div>
                <div className="font-medium">{current.progress ?? 'Working…'}</div>
                <div className="mt-0.5 text-muted">Reading the org against the ticket. This usually takes 2–5 minutes; you can close the ticket and come back.</div>
              </div>
            </div>
          )}
          {current.status === 'error' && (
            <div className="mt-2 rounded border border-red-200 bg-red-50 p-3 text-xs text-red-700">Run failed: {current.error}</div>
          )}
          {current.status === 'done' && current.analysis_md && !collapsed && (
            <div className={`mt-2 max-h-[36rem] overflow-auto rounded border border-line bg-surface p-3 ${proseClass}`}
              dangerouslySetInnerHTML={{ __html: markdownToHtml(current.analysis_md) }} />
          )}
        </div>
      )}
    </section>
  );
}

interface OpenDive { id: string; source: string; stage: string; org_analysis_id: string | null }
interface Owners { ba: string; arch: string; dev: string }

function OwnerInputs({ owners, onChange }: { owners: Owners; onChange: (o: Owners) => void }) {
  return (
    <div className="grid gap-2 sm:grid-cols-3">
      <Input label="BA" value={owners.ba} onChange={(e) => onChange({ ...owners, ba: e.target.value })} placeholder="name@simpliigence.com" />
      <Input label="Architect / tech lead" value={owners.arch} onChange={(e) => onChange({ ...owners, arch: e.target.value })} placeholder="name@simpliigence.com" />
      <Input label="Developer" value={owners.dev} onChange={(e) => onChange({ ...owners, dev: e.target.value })} placeholder="name@simpliigence.com" />
    </div>
  );
}
