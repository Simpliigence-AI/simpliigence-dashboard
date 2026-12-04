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
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    const { data: row, error: e } = await supabase.from('delivery_ai_jobs').select('status, result, error').eq('id', data.jobId).maybeSingle();
    if (e) throw e;
    if (row?.status === 'done') return row.result as T;
    if (row?.status === 'error') throw new Error(row.error ?? 'The AI job failed');
    if (Date.now() - started > timeoutMs) throw new Error('The AI job is taking too long. Try again with fewer documents selected.');
  }
}
