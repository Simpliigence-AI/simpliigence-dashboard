/**
 * Azure DevOps access for project plans (edge function ado-sync).
 * Stories are pushed one way, Cockpit → ADO; state, sprint and assignee are read back.
 */
import { useCallback, useEffect, useState } from 'react';
import { supabase } from './supabase';

export interface AdoLink {
  project: string | null; team: string | null; areaPath: string | null; syncedAt: string | null; lastError: string | null;
  sprint: { name: string; start: string | null; end: string | null } | null;
}
export interface AdoBrief { id: number; title: string; state: string; type: string; assignedTo: string | null; url: string }
export interface AdoItem {
  id: number; url: string; type: string; title: string; state: string; reason: string | null; boardColumn: string | null; sprint: string | null; areaPath: string;
  assignedTo: string | null; storyPoints: number | null; priority: number | null; tags: string[]; description: string; acceptanceCriteria: string;
  createdAt: string | null; changedAt: string | null; changedBy: string | null; parent: AdoBrief | null; tasks: AdoBrief[]; tasksDone: number; bugs: AdoBrief[]; bugsOpen: number;
  comments: { id: number; text: string; by: string | null; at: string | null }[];
}
export interface PushResult { epicsCreated?: number; pushed: number; created: number; updated: number; failed: number; left: number; results: { storyId: string; key: string; ok?: boolean; error?: string }[] }
export interface PushPreviewStory { id: string; key: string; title: string; epic: string | null; adoId: number | null; epicFound: boolean; matches: { id: number; title: string; state: string; url: string }[] }
export interface PushPreview { canCreateEpics?: boolean; boardStories: number; unreadable: number; stories: PushPreviewStory[] }

export async function adoCall<T>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await supabase.functions.invoke('ado-sync', { body: { action, ...body } });
  if (error || data?.error) {
    let msg: string = data?.error ?? error?.message ?? 'Azure DevOps request failed';
    try { const ctx = (error as { context?: Response } | null)?.context; if (ctx) msg = (await ctx.json())?.error ?? msg; } catch { /* keep msg */ }
    throw new Error(msg);
  }
  return data as T;
}

/** The plan's ADO mapping. `null` while loading. */
export function useAdoLink(planId: string) {
  const [link, setLink] = useState<AdoLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    const { data, error: e } = await supabase.from('delivery_projects').select('ado_project, ado_team, ado_area_path, ado_synced_at, ado_last_error, ado_sprint').eq('id', planId).maybeSingle();
    if (e) { setError(e.message); return; }
    setError(null);
    setLink({ project: data?.ado_project ?? null, team: data?.ado_team ?? null, areaPath: data?.ado_area_path ?? null, syncedAt: data?.ado_synced_at ?? null, lastError: data?.ado_last_error ?? null, sprint: data?.ado_sprint ?? null });
  }, [planId]);
  useEffect(() => { void Promise.resolve().then(reload); }, [reload]);
  return { link, error, reload };
}

/** Badge colour for an ADO state. */
export function adoTone(state: string | null): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  const s = (state ?? '').toLowerCase();
  if (['closed', 'done', 'completed', 'resolved'].includes(s)) return 'success';
  if (['removed', 'not found'].includes(s)) return 'danger';
  if (s === 'new' || s === '' || s === 'proposed') return 'neutral';
  if (s.includes('uat') || s.includes('qa') || s.includes('test')) return 'warning';
  return 'info';
}
