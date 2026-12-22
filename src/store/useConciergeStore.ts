/**
 * Concierge tickets store — native ticketing (Microsoft Graph inbound).
 *
 * Source of truth: Supabase `tickets` + `ticket_messages` + `ticket_time_entries`.
 * Emails delivered to the desk mailbox flow through the `desk-inbound` edge
 * function, which upserts into these tables. Manual tickets and the drawer
 * write through this store directly.
 *
 * The store still exposes `refreshFromZoho()` — kept for the legacy Refresh
 * button while Zoho Desk sync is being ripped out. New code should not call it.
 */
import { create } from 'zustand';
import { supabase } from '../lib/supabase';
import { isTicketClosed } from '../lib/ticketStatus';

/** Client-side upload ceiling, matching what a ticket could receive by email:
 *  Exchange Online caps an inbound message at 25 MB, so a bigger file could
 *  never have arrived through desk-inbound either. Same kind of guard as the
 *  timesheet-document uploader, which stops at 15 MB. */
const MB = 1024 * 1024;
export const MAX_ATTACHMENT_MB = 25;
export const MAX_ATTACHMENT_BYTES = MAX_ATTACHMENT_MB * MB;

const nanoid = (len = 21): string => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  for (let i = 0; i < len; i++) out += alphabet[buf[i] % alphabet.length];
  return out;
};

export type TicketType = 'incident' | 'change' | 'bug';
export const TICKET_TYPE_LABEL: Record<TicketType, string> = { incident: 'Incident', change: 'Change', bug: 'Bug' };
/** French labels for the partner (FDF) login. Written directly so the DOM translator, which maps the
 *  "Change" button to "Modifier", never touches them. */
export const TICKET_TYPE_LABEL_FR: Record<TicketType, string> = { incident: 'Incident', change: 'Changement', bug: 'Bug' };

export interface ConciergeTicket {
  id: string;
  ticketNumber: string;
  subject: string;
  /** Open / On Hold / Escalated / Resolved / Closed */
  status: string;
  priority: string | null;
  account: string;
  accountId: string | null;
  channel: string;
  createdTime: string;
  dueDate: string | null;
  webUrl: string;
  threadCount: number;
  commentCount: number;
  // native ticketing fields
  assigneeEmail: string | null;
  description: string | null;
  resolution: string | null;
  /** Resolved Date — stamped automatically when the status enters Resolved or
   *  Closed, cleared when it leaves. Null on tickets resolved before it was
   *  stamped; rendered as an em-dash rather than guessed at. */
  resolvedAt: string | null;
  hoursLogged: number;
  /** Planned/estimate value set by admins — distinct from logged hours. */
  estimatedHours: number | null;
  /** YYYY-MM this ticket is billed in. Null = bill in the month it was raised.
   *  Lets work raised in August be invoiced in September. */
  billingMonth: string | null;
  /** incident / change / bug (migration 067). Null = not classified yet. */
  ticketType: TicketType | null;
  source: 'email' | 'manual' | 'api' | 'zoho_desk_legacy';
  senderEmail: string | null;
  senderName: string | null;
  graphMessageId: string | null;
  graphConversationId: string | null;
}

export interface ConciergeTicketMessage {
  id: string;
  ticketId: string;
  direction: 'inbound' | 'outbound' | 'internal_note' | 'system';
  fromEmail: string | null;
  fromName: string | null;
  toEmails: string[];
  ccEmails: string[];
  subject: string | null;
  bodyText: string | null;
  bodyHtml: string | null;
  receivedAt: string;
  createdBy: string | null;
}

export interface ConciergeAttachment {
  id: string;
  ticketId: string;
  messageId: string | null;
  fileName: string;
  contentType: string | null;
  sizeBytes: number | null;
  storagePath: string;
  /** True for images the HTML body references as `src="cid:<contentId>"`. */
  isInline: boolean;
  /** Graph's contentId, without angle brackets. Matches the body's `cid:`. */
  contentId: string | null;
  createdAt: string;
}

export interface ConciergeTimeEntry {
  id: string;
  ticketId: string;
  userEmail: string;
  hours: number;
  notes: string | null;
  loggedAt: string;
}

