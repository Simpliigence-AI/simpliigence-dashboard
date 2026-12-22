import { useEffect, useMemo, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { Textarea } from '../../components/ui/Input';
import { kindOf, type Issue, type ReadinessData } from './readinessReport';
import { Check, X, PencilLine, ChevronDown, ChevronUp, Send, AlertTriangle, CircleCheck, CircleDashed, CircleSlash } from 'lucide-react';

/**
 * The BA gate of "Deep Dive from code": the readiness analysis as a checklist. Each blocking issue
 * is shown with the words in the ticket it rests on and the question that settles it; the BA
 * answers it (or marks it not applicable) in place, then sends the answers as context, which
 * reruns readiness. Approve, change context and reject sit in the same card.
 *
 * The analysis comes from the readiness event's data.report (the engine's report); older results
 * that only have the printed text are read from that text.
 */

type Status = 'open' | 'answered' | 'na';
interface Draft { status: Status; answer: string }

function compose(issues: Issue[], drafts: Draft[], extra: string): string {
  const lines = ['BA answers to the readiness questions:', ''];
  issues.forEach((b, i) => {
    const d = drafts[i];
    if (!d || d.status === 'open') return;
    lines.push(`${i + 1}. ${kindOf(b.kind).label}: ${b.question || b.issue}`);
    lines.push(d.status === 'na'
      ? `   Not applicable${d.answer.trim() ? `: ${d.answer.trim()}` : '.'}`
      : `   Answer: ${d.answer.trim()}`);
  });
  if (extra.trim()) lines.push('', 'Further context from the BA:', extra.trim());
  return lines.join('\n');
}

export function ReadinessReview({ report, diveId, version, owner, me, busy, priorContext, onDecide, onContext, onTakeOver, support = false }: {
  /** A client support ticket: one reviewer, no BA, no user story. */
  support?: boolean;
  report: ReadinessData; diveId: string; version: number; owner: string | null; me: string; busy: boolean;
  priorContext: string[];
  onDecide: (approve: boolean, note: string | null) => Promise<boolean>;
  onContext: (text: string, replace: boolean) => Promise<boolean>;
  /** Makes the signed-in person the BA of this deep dive (recorded in its history). */
  onTakeOver?: () => Promise<boolean>;
}) {
  const mine = !!owner && owner.toLowerCase() === me;
  const issues = useMemo(() => report.blocking ?? [], [report]);
  const a = report.assessment ?? {};
  const storeKey = `code-dive:${diveId}:v${version}`;
  const [drafts, setDrafts] = useState<Draft[]>(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(storeKey) ?? 'null') as Draft[] | null;
      if (saved && saved.length === issues.length) return saved;
    } catch { /* storage may be unavailable */ }
    return issues.map(() => ({ status: 'open', answer: '' }));
  });
  const [extra, setExtra] = useState('');
  const [mode, setMode] = useState<'approve' | 'change' | 'reject' | null>(null);
  const [note, setNote] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [priorOpen, setPriorOpen] = useState(false);

  useEffect(() => {
    try { window.localStorage.setItem(storeKey, JSON.stringify(drafts)); } catch { /* ignore */ }
  }, [drafts, storeKey]);

  const set = (i: number, patch: Partial<Draft>) =>
    setDrafts((ds) => ds.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const resolved = drafts.filter((d) => d.status !== 'open').length;
  const answeredOk = drafts.every((d) => d.status !== 'answered' || d.answer.trim());
  const open = issues.length - resolved;
  const pct = issues.length ? Math.round((resolved / issues.length) * 100) : 100;
  const score = a.definition_of_ready_score;

  const send = async (replace: boolean, text: string) => {
    if (await onContext(text, replace)) {
      try { window.localStorage.removeItem(storeKey); } catch { /* ignore */ }
      setMode(null); setNote(''); setExtra('');
    }
  };

  // The engine also lists the blocking issues under these headings: show only the rest.
  const shown = new Set(issues.map((b) => b.issue.trim()));
  const rest = (xs?: string[]) => (xs ?? []).filter((x) => !shown.has(x.trim()));
  const others: [string, string[]][] = [
    ['Other ambiguities', rest(a.ambiguities)], ['Other missing decisions', rest(a.missing_decisions)],
    ['Acceptance criteria gaps', rest(a.acceptance_criteria_gaps)],
  ];
  const otherCount = others.reduce((n, [, xs]) => n + xs.length, 0);

  return (
    <div className="rounded border border-violet-300 bg-surface p-3">
      {/* Header: what this gate is, the verdict and how far the answers have got */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-ink">{support ? 'Readiness: the AI\'s questions on this ticket' : 'BA: incident accepted'}</span>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${report.ready ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
          {report.ready ? 'READY' : 'NOT READY'}
        </span>
        {score != null && <span className="text-xs text-muted">score {score}/100</span>}
        <span className="ml-auto text-xs text-muted">{mine ? 'Your decision' : `Waiting for ${owner ?? '—'} (BA)`}</span>
      </div>
      {!mine && (
        <div className="mt-2 rounded border border-sky-200 bg-sky-50 p-2 text-xs text-sky-900">
          Only the BA named on this deep dive, <b>{owner ?? 'nobody yet'}</b>, can answer these and decide.
          You are signed in as <b>{me || 'unknown'}</b>.
          {onTakeOver && me && (
            <Button size="sm" variant="secondary" className="ml-2" disabled={busy} onClick={() => void onTakeOver()}>
              Make me the BA
            </Button>
          )}
        </div>
      )}
      {a.summary && <p className="mt-2 text-sm text-ink">{a.summary}</p>}

      {issues.length > 0 && (
        <div className="mt-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-ink">Blocking issues: {resolved} of {issues.length} resolved</span>
            <span className="text-muted">{open > 0 ? `${open} still open` : 'All answered: send them to rerun readiness'}</span>
          </div>
          <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-surface-2">
            <div className={`h-full ${open ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}

      {/* The checklist */}
      <ol className="mt-3 space-y-2">
        {issues.map((b, i) => {
          const d = drafts[i] ?? { status: 'open', answer: '' };
          const k = kindOf(b.kind);
          return (
            <li key={i} className={`rounded border p-2.5 ${d.status === 'open' ? 'border-amber-200 bg-amber-50/40' : 'border-emerald-200 bg-emerald-50/40'}`}>
              <div className="flex items-start gap-2">
                <span className="mt-0.5">
                  {d.status === 'answered' ? <CircleCheck size={16} className="text-emerald-600" />
                    : d.status === 'na' ? <CircleSlash size={16} className="text-slate-500" />
                      : <CircleDashed size={16} className="text-amber-600" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-ink">{i + 1}.</span>
                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${k.tone}`}>{k.label}</span>
                  </div>
                  <p className="mt-1 text-sm text-ink">{b.issue}</p>
                  {b.evidence && (
                    <p className="mt-0.5 text-xs text-muted">
                      {b.evidence === 'absent' ? 'Not stated in the ticket.' : <>From the ticket: “{b.evidence}”</>}
                    </p>
                  )}
                  {b.question && (
                    <p className="mt-1.5 rounded border-l-2 border-amber-400 bg-surface px-2 py-1 text-sm text-ink">
                      <span className="font-semibold">Question:</span> {b.question}
                    </p>
                  )}
                  {mine && (
                    <div className="mt-2">
                      <div className="flex flex-wrap gap-3 text-xs">
                        {(['answered', 'na', 'open'] as Status[]).map((s) => (
                          <label key={s} className="flex cursor-pointer items-center gap-1">
                            <input type="radio" name={`st-${i}`} checked={d.status === s}
                              onChange={() => set(i, { status: s })} />
                            {s === 'answered' ? 'Answered' : s === 'na' ? 'Not applicable' : 'Still open'}
                          </label>
                        ))}
                      </div>
                      {d.status !== 'open' && (
                        <Textarea rows={2} className="mt-1" value={d.answer}
                          placeholder={d.status === 'na' ? 'Why it does not apply (optional)' : 'Your answer'}
                          onChange={(e) => set(i, { answer: e.target.value })} />
                      )}
                    </div>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      {issues.length === 0 && <p className="mt-2 text-sm text-emerald-800">No blocking issues.</p>}

      {otherCount > 0 && (
        <div className="mt-3">
          <button type="button" className="flex items-center gap-1 text-xs font-medium text-violet-900" onClick={() => setMoreOpen((v) => !v)}>
            {moreOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />} Other observations ({otherCount}, not blocking)
          </button>
          {moreOpen && (
            <div className="mt-1 space-y-2 text-xs text-ink">
              {others.map(([h, xs]) => xs.length > 0 && (
                <div key={h}><div className="font-semibold">{h}</div>
                  <ul className="ml-4 list-disc">{xs.map((x, j) => <li key={j}>{x}</li>)}</ul></div>
              ))}
            </div>
          )}
        </div>
      )}

      {priorContext.length > 0 && (
        <div className="mt-2">
          <button type="button" className="flex items-center gap-1 text-xs font-medium text-violet-900" onClick={() => setPriorOpen((v) => !v)}>
            {priorOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />} Context already given ({priorContext.length})
          </button>
          {priorOpen && priorContext.map((c, j) => (
            <pre key={j} className="mt-1 whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px] text-ink">{c}</pre>
          ))}
        </div>
      )}

      {/* Decisions */}
      {mine && (
        <div className="mt-3 space-y-2 border-t border-border pt-3">
          {issues.length > 0 && (
            <Textarea rows={2} value={extra} onChange={(e) => setExtra(e.target.value)}
              placeholder="Anything else the analysis should know (optional): scope, rules, acceptance criteria" />
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || (!resolved && !extra.trim()) || !answeredOk}
              onClick={() => void send(false, compose(issues, drafts, extra))}>
              <Send size={12} /> Send answers and rerun readiness
            </Button>
            <Button size="sm" variant="secondary" disabled={busy}
              onClick={() => (open > 0 ? setMode('approve') : void onDecide(true, null))}>
              <Check size={12} /> {open > 0 ? `Approve with ${open} open` : 'Approve'}
            </Button>
            <Button size="sm" variant="secondary" disabled={busy}
              onClick={() => { setMode('change'); setNote(compose(issues, drafts, extra)); }}>
              <PencilLine size={12} /> Change context
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setMode('reject'); setNote(''); }}>
              <X size={12} /> Reject
            </Button>
          </div>
          {!answeredOk && <p className="text-xs text-amber-700">Write an answer for each issue marked Answered.</p>}

          {mode === 'approve' && (
            <div className="rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
              <div className="flex items-center gap-1 font-medium"><AlertTriangle size={12} /> {open} blocking issue{open === 1 ? ' is' : 's are'} still open.</div>
              <p className="mt-0.5">Approving records an override of the readiness hold, under your name, and moves the incident to the architect / tech lead.</p>
              <div className="mt-1.5 flex gap-2">
                <Button size="sm" disabled={busy} onClick={() => void onDecide(true, null)}>Approve anyway</Button>
                <Button size="sm" variant="ghost" onClick={() => setMode(null)}>Cancel</Button>
              </div>
            </div>
          )}
          {(mode === 'change' || mode === 'reject') && (
            <div>
              <Textarea rows={mode === 'change' ? 6 : 3} value={note} onChange={(e) => setNote(e.target.value)}
                placeholder={mode === 'reject' ? 'Why it is rejected' : "This replaces all the BA's earlier context"} />
              <div className="mt-1 flex gap-2">
                <Button size="sm" disabled={busy || !note.trim()}
                  onClick={() => void (mode === 'reject'
                    ? onDecide(false, note).then((ok) => { if (ok) setMode(null); })
                    : send(true, note))}>
                  {mode === 'reject' ? 'Reject' : 'Replace context and rerun'}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => { setMode(null); setNote(''); }}>Cancel</Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
