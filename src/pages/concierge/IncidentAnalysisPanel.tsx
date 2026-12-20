import { useEffect, useState } from 'react';
import { SectionTools } from './TicketSection';
import { supabase } from '../../lib/supabase';
import { markdownToHtml, proseClass } from '../../lib/markdown';
import { Button } from '../../components/ui/Button';
import { Textarea } from '../../components/ui/Input';
import { useConciergeStore } from '../../store/useConciergeStore';
import { useAuthStore } from '../../store/useAuthStore';
import { trackAiJob } from '../../store/useAiJobsStore';
import { AiRunMeta } from '../../components/ai/AiRunMeta';
import type { AnthropicUsage } from '../../lib/aiCost';
import { Sparkles, Loader2, RotateCcw, StickyNote, Copy, ChevronDown, ChevronUp, CheckCircle2 } from 'lucide-react';

/**
 * "Analyze incident" on a Concierge ticket. Calls the
 * concierge-incident-analysis edge function, which runs the ADLC Incident
 * skill over the ticket's thread, notes and attachments, and stores each run
 * in ticket_incident_analyses. The latest run shows here; older runs are a
 * click away.
 */

interface Analysis {
  id: string;
  analysis_md: string;
  created_at: string;
  created_by: string | null;
  model: string | null;
  inputs: { messages?: number; files_used?: string[]; files_skipped?: string[] } | null;
  accepted_by?: string | null;
  accepted_at?: string | null;
  usage?: AnthropicUsage | null;
}

const fmt = (iso: string) => new Date(iso).toLocaleString();