export interface GraphSubscription {
  id: string;
  resource: string;
  expiresAt: string;
  active: boolean;
  lastRenewedAt: string | null;
}

interface ConciergeState {
  tickets: ConciergeTicket[];
  messagesByTicket: Record<string, ConciergeTicketMessage[]>;
  timeEntriesByTicket: Record<string, ConciergeTimeEntry[]>;
  attachmentsByTicket: Record<string, ConciergeAttachment[]>;
  graphSubscriptions: GraphSubscription[];
  graphConfigured: boolean | null; // null = unknown, true/false after status check
  lastSynced: string | null;
  lastSyncOk: boolean;
  lastSyncError: string | null;
  refreshing: boolean;
  loading: boolean;

  loadFromSupabase: () => Promise<void>;
  loadMessages: (ticketId: string) => Promise<void>;
  loadTimeEntries: (ticketId: string) => Promise<void>;
  loadAttachments: (ticketId: string) => Promise<void>;
  /** Every time entry logged in one calendar month (YYYY-MM), across all
   *  tickets. Returned rather than cached: the only consumer is the EOM hours
   *  report, which re-reads whenever the month changes. */
  loadTimeEntriesForMonth: (month: string) => Promise<{ entries: ConciergeTimeEntry[]; error: string | null }>;
  /** Short-lived signed URL for one stored object. */
  attachmentDownloadUrl: (storagePath: string) => Promise<string | null>;
  /** Signed URLs for many objects at once, keyed by storage path. Used to
   *  resolve a body's inline `cid:` images in a single round-trip. */
  attachmentSignedUrls: (storagePaths: string[]) => Promise<Record<string, string>>;
  /** Attach one file to an existing ticket: bytes into the private
   *  ticket-attachments bucket, then a `ticket_attachments` row. The ticket
   *  must already exist (the row's FK points at it). Needs migration 045 for
   *  the bucket's INSERT policy, without which every upload 403s. */
  uploadAttachment: (ticketId: string, file: File) => Promise<{ ok: boolean; message?: string; id?: string }>;
  checkGraphSubscription: () => Promise<{ ok: boolean; configured: boolean; message?: string }>;
  setupGraphSubscription: (mailbox?: string) => Promise<{ ok: boolean; message?: string }>;
  renewGraphSubscription: (id: string) => Promise<{ ok: boolean; message?: string }>;
  createTicket: (input: {
    subject: string;
    description?: string;
    priority?: string;
    account?: string | null;
    accountId?: string | null;
    assigneeEmail?: string | null;
    senderEmail?: string | null;
    senderName?: string | null;
    estimatedHours?: number | null;
    ticketType?: TicketType | null;
    billingMonth?: string | null;
  }) => Promise<{ ok: boolean; id?: string; message?: string }>;
  updateTicket: (id: string, patch: Partial<Pick<ConciergeTicket,
    'assigneeEmail' | 'priority' | 'status' | 'account' | 'accountId' | 'dueDate' | 'subject' | 'description' | 'resolution' | 'estimatedHours' | 'billingMonth' | 'ticketType'
  >>) => Promise<void>;
  addInternalNote: (ticketId: string, body: string, author: string) => Promise<void>;
  logHours: (ticketId: string, hours: number, notes: string, userEmail: string) => Promise<void>;
  resolveTicket: (id: string, resolution: string) => Promise<void>;
  reopenTicket: (id: string) => Promise<void>;
  deleteTicket: (id: string) => Promise<void>;
  /** Bulk delete. One batched statement rather than N round-trips, and the
   *  local list is only pruned once the rows are actually gone. */
  deleteTickets: (ids: string[]) => Promise<void>;

  refreshFromZoho: () => Promise<{ ok: boolean; message?: string; count?: number }>;
  setTickets: (tickets: ConciergeTicket[]) => void;
}

/** True when a Postgres error is "column <name> does not exist" — i.e. the
 * migration that adds it hasn't been run on the live DB yet. Writes retry
 * without the field so ticket create/update keeps working pre-migration.
 * `estimated_hours` comes from migration 026, `billing_month` from 032. */
function isMissingColumn(message: string, column: string): boolean {
  return new RegExp(column, 'i').test(message) && /column|schema/i.test(message);
}

