import { useEffect, useMemo, useState } from 'react';
import { SectionTools } from './TicketSection';
import { supabase } from '../../lib/supabase';
import { markdownToHtml, proseClass } from '../../lib/markdown';
import { Button } from '../../components/ui/Button';
import { Input, Textarea } from '../../components/ui/Input';
import { useConciergeStore, type ConciergeAttachment } from '../../store/useConciergeStore';
import { useAuthStore } from '../../store/useAuthStore';
import { trackAiJob } from '../../store/useAiJobsStore';
import { AiRunMeta } from '../../components/ai/AiRunMeta';
import type { AnthropicUsage } from '../../lib/aiCost';
import { ShieldCheck, Loader2, RotateCcw, StickyNote, Copy, ChevronDown, ChevronUp, AlertTriangle, CheckCircle2 } from 'lucide-react';

/**
 * "Independent code review" on a Concierge ticket (was "Review fix" until 9 Dec 2026; that
 * name now belongs to the staged checklist, ReviewChecklistPanel). Calls concierge-fix-review, which runs
 * the adlc-incident-review skill on the fix (picked code attachments and/or a
 * pasted diff) in a separate context, judged against the reported problem and
 * the diagnosis a person accepted. Each run is kept in ticket_fix_reviews.
 */

interface Review {
  id: string;
  review_md: string;
  blocking: boolean | null;
  created_at: string;
  created_by: string | null;
  revision: string | null;
  model?: string | null;
  usage?: AnthropicUsage | null;
  inputs: { fix_files?: string[]; pasted?: boolean; skipped?: string[]; accepted_diagnosis?: boolean } | null;
}

const fmt = (iso: string) => new Date(iso).toLocaleString();
const CODE_EXT = /\.(cls|trigger|apex|soql|js|ts|html|css|xml|json|csv|txt|md|log|yaml|yml|page|component|cmp|object|sql|diff|patch)$/i;

