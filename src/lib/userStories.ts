import { useEffect, useState } from 'react';
import { supabase } from './supabase';

/** Story counts per heatmap feature in the current version (Heatmap tab); `__total` is all stories. */
export function useStoryCounts(projectId: string) {
  const [counts, setCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    let live = true;
    (async () => {
      const { data: set } = await supabase.from('delivery_story_sets').select('id').eq('project_id', projectId).eq('state', 'current').maybeSingle();
      if (!set) { if (live) setCounts({}); return; }
      const { data } = await supabase.from('delivery_user_stories').select('feature_id').eq('set_id', set.id);
      const c: Record<string, number> = {};
      for (const r of data ?? []) { c.__total = (c.__total ?? 0) + 1; if (r.feature_id) c[r.feature_id as string] = (c[r.feature_id as string] ?? 0) + 1; }
      if (live) setCounts(c);
    })().catch(() => undefined);
    return () => { live = false; };
  }, [projectId]);
  return counts;
}


/**
 * Run a long delivery-ai step as a background job: the edge function answers with a job id
 * at once (no 150 s request limit) and we poll delivery_ai_jobs until it finishes.
 */
export async function runAiJob<T>(job: string, body: Record<string, unknown>, timeoutMs = 9 * 60_000): Promise<T> {
  const { data, error } = await supabase.functions.invoke<{ ok?: boolean; error?: string; jobId?: string }>('delivery-ai', { body: { action: 'job-start', job, ...body } });
  if (error || !data?.ok || !data.jobId) {
    let msg = data?.error ?? error?.message ?? 'Could not start the AI job';
    try { const ctx = (error as { context?: Response } | null)?.context; if (ctx) msg = (await ctx.json())?.error ?? msg; } catch { /* keep msg */ }
    throw new Error(msg);
  }
  const started = Date.now();
  let misses = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    const { data: row, error: e } = await supabase.from('delivery_ai_jobs').select('status, result, error').eq('id', data.jobId).maybeSingle();
    // A dropped connection must not lose a job that is still running on the server.
    if (e) { if (++misses >= 5) throw e; continue; }
    misses = 0;
    if (row?.status === 'done') return row.result as T;
    if (row?.status === 'error') throw new Error(row.error ?? 'The AI job failed');
    if (Date.now() - started > timeoutMs) throw new Error('The AI job is taking too long. Try again with fewer documents selected.');
  }
}

/* ── Writing the stories of a generation ─────────────────────────────── */

export interface StoryTitle { key: string; title: string }
export interface StoryEpic { name: string; description: string; feature_id: string | null; stories: StoryTitle[] }
export interface StoryPlan { review: Record<string, unknown>; sources: unknown[]; epics: StoryEpic[] }
export type WrittenStory = Record<string, unknown>;
/** Finished stories by position ("epic:story"), so a run that stops can continue where it was. */
export type WrittenStories = Map<string, WrittenStory>;

interface Slot extends StoryTitle { id: string; epic: StoryEpic }
const BATCH = 3; // Five detailed stories can overrun the length limit of one answer.
const ATTEMPTS = 3;
const GIVE_UP_AFTER = 6; // Failures in a row, e.g. no API credit: stop instead of trying every story.
const norm = (t: unknown) => String(t ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const label = (t: StoryTitle) => `${t.key === 'NEW' ? '' : `${t.key} `}${t.title}`;
const complete = (s: WrittenStory) => !!s?.title && !!s.want && Array.isArray(s.acceptance_criteria) && s.acceptance_criteria.length > 0;

export const slotsOf = (plan: StoryPlan): Slot[] => plan.epics.flatMap((epic, e) => epic.stories.map((t, i) => ({ ...t, id: `${e}:${i}`, epic })));
export const storiesInOrder = (plan: StoryPlan, written: WrittenStories): WrittenStory[] =>
  slotsOf(plan).flatMap((s) => { const w = written.get(s.id); return w ? [w] : []; });

/**
 * Writes every story the plan lists that `written` doesn't have yet, a few per request. A
 * failed or cut-off request is retried one story at a time; finished stories are kept.
 * Returns the last error if some stories are still missing.
 */
export async function writeStories(plan: StoryPlan, written: WrittenStories, base: Record<string, unknown>, onProgress: (done: number) => void, pauseMs = 15_000): Promise<Error | null> {
  const slots = slotsOf(plan);
  const queue: { slots: Slot[]; attempt: number }[] = [];
  for (const epic of plan.epics) {
    const todo = slots.filter((s) => s.epic === epic && !written.has(s.id));
    for (let i = 0; i < todo.length; i += BATCH) queue.push({ slots: todo.slice(i, i + BATCH), attempt: 1 });
  }
  let failures = 0;
  let last: Error | null = null;
  const worker = async () => {
    while (queue.length && failures < GIVE_UP_AFTER) {
      const job = queue.shift()!;
      const { epic } = job.slots[0];
      const mine = new Set(job.slots.map((s) => s.id));
      try {
        const out = await runAiJob<{ stories: WrittenStory[] }>('stories-write', {
          ...base, epic: epic.name, epicDescription: epic.description, titles: job.slots.map(({ key, title }) => ({ key, title })),
          otherTitles: slots.filter((s) => !mine.has(s.id)).map(label),
        });
        // Position is only safe when nothing was dropped; otherwise match on the title.
        const got = out.stories ?? [];
        job.slots.forEach((s, i) => {
          const st = got.length === job.slots.length ? got[i] : got.find((x) => norm(x?.title) === norm(s.title));
          if (st && complete(st)) written.set(s.id, { ...st, key: s.key, epic: epic.name, feature_id: epic.feature_id });
        });
        failures = 0;
      } catch (e) {
        failures++;
        last = e as Error;
        if (/rate.?limit|overloaded|\b(429|529)\b/i.test(last.message)) await new Promise((r) => setTimeout(r, pauseMs));
      }
      onProgress(written.size);
      if (job.attempt < ATTEMPTS) for (const s of job.slots) if (!written.has(s.id)) queue.push({ slots: [s], attempt: job.attempt + 1 });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  return written.size < slots.length ? last ?? new Error('Claude left some stories incomplete.') : null;
}
