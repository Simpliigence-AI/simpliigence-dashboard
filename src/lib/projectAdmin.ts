/**
 * Data access for a project's Admin and Milestones tabs (migration 072).
 *
 * Admin: who the PM and BA are, and each person's connections — their
 * Outlook mailbox (read automatically once they are named; migration 073)
 * and their own notetaker (Granola API key or a Read AI webhook).
 *
 * Milestones: the project's checklist and the sign-off evidence found in
 * email, Slack, Teams and meeting notes.
 */
import { supabase } from './supabase';

/* ── Admin ────────────────────────────────────────────────────────────── */

export type MemberRole = 'pm' | 'ba';
export type NotetakerProvider = 'granola' | 'read_ai';

export interface Connection {
  email: string;
  outlookEnabled: boolean;
  outlookEnabledAt: string | null;
  outlookLastReadAt: string | null;
  outlookLastError: string | null;
  notetakerProvider: NotetakerProvider | null;
  notetakerStatus: 'none' | 'connected' | 'waiting' | 'error';
  notetakerKeyHint: string | null;
  notetakerConnectedAt: string | null;
  notetakerLastSyncAt: string | null;
  notetakerLastNoteAt: string | null;
  notetakerLastError: string | null;
  notetakerStats: { listed?: number; attached?: number; updated?: number; unmatched?: number; unmatchedExamples?: string[]; at?: string };
}

export interface ProjectMember {
  email: string;
  role: MemberRole;
  addedBy: string | null;
  connection: Connection | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toConnection = (r: any): Connection => ({
  email: r.email,
  outlookEnabled: !!r.outlook_enabled,
  outlookEnabledAt: r.outlook_enabled_at ?? null,
  outlookLastReadAt: r.outlook_last_read_at ?? null,
  outlookLastError: r.outlook_last_error ?? null,
  notetakerProvider: r.notetaker_provider ?? null,
  notetakerStatus: r.notetaker_status ?? 'none',
  notetakerKeyHint: r.notetaker_key_hint ?? null,
  notetakerConnectedAt: r.notetaker_connected_at ?? null,
  notetakerLastSyncAt: r.notetaker_last_sync_at ?? null,
  notetakerLastNoteAt: r.notetaker_last_note_at ?? null,
  notetakerLastError: r.notetaker_last_error ?? null,
  notetakerStats: r.notetaker_stats ?? {},
});

export async function loadMembers(projectId: string): Promise<ProjectMember[]> {
  const { data, error } = await supabase.from('delivery_project_members').select('email, role, added_by').eq('project_id', projectId).order('role', { ascending: false }).order('email');
  if (error) throw new Error(error.message);
  const rows = data ?? [];
  if (!rows.length) return [];
  const { data: conns, error: e2 } = await supabase.from('delivery_user_connections').select('*').in('email', rows.map((r) => r.email));
  if (e2) throw new Error(e2.message);
  const by = new Map((conns ?? []).map((c) => [c.email as string, toConnection(c)]));
  return rows.map((r) => ({ email: r.email, role: r.role as MemberRole, addedBy: r.added_by ?? null, connection: by.get(r.email) ?? null }));
}

export async function memberCount(projectId: string): Promise<number> {
  const { count } = await supabase.from('delivery_project_members').select('email', { count: 'exact', head: true }).eq('project_id', projectId);
  return count ?? 0;
}

export async function loadMyConnection(email: string): Promise<Connection | null> {
  const { data, error } = await supabase.from('delivery_user_connections').select('*').eq('email', email.toLowerCase()).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toConnection(data) : null;
}

export async function addMember(projectId: string, email: string, role: MemberRole, addedBy: string | null): Promise<void> {
  const e = email.trim().toLowerCase();
  if (!/^[^@\s]+@simpliigence\.com$/.test(e)) throw new Error('Pick a Simpliigence person from the list.');
  const { error } = await supabase.from('delivery_project_members').upsert({ project_id: projectId, email: e, role, added_by: addedBy }, { onConflict: 'project_id,email' });
  if (error) throw new Error(error.message.includes('row-level') ? 'You need Project Plans edit access to change the project team.' : error.message);
}

export async function removeMember(projectId: string, email: string): Promise<void> {
  const { error } = await supabase.from('delivery_project_members').delete().eq('project_id', projectId).eq('email', email);
  if (error) throw new Error(error.message);
}

async function notetaker<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('delivery-notetaker', { body });
  if (error) {
    // The function's own message is in the response body, not in error.message.
    let msg = error.message;
    try {
      const ctx = (error as { context?: Response }).context;
      const j = ctx ? await ctx.json() : null;
      if (j?.error) msg = j.error;
    } catch { /* keep the generic message */ }
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data as T;
}

export interface GranolaFirstSync { email: string; listed?: number; attached?: number; updated?: number; unmatched?: number; unmatchedExamples?: string[]; error?: string }
export const connectGranola = (apiKey: string) => notetaker<{ ok: true; first: GranolaFirstSync }>({ action: 'connect', provider: 'granola', apiKey });
export const connectReadAi = () => notetaker<{ ok: true; webhookUrl: string }>({ action: 'connect', provider: 'read_ai' });
export const disconnectNotetaker = () => notetaker<{ ok: true }>({ action: 'disconnect' });
export const syncMyNotetaker = () => notetaker<{ ok: true; people: GranolaFirstSync[] }>({ action: 'sync' });

/** Meeting notes a notetaker attached to this project (newest first). */
export async function loadNotetakerDocs(projectId: string): Promise<{ id: string; name: string; at: string | null; by: string | null; url: string | null }[]> {
  const { data, error } = await supabase.from('delivery_documents').select('id, name, modified_at, added_by, web_url')
    .eq('project_id', projectId).eq('source', 'notetaker').order('modified_at', { ascending: false }).limit(15);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({ id: r.id, name: r.name, at: r.modified_at ?? null, by: r.added_by ?? null, url: r.web_url ?? null }));
}

