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

