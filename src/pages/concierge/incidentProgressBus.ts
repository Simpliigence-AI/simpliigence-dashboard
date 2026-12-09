import { useEffect } from 'react';
import { supabase } from '../../lib/supabase';

/**
 * Shared by the ticket's Deep Dive Analysis (org), Deep Dive from code and Incident progress
 * sections: one section announces that the ticket's incident progress changed, the others reload.
 */
const EVENT = 'concierge:incident-progress';

export function announceIncidentProgress(ticketId: string) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: ticketId }));
}

export function useIncidentProgressChanged(ticketId: string, onChange: () => void) {
  useEffect(() => {
    const h = (e: Event) => { if ((e as CustomEvent<string>).detail === ticketId) onChange(); };
    window.addEventListener(EVENT, h);
    return () => window.removeEventListener(EVENT, h);
  }, [ticketId, onChange]);
}

/** The message an edge function error carries, read from its JSON body when there is one. */
export async function functionError(err: unknown, fallback: string): Promise<string> {
  let msg = (err as Error | null)?.message ?? fallback;
  const ctx = (err as { context?: Response } | null)?.context;
  if (ctx && typeof ctx.json === 'function') {
    try { const j = await ctx.json(); if (j?.error) msg = j.error; } catch { /* keep msg */ }
  }
  return msg;
}

/** Start a Deep Dive Analysis of the client's org with the login saved for the ticket's account. */
export async function runOrgAnalysisWithSavedLogin(ticketId: string, extraContext: string): Promise<string> {
  const { data, error } = await supabase.functions.invoke<{ ok: boolean; runId?: string; error?: string }>(
    'concierge-org-deep-dive', { body: { action: 'start', ticketId, useSaved: true, extraContext: extraContext.slice(0, 8000) || undefined } });
  if (error || !data?.ok || !data.runId) {
    const msg = data?.error ?? await functionError(error, 'Could not start the org analysis');
    throw new Error(`Could not run the org analysis: ${msg}. It uses the org login saved for this account: save it in Deep Dive Analysis.`);
  }
  return data.runId;
}

/** Ask the cockpit to email whoever the deep dive now waits for (sent once per state). */
export function notifyDive(diveId: string) {
  void supabase.functions.invoke('code-dive-notify', { body: { dive_id: diveId } });
}
