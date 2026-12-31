/** Bottom-right tray of AI runs: running ones with a timer, finished ones with a link back. */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bell, CheckCircle2, Loader2, X, XCircle } from 'lucide-react';
import { useAiJobsStore } from '../../store/useAiJobsStore';

const secs = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

export function AiJobsTray() {
  const jobs = useAiJobsStore((s) => s.jobs);
  const dismiss = useAiJobsStore((s) => s.dismiss);
  const [now, setNow] = useState(() => Date.now());
  const [perm, setPerm] = useState(() => (typeof Notification === 'undefined' ? 'denied' : Notification.permission));
  const running = jobs.some((j) => j.status === 'running');

  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);

  // Finished runs clear themselves after a minute.
  useEffect(() => {
    const done = jobs.filter((j) => j.status !== 'running' && j.finishedAt);
    if (!done.length) return;
    const t = window.setTimeout(() => {
      const cut = Date.now() - 60_000;
      done.forEach((j) => { if ((j.finishedAt ?? 0) < cut) dismiss(j.id); });
    }, 61_000);
    return () => window.clearTimeout(t);
  }, [jobs, dismiss]);

  if (!jobs.length) return null;
  return (
    <div className="fixed bottom-[calc(var(--dock-h,0px)+4rem)] right-4 z-50 w-80 space-y-2" role="status" aria-live="polite">
      {jobs.map((j) => (
        <div key={j.id} className="flex items-start gap-2 rounded-lg border border-line bg-surface p-3 text-xs shadow-lg">
          {j.status === 'running' ? <Loader2 size={14} className="mt-0.5 animate-spin text-primary" />
            : j.status === 'done' ? <CheckCircle2 size={14} className="mt-0.5 text-emerald-600" />
            : <XCircle size={14} className="mt-0.5 text-rose-600" />}
          <div className="min-w-0 flex-1">
            <div className="truncate font-semibold text-ink">{j.label}</div>
            <div className="text-muted">
              {j.status === 'running' ? `Running · ${secs(now - j.startedAt)} — you can keep working`
                : j.status === 'done' ? `Ready · took ${secs((j.finishedAt ?? now) - j.startedAt)}`
                : <span className="text-rose-700">{j.error}</span>}
            </div>
            {j.status !== 'running' && j.href && (
              <Link to={j.href} onClick={() => dismiss(j.id)} className="font-semibold text-primary hover:underline">Open</Link>
            )}
          </div>
          {j.status !== 'running' && (
            <button type="button" onClick={() => dismiss(j.id)} className="text-muted hover:text-ink" aria-label="Dismiss"><X size={14} /></button>
          )}
        </div>
      ))}
      {running && perm === 'default' && (
        <button type="button"
          onClick={() => { void Notification.requestPermission().then((p) => setPerm(p)); }}
          className="flex w-full items-center justify-center gap-1 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-semibold text-primary shadow">
          <Bell size={12} /> Alert me on my desktop when it's done
        </button>
      )}
    </div>
  );
}