/* ── Milestones ───────────────────────────────────────────────────────── */

export type MilestoneStatus = 'pending' | 'signed_off' | 'done' | 'not_applicable';
export type EvidenceSource = 'email' | 'slack' | 'teams' | 'meeting' | 'manual';

export interface Milestone {
  id: string;
  projectId: string;
  key: string;
  name: string;
  sortOrder: number;
  needsSignoff: boolean;
  status: MilestoneStatus;
  targetDate: string | null;
  signedOffAt: string | null;
  signedOffBy: string | null;
  evidenceId: string | null;
  note: string | null;
}

export interface Evidence {
  id: string;
  milestoneId: string;
  source: EvidenceSource;
  title: string | null;
  from: string | null;
  fromEmail: string | null;
  at: string | null;
  url: string | null;
  quote: string | null;
  excerpt: string | null;
  signer: string | null;
  confidence: 'high' | 'medium' | 'low';
  state: 'suggested' | 'confirmed' | 'rejected';
  autoConfirmed: boolean;
  decidedBy: string | null;
  decidedAt: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toMilestone = (r: any): Milestone => ({
  id: r.id, projectId: r.project_id, key: r.key, name: r.name, sortOrder: r.sort_order, needsSignoff: !!r.needs_signoff,
  status: r.status, targetDate: r.target_date ?? null, signedOffAt: r.signed_off_at ?? null, signedOffBy: r.signed_off_by ?? null,
  evidenceId: r.evidence_id ?? null, note: r.note ?? null,
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toEvidence = (r: any): Evidence => ({
  id: r.id, milestoneId: r.milestone_id, source: r.source, title: r.source_title ?? null, from: r.source_from ?? null,
  fromEmail: r.source_from_email ?? null, at: r.source_at ?? null, url: r.source_url ?? null, quote: r.quote ?? null,
  excerpt: r.excerpt ?? null, signer: r.signer ?? null, confidence: r.confidence, state: r.state,
  autoConfirmed: !!r.auto_confirmed, decidedBy: r.decided_by ?? null, decidedAt: r.decided_at ?? null,
});

/** The checklist is created the first time the tab is opened. */
export async function loadMilestones(projectId: string): Promise<{ milestones: Milestone[]; evidence: Evidence[] }> {
  const ensure = await supabase.rpc('delivery_milestones_ensure', { p_project_id: projectId });
  if (ensure.error) throw new Error(ensure.error.message);
  const [m, e] = await Promise.all([
    supabase.from('delivery_milestones').select('*').eq('project_id', projectId).order('sort_order').order('created_at'),
    supabase.from('delivery_milestone_evidence').select('*').eq('project_id', projectId).neq('state', 'rejected').order('source_at', { ascending: false }),
  ]);
  if (m.error || e.error) throw new Error((m.error ?? e.error)!.message);
  return { milestones: (m.data ?? []).map(toMilestone), evidence: (e.data ?? []).map(toEvidence) };
}

/** Counts for the tab label, without creating the checklist. */
export async function milestoneCounts(projectId: string): Promise<{ done: number; total: number; suggested: number }> {
  const [m, e] = await Promise.all([
    supabase.from('delivery_milestones').select('status').eq('project_id', projectId),
    supabase.from('delivery_milestone_evidence').select('id', { count: 'exact', head: true }).eq('project_id', projectId).eq('state', 'suggested'),
  ]);
  const rows = (m.data ?? []).filter((r) => r.status !== 'not_applicable');
  return { done: rows.filter((r) => r.status === 'signed_off' || r.status === 'done').length, total: rows.length, suggested: e.count ?? 0 };
}

export async function decideEvidence(evidenceId: string, confirm: boolean): Promise<void> {
  const { error } = await supabase.rpc('delivery_milestone_evidence_decide', { p_evidence_id: evidenceId, p_confirm: confirm });
  if (error) throw new Error(error.message);
}

export async function markMilestone(id: string, status: MilestoneStatus, d: { signer?: string; at?: string; note?: string; url?: string } = {}): Promise<void> {
  const { error } = await supabase.rpc('delivery_milestone_mark', {
    p_milestone_id: id, p_status: status, p_signer: d.signer?.trim() || null, p_at: d.at || null, p_note: d.note?.trim() || null, p_url: d.url?.trim() || null,
  });
  if (error) throw new Error(error.message);
}

export async function updateMilestone(id: string, patch: { name?: string; targetDate?: string | null; needsSignoff?: boolean }): Promise<void> {
  const db: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.name !== undefined) db.name = patch.name.trim();
  if (patch.targetDate !== undefined) db.target_date = patch.targetDate || null;
  if (patch.needsSignoff !== undefined) db.needs_signoff = patch.needsSignoff;
  const { data, error } = await supabase.from('delivery_milestones').update(db).eq('id', id).select('id');
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error('Update refused — you may only have view access.');
}

export async function addMilestone(projectId: string, name: string, needsSignoff: boolean, sortOrder: number): Promise<void> {
  const clean = name.trim();
  if (!clean) throw new Error('Give the milestone a name.');
  const key = `custom_${Date.now().toString(36)}`;
  const { error } = await supabase.from('delivery_milestones').insert({ project_id: projectId, key, name: clean, needs_signoff: needsSignoff, sort_order: sortOrder });
  if (error) throw new Error(error.message.includes('row-level') ? 'You need Project Plans edit access to add a milestone.' : error.message);
}

export async function removeMilestone(id: string): Promise<void> {
  const { error } = await supabase.from('delivery_milestones').delete().eq('id', id);
  if (error) throw new Error(error.message);
}

export interface ScanResult { ok: boolean; mailboxes: number; scanned: number; matched: number; checked: number; remaining: number; found: number; confirmed: number; boxErrors: Record<string, string> }
/** Look back through the project's mailboxes for sign-offs already given. */
export async function scanForSignoffs(projectId: string, days = 180): Promise<ScanResult> {
  const { data, error } = await supabase.functions.invoke('delivery-extract', { body: { action: 'signoffs', projectId, days } });
  if (error) {
    let msg = error.message;
    try {
      const ctx = (error as { context?: Response }).context;
      const j = ctx ? await ctx.json() : null;
      if (j?.error) msg = j.error;
    } catch { /* keep */ }
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data as ScanResult;
}

export const EVIDENCE_LABEL: Record<EvidenceSource, string> = { email: 'Email', slack: 'Slack', teams: 'Teams', meeting: 'Meeting notes', manual: 'Recorded by hand' };

/* ── Check now ─────────────────────────────────────────────────────────── */

export interface CheckNowResult { suggested: number; documents: number; notes: number; failed: string[] }

/** Read project mail, attachments and the caller's own notetaker now, rather than waiting for Sunday's run. */
export async function checkSourcesNow(): Promise<CheckNowResult> {
  const call = async (fn: string, body: Record<string, unknown>) => {
    const { data, error } = await supabase.functions.invoke(fn, { body });
    if (error) throw new Error(error.message);
    if ((data as { error?: unknown } | null)?.error) throw new Error(String((data as { error?: unknown }).error));
    return (data ?? {}) as Record<string, unknown>;
  };
  const [issues, docs, notes] = await Promise.allSettled([
    call('delivery-extract', { action: 'run' }),
    call('delivery-mail-docs', { action: 'run' }),
    call('delivery-notetaker', { action: 'sync' }),
  ]);
  const failed: string[] = [];
  if (issues.status === 'rejected') failed.push('issues and sign-offs');
  if (docs.status === 'rejected') failed.push('emailed documents');
  if (notes.status === 'rejected') failed.push('meeting notes');
  if (failed.length === 3) throw new Error(issues.status === 'rejected' ? String((issues.reason as Error)?.message ?? issues.reason) : 'Nothing could be checked');
  const people = notes.status === 'fulfilled' ? ((notes.value.people ?? []) as Array<Record<string, unknown>>) : [];
  return {
    suggested: issues.status === 'fulfilled' ? Number(issues.value.suggested ?? 0) : 0,
    documents: docs.status === 'fulfilled' ? Number(docs.value.added ?? 0) : 0,
    notes: people.reduce((n, p) => n + Number(p.attached ?? p.added ?? 0), 0),
    failed,
  };
}