export function FixReviewPanel({ ticketId, ticketNumber, attachments, acceptedVersion = 0 }: {
  ticketId: string; ticketNumber: string; attachments: ConciergeAttachment[];
  /** Bumped when a diagnosis is accepted or withdrawn, so the hint below re-reads. */
  acceptedVersion?: number;
}) {
  const addInternalNote = useConciergeStore((s) => s.addInternalNote);
  const loadMessages = useConciergeStore((s) => s.loadMessages);
  const currentUser = useAuthStore((s) => s.currentUser);

  const codeFiles = useMemo(() => attachments.filter((a) => CODE_EXT.test(a.fileName)), [attachments]);

  const [runs, setRuns] = useState<Review[]>([]);
  const [accepted, setAccepted] = useState<boolean | null>(null);
  const [shown, setShown] = useState(0);
  const [picked, setPicked] = useState<string[]>([]);
  const [pasted, setPasted] = useState('');
  const [revision, setRevision] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [noteState, setNoteState] = useState<'idle' | 'posting' | 'posted'>('idle');
  const [copied, setCopied] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  // Per-ticket UI state resets because the drawer keys this panel by ticket id.
  useEffect(() => {
    let live = true;
    void supabase.from('ticket_fix_reviews')
      .select('id, review_md, blocking, created_at, created_by, revision, inputs, model, usage')
      .eq('ticket_id', ticketId).order('created_at', { ascending: false }).limit(20)
      .then(({ data }) => { if (live) setRuns((data ?? []) as Review[]); });
    return () => { live = false; };
  }, [ticketId]);

  useEffect(() => {
    let live = true;
    void supabase.from('ticket_incident_analyses').select('id', { count: 'exact', head: true })
      .eq('ticket_id', ticketId).not('accepted_at', 'is', null)
      .then(({ count }) => { if (live) setAccepted((count ?? 0) > 0); });
    return () => { live = false; };
  }, [ticketId, acceptedVersion]);

  const current = runs[shown];
  const formOpen = showForm || (!current && !running);
  const canRun = picked.length > 0 || pasted.trim().length > 0;

  const run = async () => {
    setRunning(true); setError(null); setNoteState('idle');
    const { data, error: err } = await trackAiJob(`Independent review · #${ticketNumber}`,
      supabase.functions.invoke<{ ok: boolean; review?: Review; error?: string }>(
        'concierge-fix-review',
        { body: { ticketId, fileIds: picked, pastedFix: pasted.trim() || undefined, revision: revision.trim() || undefined } }),
      { href: `/concierge?ticket=${ticketId}`, ok: (r) => !r.error && !!r.data?.ok, errorOf: (r) => r.data?.error ?? r.error?.message });
    setRunning(false);
    if (err || !data?.ok || !data.review) {
      let msg = data?.error ?? err?.message ?? 'Review failed';
      const ctx = (err as { context?: Response } | null)?.context;
      if (ctx && typeof ctx.json === 'function') {
        try { const j = await ctx.json(); if (j?.error) msg = j.error; } catch { /* keep msg */ }
      }
      setError(msg);
      return;
    }
    setRuns((r) => [data.review as Review, ...r]);
    setShown(0); setCollapsed(false); setShowForm(false);
    void loadMessages(ticketId);
  };

  const postAsNote = async () => {
    if (!current) return;
    setNoteState('posting');
    await addInternalNote(ticketId, `ADLC fix review (#${ticketNumber}, ${fmt(current.created_at)})\n\n${current.review_md}`,
      currentUser?.email ?? 'unknown');
    setNoteState('posted');
  };

  const copy = async () => {
    if (!current) return;
    await navigator.clipboard.writeText(current.review_md);
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  };

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  return (
    <section className="rounded-lg border border-sky-200 bg-sky-50/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-sky-900">
          <ShieldCheck size={16} /> Independent code review
        </div>
        {accepted === false && (
          <span className="text-[11px] text-amber-700">No accepted diagnosis yet — the review will judge the fix against the ticket only.</span>
        )}
        {accepted === true && <span className="text-[11px] text-emerald-700">Judged against the accepted diagnosis.</span>}
        <div className="ml-auto flex items-center gap-2">
          <SectionTools className="order-last" />
          {current && !running && (
            <Button size="sm" variant="secondary" onClick={() => setShowForm((v) => !v)}>
              <RotateCcw size={14} /> {showForm ? 'Cancel' : 'Review again'}
            </Button>
          )}
        </div>
      </div>

      {formOpen && !running && (
        <div className="mt-3 space-y-3">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-muted">Fix files on this ticket</div>
            {codeFiles.length === 0 ? (
              <p className="mt-1 text-xs text-muted">
                No code files attached. Attach the changed Apex, LWC or metadata files above, or paste the diff below.
              </p>
            ) : (
              <ul className="mt-1 space-y-1">
                {codeFiles.map((f) => (
                  <li key={f.id}>
                    <label className="flex items-center gap-2 text-sm text-ink">
                      <input type="checkbox" checked={picked.includes(f.id)} onChange={() => toggle(f.id)} />
                      {f.fileName}
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <Textarea label="Or paste the diff / changed code" rows={5} value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            placeholder="git diff output, or the changed class / component" />
          <Input label="Revision (optional)" value={revision} onChange={(e) => setRevision(e.target.value)}
            placeholder="Commit, PR link or deployment name" />
          <div className="flex items-center justify-end gap-2">
            <span className="text-[11px] text-muted">Runs separately from whoever wrote the fix; internal notes are not shown to the reviewer.</span>
            <Button size="sm" disabled={!canRun} onClick={() => { void run(); }}>
              <ShieldCheck size={14} /> Run independent review
            </Button>
          </div>
        </div>
      )}

      {running && (
        <p className="mt-3 flex items-center gap-2 text-xs text-sky-900/80">
          <Loader2 size={14} className="animate-spin" />
          Reviewing the fix against the reported problem and the accepted diagnosis. This usually takes 30–90 seconds.
        </p>
      )}
      {error && <div className="mt-3 text-xs text-red-600">{error}</div>}

      {current && !running && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
            {current.blocking === true && (
              <span className="inline-flex items-center gap-1 rounded border border-red-300 bg-red-50 px-1.5 py-0.5 font-semibold text-red-800">
                <AlertTriangle size={11} /> Blocking
              </span>
            )}
            {current.blocking === false && (
              <span className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-800">
                <CheckCircle2 size={11} /> Not blocking
              </span>
            )}
            <AiRunMeta at={current.created_at} by={current.created_by} model={current.model} usage={current.usage} />
            {current.revision && <span>· {current.revision}</span>}
            {current.inputs?.fix_files && current.inputs.fix_files.length > 0 && (
              <span>· {current.inputs.fix_files.length} file{current.inputs.fix_files.length === 1 ? '' : 's'}{current.inputs.pasted ? ' + paste' : ''}</span>
            )}
            {runs.length > 1 && (
              <select className="ml-1 rounded border border-line bg-surface px-1 py-0.5 text-[11px]"
                value={shown} onChange={(e) => { setShown(Number(e.target.value)); setNoteState('idle'); }}>
                {runs.map((r, i) => <option key={r.id} value={i}>{i === 0 ? 'Latest' : fmt(r.created_at)}</option>)}
              </select>
            )}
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
          </div>
          {current.inputs?.skipped && current.inputs.skipped.length > 0 && (
            <div className="mt-1 text-[11px] text-amber-700">Not read: {current.inputs.skipped.join('; ')}</div>
          )}
          {!collapsed && (
            <div className={`mt-2 max-h-[32rem] overflow-auto rounded border border-line bg-surface p-3 ${proseClass}`}
              dangerouslySetInnerHTML={{ __html: markdownToHtml(current.review_md) }} />
          )}
        </div>
      )}
    </section>
  );
}
