/**
 * AI runs in flight, across the whole app.
 *
 * Every AI action (diagnosis, review, JD, resume re-rank…) is wrapped in trackAiJob(). The run
 * keeps going if the person moves to another page; the tray in the corner shows it with a
 * timer, and when it finishes the tray says so with a link back (and a desktop notification
 * if they turned those on and are in another tab).
 */
import { create } from 'zustand';

export interface AiJob {
  id: string;
  label: string;
  /** Where the result shows, for the "Open" link. */
  href?: string;
  startedAt: number;
  status: 'running' | 'done' | 'error';
  finishedAt?: number;
  error?: string;
}

interface State {
  jobs: AiJob[];
  start: (label: string, href?: string) => string;
  finish: (id: string, error?: string) => void;
  dismiss: (id: string) => void;
}

export const useAiJobsStore = create<State>((set) => ({
  jobs: [],
  start: (label, href) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    set((s) => ({ jobs: [...s.jobs, { id, label, href, startedAt: Date.now(), status: 'running' }] }));
    return id;
  },
  finish: (id, error) => set((s) => ({
    jobs: s.jobs.map((j) => (j.id === id ? { ...j, status: error ? 'error' : 'done', error, finishedAt: Date.now() } : j)),
  })),
  dismiss: (id) => set((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) })),
}));

function notify(job: AiJob) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || !document.hidden) return;
    new Notification(job.status === 'done' ? `Ready: ${job.label}` : `Failed: ${job.label}`, {
      body: job.status === 'done' ? 'Open the Delivery Cockpit to see the result.' : job.error ?? 'The AI run failed.',
    });
  } catch { /* notifications unavailable */ }
}

/**
 * Track an AI call. `ok` decides whether the resolved value counts as success
 * (edge functions resolve with { ok: false } on failure rather than throwing).
 */
export async function trackAiJob<T>(
  label: string,
  work: Promise<T>,
  opts: { href?: string; ok?: (v: T) => boolean; errorOf?: (v: T) => string | undefined } = {},
): Promise<T> {
  const { start, finish } = useAiJobsStore.getState();
  const id = start(label, opts.href ?? window.location.pathname + window.location.search);
  try {
    const v = await work;
    const good = opts.ok ? opts.ok(v) : true;
    finish(id, good ? undefined : (opts.errorOf?.(v) ?? 'The AI run failed'));
    const job = useAiJobsStore.getState().jobs.find((j) => j.id === id);
    if (job) notify(job);
    return v;
  } catch (e) {
    finish(id, (e as Error).message);
    const job = useAiJobsStore.getState().jobs.find((j) => j.id === id);
    if (job) notify(job);
    throw e;
  }
}