/** Columns a not-yet-migrated database may reject. */
const OPTIONAL_TICKET_COLUMNS = ['billing_month', 'estimated_hours', 'ticket_type'] as const;

/**
 * Run a ticket write, dropping any optional column the database says it does
 * not have and retrying. Returns the columns that were dropped so the caller
 * does not claim they persisted.
 */
async function writeTicketRow(
  row: Record<string, unknown>,
  // PromiseLike, not Promise: a PostgrestFilterBuilder is a thenable and is
  // only turned into a real promise by awaiting it.
  run: (row: Record<string, unknown>) => PromiseLike<{ error: { message: string } | null }>,
): Promise<{ error: { message: string } | null; dropped: string[] }> {
  const dropped: string[] = [];
  let { error } = await run(row);
  // At most one retry per optional column — a genuine failure still surfaces.
  for (const column of OPTIONAL_TICKET_COLUMNS) {
    if (!error) break;
    if (!(column in row) || !isMissingColumn(error.message, column)) continue;
    console.warn(`[concierge] tickets.${column} missing (run the migration that adds it); retrying without it`);
    delete row[column];
    dropped.push(column);
    ({ error } = await run(row));
  }
  return { error, dropped };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowToTicket(row: any): ConciergeTicket {
  return {
    id: row.id,
    ticketNumber: row.ticket_number ?? '',
    subject: row.subject ?? '',
    status: row.status ?? 'Open',
    priority: row.priority ?? null,
    account: row.account ?? '',
    accountId: row.account_id ?? null,
    channel: row.channel ?? '',
    createdTime: row.created_time ?? row.created_at ?? '',
    dueDate: row.due_date ?? null,
    webUrl: row.web_url ?? '',
    threadCount: row.thread_count ?? 0,
    commentCount: row.comment_count ?? 0,
    assigneeEmail: row.assignee_email ?? null,
    description: row.description ?? null,
    resolution: row.resolution ?? null,
    resolvedAt: row.resolved_at ?? null,
    hoursLogged: Number(row.hours_logged ?? 0),
    estimatedHours: row.estimated_hours == null ? null : Number(row.estimated_hours),
    billingMonth: row.billing_month ?? null,
    ticketType: (['incident', 'change', 'bug'].includes(row.ticket_type) ? row.ticket_type : null) as TicketType | null,
    source: (row.source ?? 'zoho_desk_legacy') as ConciergeTicket['source'],
    senderEmail: row.sender_email ?? null,
    senderName: row.sender_name ?? null,
    graphMessageId: row.graph_message_id ?? null,
    graphConversationId: row.graph_conversation_id ?? null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowToMessage(row: any): ConciergeTicketMessage {
  return {
    id: row.id,
    ticketId: row.ticket_id,
    direction: row.direction,
    fromEmail: row.from_email ?? null,
    fromName: row.from_name ?? null,
    toEmails: row.to_emails ?? [],
    ccEmails: row.cc_emails ?? [],
    subject: row.subject ?? null,
    bodyText: row.body_text ?? null,
    bodyHtml: row.body_html ?? null,
    receivedAt: row.received_at ?? row.created_at ?? '',
    createdBy: row.created_by ?? null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowToAttachment(row: any): ConciergeAttachment {
  return {
    id: row.id,
    ticketId: row.ticket_id,
    messageId: row.message_id ?? null,
    fileName: row.file_name ?? 'file',
    contentType: row.content_type ?? null,
    sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes),
    storagePath: row.storage_path,
    isInline: row.is_inline === true,
    contentId: row.content_id ?? null,
    createdAt: row.created_at ?? '',
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowToTimeEntry(row: any): ConciergeTimeEntry {
  return {
    id: row.id,
    ticketId: row.ticket_id,
    userEmail: row.user_email,
    hours: Number(row.hours),
    notes: row.notes ?? null,
    loggedAt: row.logged_at ?? row.created_at ?? '',
  };
}

export const useConciergeStore = create<ConciergeState>((set, get) => ({
  tickets: [],
  messagesByTicket: {},
  timeEntriesByTicket: {},
  attachmentsByTicket: {},
  graphSubscriptions: [],
  graphConfigured: null,
  lastSynced: null,
  lastSyncOk: true,
  lastSyncError: null,
  refreshing: false,
  loading: false,

  loadFromSupabase: async () => {
    set({ loading: true });
    try {
      const [{ data: rows, error: e1 }, { data: syncRow, error: e2 }] = await Promise.all([
        supabase.from('tickets').select('*').order('created_time', { ascending: false }),
        supabase.from('sync_status').select('*').eq('source', 'zoho_desk_tickets').maybeSingle(),
      ]);
      if (e2 && e2.code !== 'PGRST116') console.warn('[concierge] load sync_status failed:', e2.message);
      if (e1) {
        // Bail out WITHOUT touching `tickets`. `rows` is null on error, so the
        // old code overwrote the list with [] on any transient failure — which
        // emptied the table, unmounted the open ticket drawer, and lost the
        // unsaved note/hours/resolution drafts held in its local state. The
        // 30s poll made one expired JWT enough to do it. Now the list simply
        // goes stale and lastSyncError says so.
        console.warn('[concierge] load tickets failed:', e1.message);
        set({ lastSyncOk: false, lastSyncError: e1.message });
        return;
      }
      set({
        tickets: (rows ?? []).map(rowToTicket),
        lastSynced: syncRow?.last_synced_at ?? null,
        lastSyncOk: syncRow?.last_ok ?? true,
        lastSyncError: syncRow?.last_error ?? null,
      });
    } finally {
      set({ loading: false });
    }
  },

  loadMessages: async (ticketId) => {
    const { data, error } = await supabase.from('ticket_messages').select('*')
      .eq('ticket_id', ticketId).order('received_at', { ascending: true });
    if (error) { console.warn('[concierge] loadMessages:', error.message); return; }
    set((s) => ({ messagesByTicket: { ...s.messagesByTicket, [ticketId]: (data ?? []).map(rowToMessage) } }));
  },

  loadTimeEntries: async (ticketId) => {
    const { data, error } = await supabase.from('ticket_time_entries').select('*')
      .eq('ticket_id', ticketId).order('logged_at', { ascending: false });
    if (error) { console.warn('[concierge] loadTimeEntries:', error.message); return; }
    set((s) => ({ timeEntriesByTicket: { ...s.timeEntriesByTicket, [ticketId]: (data ?? []).map(rowToTimeEntry) } }));
  },

  loadAttachments: async (ticketId) => {
    const { data, error } = await supabase.from('ticket_attachments').select('*')
      .eq('ticket_id', ticketId).order('created_at', { ascending: true });
    // The table only exists once migration 029 has been run on the live DB, so
    // a failure here must stay non-fatal: the rest of the drawer still works.
    if (error) { console.warn('[concierge] loadAttachments:', error.message); return; }
    set((s) => ({ attachmentsByTicket: { ...s.attachmentsByTicket, [ticketId]: (data ?? []).map(rowToAttachment) } }));
  },

  loadTimeEntriesForMonth: async (month) => {
    const m = /^(\d{4})-(\d{2})$/.exec(month);
    if (!m) return { entries: [], error: `invalid month "${month}"` };
    // Month bounds are the browser's local calendar month; logged_at is a
    // timestamptz, so the cut-off follows whoever runs the report.
    const start = new Date(Number(m[1]), Number(m[2]) - 1, 1);
    const end = new Date(Number(m[1]), Number(m[2]), 1);
    const { data, error } = await supabase.from('ticket_time_entries').select('*')
      .gte('logged_at', start.toISOString())
      .lt('logged_at', end.toISOString())
      .order('logged_at', { ascending: true });
    if (error) { console.warn('[concierge] loadTimeEntriesForMonth:', error.message); return { entries: [], error: error.message }; }
    return { entries: (data ?? []).map(rowToTimeEntry), error: null };
  },

  attachmentDownloadUrl: async (storagePath) => {
    const { data, error } = await supabase.storage.from('ticket-attachments')
      .createSignedUrl(storagePath, 60 * 60); // 1h
    if (error || !data?.signedUrl) { console.warn('[concierge] signedUrl:', error?.message); return null; }
    return data.signedUrl;
  },

  attachmentSignedUrls: async (storagePaths) => {
    const paths = Array.from(new Set(storagePaths.filter(Boolean)));
    if (paths.length === 0) return {};
    const { data, error } = await supabase.storage.from('ticket-attachments')
      .createSignedUrls(paths, 60 * 60);
    if (error) { console.warn('[concierge] signedUrls:', error.message); return {}; }
    const out: Record<string, string> = {};
    for (const row of (data ?? [])) {
      if (row.path && row.signedUrl) out[row.path] = row.signedUrl;
    }
    return out;
  },

  uploadAttachment: async (ticketId, file) => {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      return { ok: false, message: `${file.name} is ${(file.size / MB).toFixed(1)} MB (limit ${MAX_ATTACHMENT_MB} MB).` };
    }
    const attId = nanoid();
    /* Same id scheme, filename sanitiser and path shape as desk-inbound, so a
     * file added here is indistinguishable from an email-ingested one to
     * everything downstream (see supabase/functions/desk-inbound/index.ts). */
    const safeName = (file.name || 'file').replace(/[^A-Za-z0-9._-]/g, '_');
    const storagePath = `${ticketId}/${attId}-${safeName}`;
    const { error: upErr } = await supabase.storage.from('ticket-attachments')
      .upload(storagePath, file, { contentType: file.type || 'application/octet-stream', upsert: false });
    if (upErr) {
      console.warn('[concierge] uploadAttachment upload:', upErr.message);
      return { ok: false, message: `Upload failed for ${file.name}: ${upErr.message}` };
    }
    const { error: rowErr } = await supabase.from('ticket_attachments').insert({
      id: attId,
      ticket_id: ticketId,
      message_id: null,
      file_name: file.name || 'file',
      content_type: file.type || null,
      size_bytes: file.size,
      storage_path: storagePath,
      graph_attachment_id: null,
      is_inline: false,
    });
    if (rowErr) {
      /* Don't leave bytes nothing points at. Best effort only: the bucket has
       * no DELETE policy for authenticated users (see migration 045), so this
       * may well fail — the insert error is what the caller has to surface. */
      const { error: rmErr } = await supabase.storage.from('ticket-attachments').remove([storagePath]);
      if (rmErr) console.warn('[concierge] uploadAttachment orphan cleanup:', rmErr.message);
      console.warn('[concierge] uploadAttachment row:', rowErr.message);
      return { ok: false, message: `Could not record ${file.name}: ${rowErr.message}` };
    }
    await get().loadAttachments(ticketId);
    return { ok: true, id: attId };
  },

  checkGraphSubscription: async () => {
    try {
      const { data, error } = await supabase.functions.invoke<{
        ok?: boolean; subscriptions?: unknown[]; message?: string; error?: string;
      }>('desk-graph-setup', { body: { action: 'status' } });
      if (error) return { ok: false, configured: false, message: error.message };
      if (data?.ok === false) {
        set({ graphConfigured: false });
        return { ok: false, configured: false, message: data.message || data.error };
      }
      const subs = (data?.subscriptions ?? []) as GraphSubscription[];
      set({ graphSubscriptions: subs, graphConfigured: true });
      return { ok: true, configured: true };
    } catch (err) {
      return { ok: false, configured: false, message: err instanceof Error ? err.message : String(err) };
    }
  },

  setupGraphSubscription: async (mailbox) => {
    const { data, error } = await supabase.functions.invoke<{ ok?: boolean; error?: string; message?: string }>(
      'desk-graph-setup', { body: { action: 'create', mailbox } });
    if (error) return { ok: false, message: error.message };
    if (data?.ok === false) return { ok: false, message: data.error || data.message };
    await get().checkGraphSubscription();
    return { ok: true };
  },

  renewGraphSubscription: async (id) => {
    const { data, error } = await supabase.functions.invoke<{ ok?: boolean; error?: string }>(
      'desk-graph-setup', { body: { action: 'renew', id } });
    if (error) return { ok: false, message: error.message };
    if (data?.ok === false) return { ok: false, message: data.error };
    await get().checkGraphSubscription();
    return { ok: true };
  },

  createTicket: async (input) => {
    const { data: recent } = await supabase.from('tickets').select('ticket_number')
      .order('created_at', { ascending: false }).limit(50);
    let nextNumber = 1;
    for (const r of (recent || [])) {
      const n = parseInt(r.ticket_number, 10);
      if (Number.isFinite(n) && n >= nextNumber) nextNumber = n + 1;
    }
    const id = nanoid();
    const nowIso = new Date().toISOString();
    const row: Record<string, unknown> = {
      id,
      ticket_number: String(nextNumber),
      subject: input.subject,
      description: input.description ?? null,
      status: 'Open',
      priority: input.priority ?? 'medium',
      account: input.account ?? null,
      account_id: input.accountId ?? null,
      assignee_email: input.assigneeEmail ?? null,
      sender_email: input.senderEmail ?? null,
      sender_name: input.senderName ?? null,
      source: 'manual',
      created_time: nowIso,
      last_synced_at: nowIso,
    };
    // Only send the optional columns when the user actually set one, so inserts
    // keep working on a live DB where migration 026/032 hasn't been applied.
    if (input.estimatedHours != null) row.estimated_hours = input.estimatedHours;
    if (input.billingMonth) row.billing_month = input.billingMonth;
    if (input.ticketType) row.ticket_type = input.ticketType;
    const { error } = await writeTicketRow(row, (r) => supabase.from('tickets').insert(r));
    if (error) return { ok: false, message: error.message };
    await get().loadFromSupabase();
    return { ok: true, id };
  },

  updateTicket: async (id, patch) => {
    const nowIso = new Date().toISOString();
    const row: Record<string, unknown> = { updated_at: nowIso };
    if ('assigneeEmail' in patch) row.assignee_email = patch.assigneeEmail;
    if ('priority' in patch) row.priority = patch.priority;
    if ('status' in patch) row.status = patch.status;
    if ('account' in patch) row.account = patch.account;
    if ('accountId' in patch) row.account_id = patch.accountId;
    if ('dueDate' in patch) row.due_date = patch.dueDate;
    if ('subject' in patch) row.subject = patch.subject;
    if ('description' in patch) row.description = patch.description;
    if ('resolution' in patch) row.resolution = patch.resolution;
    if ('estimatedHours' in patch) row.estimated_hours = patch.estimatedHours;
    if ('billingMonth' in patch) row.billing_month = patch.billingMonth;
    if ('ticketType' in patch) row.ticket_type = patch.ticketType;

    /* Resolved Date follows the transition, not the save: entering the closed
     * bucket (Resolved/Closed) stamps when, leaving it clears the stamp so the
     * next resolution gets a fresh one. A ticket already closed and saved again
     * keeps the date it has — including a legacy null, which stays blank rather
     * than being back-dated to today. */
    let stampedResolvedAt: string | null | undefined;
    if ('status' in patch) {
      const wasClosed = isTicketClosed(get().tickets.find((t) => t.id === id)?.status);
      const nowClosed = isTicketClosed(patch.status);
      if (nowClosed && !wasClosed) stampedResolvedAt = nowIso;
      else if (wasClosed && !nowClosed) stampedResolvedAt = null;
      if (stampedResolvedAt !== undefined) row.resolved_at = stampedResolvedAt;
    }

    const { error, dropped } = await writeTicketRow(
      row, (r) => Object.keys(r).length <= 1
        ? Promise.resolve({ error: null })          // nothing left but updated_at
        : supabase.from('tickets').update(r).eq('id', id),
    );
    if (error) { console.warn('[concierge] updateTicket:', error.message); return; }

    // Don't pretend a dropped column persisted.
    const applied: Partial<ConciergeTicket> = { ...patch };
    if (stampedResolvedAt !== undefined) applied.resolvedAt = stampedResolvedAt;
    if (dropped.includes('estimated_hours')) delete applied.estimatedHours;
    if (dropped.includes('billing_month')) delete applied.billingMonth;
    if (dropped.includes('ticket_type')) delete applied.ticketType;
    set((s) => ({
      tickets: s.tickets.map((t) => t.id === id ? { ...t, ...applied } as ConciergeTicket : t),
    }));
  },

  addInternalNote: async (ticketId, body, author) => {
    const nowIso = new Date().toISOString();
    const id = nanoid();
    const { error } = await supabase.from('ticket_messages').insert({
      id, ticket_id: ticketId, direction: 'internal_note',
      from_email: author, from_name: author, body_text: body, received_at: nowIso, created_by: author,
    });
    if (error) { console.warn('[concierge] addInternalNote:', error.message); return; }
    await get().loadMessages(ticketId);
  },

  logHours: async (ticketId, hours, notes, userEmail) => {
    const id = nanoid();
    const { error } = await supabase.from('ticket_time_entries').insert({
      id, ticket_id: ticketId, user_email: userEmail, hours, notes: notes || null,
      logged_at: new Date().toISOString(),
    });
    if (error) { console.warn('[concierge] logHours:', error.message); return; }
    // Trigger will recompute tickets.hours_logged; reload the ticket + entries
    await Promise.all([get().loadTimeEntries(ticketId), get().loadFromSupabase()]);
  },

  resolveTicket: async (id, resolution) => {
    const nowIso = new Date().toISOString();
    const { error } = await supabase.from('tickets').update({
      status: 'Resolved', resolution, resolved_at: nowIso, updated_at: nowIso,
    }).eq('id', id);
    if (error) { console.warn('[concierge] resolveTicket:', error.message); return; }
    set((s) => ({
      tickets: s.tickets.map((t) => t.id === id ? { ...t, status: 'Resolved', resolution, resolvedAt: nowIso } : t),
    }));
  },

  reopenTicket: async (id) => {
    const { error } = await supabase.from('tickets').update({
      status: 'Open', resolution: null, resolved_at: null, updated_at: new Date().toISOString(),
    }).eq('id', id);
    if (error) { console.warn('[concierge] reopenTicket:', error.message); return; }
    set((s) => ({
      tickets: s.tickets.map((t) => t.id === id ? { ...t, status: 'Open', resolution: null, resolvedAt: null } : t),
    }));
  },

  deleteTicket: async (id) => {
    await get().deleteTickets([id]);
  },

  deleteTickets: async (ids) => {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return;

    // ticket_messages, ticket_time_entries and ticket_attachments all declare
    // ON DELETE CASCADE, so those rows go on their own — the old hand-rolled
    // cascade here also named two tables that do not exist, and swallowed the
    // errors. The stored attachment FILES are the part nothing cleans up, so
    // collect and remove them first. Best-effort: an orphaned object in the
    // bucket must not block deleting the ticket.
    const { data: attachments, error: aErr } = await supabase
      .from('ticket_attachments').select('storage_path').in('ticket_id', unique);
    if (aErr) {
      console.warn('[concierge] deleteTickets attachments lookup:', aErr.message);
    } else {
      const paths = (attachments ?? [])
        .map((a: { storage_path?: string | null }) => a.storage_path)
        .filter((p): p is string => Boolean(p));
      if (paths.length > 0) {
        const { error: sErr } = await supabase.storage.from('ticket-attachments').remove(paths);
        if (sErr) console.warn('[concierge] deleteTickets storage:', sErr.message);
      }
    }

    const { error } = await supabase.from('tickets').delete().in('id', unique);
    // Thrown, not swallowed: the caller reports the failure and keeps the rows
    // on screen rather than letting the list disagree with the database.
    if (error) { console.warn('[concierge] deleteTickets:', error.message); throw new Error(error.message); }
    const gone = new Set(unique);
    set((s) => ({ tickets: s.tickets.filter((t) => !gone.has(t.id)) }));
  },

  refreshFromZoho: async () => {
    set({ refreshing: true });
    try {
      const { data, error } = await supabase.functions.invoke<{
        ok?: boolean; error?: string; message?: string; count?: number;
      }>('zoho-desk-sync', { body: {} });
      await get().loadFromSupabase();
      if (error) return { ok: false, message: error.message };
      if (data?.ok === false) return { ok: false, message: data.error || data.message || 'Refresh returned no data' };
      return { ok: true, count: data?.count };
    } finally {
      set({ refreshing: false });
    }
  },

  setTickets: (tickets) => set({ tickets, lastSynced: new Date().toISOString() }),
}));