export function IncidentAnalysisPanel({ ticketId, ticketNumber, onAcceptedChange }: {
  ticketId: string; ticketNumber: string; onAcceptedChange?: () => void;
}) {
  const addInternalNote = useConciergeStore((s) => s.addInternalNote);
  const loadMessages = useConciergeStore((s) => s.loadMessages);
  const currentUser = useAuthStore((s) => s.currentUser);

  const [runs, setRuns] = useState<Analysis[]>([]);
  const [shown, setShown] = useState(0);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showContext, setShowContext] = useState(false);
  const [extraContext, setExtraContext] = useState('');
  const [noteState, setNoteState] = useState<'idle' | 'posting' | 'posted'>('idle');
  const [copied, setCopied] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  // Per-ticket UI state resets because the drawer keys this panel by ticket id.
  useEffect(() => {
    let live = true;
    void supabase.from('ticket_incident_analyses')
      .select('id, analysis_md, created_at, created_by, model, inputs, accepted_by, accepted_at, usage')
      .eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(20)
      .then(({ data }) => { if (live) setRuns((data ?? []) as Analysis[]); });
    return () => { live = false; };
  }, [ticketId]);

  const run = async () => {
    setRunning(true); setError(null); setNoteState('idle');
    const { data, error: err } = await trackAiJob(`ADLC analysis · #${ticketNumber}`,
      supabase.functions.invoke<{ ok: boolean; analysis?: Analysis; error?: string }>(
        'concierge-incident-analysis', { body: { ticketId, extraContext: extraContext.trim() || undefined } }),
      { href: `/concierge?ticket=${ticketId}`, ok: (r) => !r.error && !!r.data?.ok, errorOf: (r) => r.data?.error ?? r.error?.message });
    setRunning(false);
    if (err || !data?.ok || !data.analysis) {
      // supabase-js hides the function's JSON error behind a generic message; dig it out.
      let msg = data?.error ?? err?.message ?? 'Analysis failed';
      const ctx = (err as { context?: Response } | null)?.context;
      if (ctx && typeof ctx.json === 'function') {
        try { const j = await ctx.json(); if (j?.error) msg = j.error; } catch { /* keep msg */ }
      }
      setError(msg);
      return;
    }
    setRuns((r) => [data.analysis as Analysis, ...r]);
    setShown(0); setCollapsed(false); setShowContext(false);
    void loadMessages(ticketId); // pick up the timeline breadcrumb
  };

  const current = runs[shown];

  const postAsNote = async () => {
    if (!current) return;
    setNoteState('posting');
    await addInternalNote(ticketId, `ADLC Incident analysis (#${ticketNumber}, ${fmt(current.created_at)})\n\n${current.analysis_md}`,
      currentUser?.email ?? 'unknown');
    setNoteState('posted');
  };

  /* Accepting a diagnosis is the human gate: only an accepted diagnosis is
   * passed to the "Independent code review" as the design the fix is judged against. */
  const [accepting, setAccepting] = useState(false);
  const toggleAccept = async () => {
    if (!current) return;
    setAccepting(true);
    const accept = !current.accepted_at;
    const patch = accept
      ? { accepted_by: currentUser?.email ?? 'unknown', accepted_at: new Date().toISOString() }
      : { accepted_by: null, accepted_at: null };
    const { error: err } = await supabase.from('ticket_incident_analyses').update(patch).eq('id', current.id);
    setAccepting(false);
    if (err) { setError(`Could not ${accept ? 'accept' : 'withdraw'} the diagnosis: ${err.message}`); return; }
    setRuns((rs) => rs.map((r) => (r.id === current.id ? { ...r, ...patch } : r)));
    onAcceptedChange?.();
  };

  const copy = async () => {
    if (!current) return;
    await navigator.clipboard.writeText(current.analysis_md);
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  };

  return (
    <section className="rounded-lg border border-violet-200 bg-violet-50/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-violet-900">
          <Sparkles size={16} /> ADLC Incident analysis
        </div>
        <div className="ml-auto flex items-center gap-2">
          <SectionTools className="order-last" />
          {!running && (
            <button type="button" className="text-xs text-violet-800 underline-offset-2 hover:underline"
              onClick={() => setShowContext((v) => !v)}>
              {showContext ? 'Hide extra context' : 'Add context'}
            </button>
          )}
          <Button size="sm" disabled={running} onClick={() => { void run(); }}>
            {running ? <Loader2 size={14} className="animate-spin" /> : current ? <RotateCcw size={14} /> : <Sparkles size={14} />}
            {running ? 'Analyzing…' : current ? 'Re-run analysis' : 'Analyze incident'}
          </Button>
        </div>
      </div>

      {showContext && !running && (
        <div className="mt-3">
          <Textarea rows={3} value={extraContext} onChange={(e) => setExtraContext(e.target.value)}
            placeholder="Optional: anything not on the ticket — org, object, user, steps to reproduce, what's been tried." />
        </div>
      )}

      {running && (
        <p className="mt-3 text-xs text-violet-900/80">
          Reading the ticket, thread, screenshots and code extracts and running the ADLC Incident skill. This usually takes 30–90 seconds.
        </p>
      )}
      {error && <div className="mt-3 text-xs text-red-600">{error}</div>}

      {!current && !running && !error && (
        <p className="mt-2 text-xs text-muted">
          Diagnoses the issue from the client's email, screenshots, LWC/Apex extracts and data model attached to this ticket.
          Attach those first for the best result.
        </p>
      )}

      {current && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
            <AiRunMeta at={current.created_at} by={current.created_by} model={current.model} usage={current.usage} />
            {current.inputs?.files_used && current.inputs.files_used.length > 0 && (
              <span>· read {current.inputs.files_used.length} file{current.inputs.files_used.length === 1 ? '' : 's'}</span>
            )}
            {runs.length > 1 && (
              <select className="ml-1 rounded border border-line bg-surface px-1 py-0.5 text-[11px]"
                value={shown} onChange={(e) => { setShown(Number(e.target.value)); setNoteState('idle'); }}>
                {runs.map((r, i) => <option key={r.id} value={i}>{i === 0 ? 'Latest' : fmt(r.created_at)}</option>)}
              </select>
            )}
            {current.accepted_at && (
              <span className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-800">
                <CheckCircle2 size={11} /> Accepted by {current.accepted_by} · {fmt(current.accepted_at)}
              </span>
            )}
            <span className="ml-auto flex items-center gap-3">
              <button type="button" className="inline-flex items-center gap-1 font-semibold text-emerald-800 hover:text-emerald-900 disabled:opacity-50"
                disabled={accepting} onClick={() => { void toggleAccept(); }}
                title="Only an accepted diagnosis is used when reviewing the fix">
                <CheckCircle2 size={12} /> {current.accepted_at ? 'Withdraw acceptance' : 'Accept diagnosis'}
              </button>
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
          </div>
          {current.inputs?.files_skipped && current.inputs.files_skipped.length > 0 && (
            <div className="mt-1 text-[11px] text-amber-700">Not read: {current.inputs.files_skipped.join('; ')}</div>
          )}
          {!collapsed && (
            <div className={`mt-2 max-h-[32rem] overflow-auto rounded border border-line bg-surface p-3 ${proseClass}`}
              dangerouslySetInnerHTML={{ __html: markdownToHtml(current.analysis_md) }} />
          )}
        </div>
      )}
    </section>
  );
}
