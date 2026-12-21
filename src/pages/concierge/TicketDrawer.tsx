import { useEffect, useMemo, useRef, useState } from 'react';
import { useIsPartner } from '../../lib/partner';
import { Drawer } from '../../components/ui/Drawer';
import { Button } from '../../components/ui/Button';
import { Input, Select, Textarea } from '../../components/ui/Input';
import {
  MAX_ATTACHMENT_MB,
  useConciergeStore,
  TICKET_TYPE_LABEL, TICKET_TYPE_LABEL_FR,
  type TicketType,
  type ConciergeAttachment,
  type ConciergeTicket,
  type ConciergeTicketMessage,
  type ConciergeTimeEntry,
} from '../../store/useConciergeStore';

const TYPE_OPTIONS = (Object.keys(TICKET_TYPE_LABEL) as TicketType[]).map((k) => ({ value: k, label: TICKET_TYPE_LABEL[k] }));
const TYPE_OPTIONS_FR = (Object.keys(TICKET_TYPE_LABEL_FR) as TicketType[]).map((k) => ({ value: k, label: TICKET_TYPE_LABEL_FR[k] }));
import { useAuthStore } from '../../store/useAuthStore';
import { resolveTicketAccount, useTicketAccountOptions, ticketAccountValue } from '../../lib/ticketAccountOptions';
import { EmailBody } from './EmailBody';
import { IncidentAnalysisPanel } from './IncidentAnalysisPanel';
import { FixReviewPanel } from './FixReviewPanel';
import { ReviewChecklistPanel } from './ReviewChecklistPanel';
import { OrgDeepDivePanel } from './OrgDeepDivePanel';
import { CodeDeepDivePanel } from './CodeDeepDivePanel';
import { TicketSection } from './TicketSection';
import { AuditTrail } from './AuditTrail';
import { setAllSections, openSection } from './sectionControls';
import { IncidentProgress } from './IncidentProgress';
import { TicketGuide } from './TicketGuide';
import { TicketBrief } from './TicketBrief';
import { guideKind, isInternalAccount, useTicketProgress } from './ticketProgress';
import { Clock, Mail, StickyNote, Check, RotateCcw, Trash2, Loader2, Paperclip, Download, UploadCloud, SlidersHorizontal, FileText, CheckCircle2, MessagesSquare, History } from 'lucide-react';

interface Props {
  ticket: ConciergeTicket;
  onClose: () => void;
}

function fmt(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function fmtSize(bytes: number | null): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/* Stable empty arrays. Selectors below fall back to these rather than a fresh
 * `[]`, so an unloaded ticket does not hand a new reference to every effect. */
const NO_MESSAGES: ConciergeTicketMessage[] = [];
const NO_ENTRIES: ConciergeTimeEntry[] = [];
const NO_ATTACHMENTS: ConciergeAttachment[] = [];

export function TicketDrawer({ ticket, onClose }: Props) {
  const hideCommercials = useIsPartner();
  /* Per-action / per-slice selectors, NOT `useConciergeStore()`.
   * Subscribing to the whole store handed this component a new state object
   * after every `set()` anywhere in the store; with `store` in the effect's
   * dependency list below, and `loadMessages` itself calling `set()`, that was
   * a fetch loop for as long as the drawer stayed open. Action identities are
   * created once, so these deps are stable. */
  const loadMessages = useConciergeStore((s) => s.loadMessages);
  const loadTimeEntries = useConciergeStore((s) => s.loadTimeEntries);
  const loadAttachments = useConciergeStore((s) => s.loadAttachments);
  const updateTicket = useConciergeStore((s) => s.updateTicket);
  const logHours = useConciergeStore((s) => s.logHours);
  const addInternalNote = useConciergeStore((s) => s.addInternalNote);
  const resolveTicket = useConciergeStore((s) => s.resolveTicket);
  const reopenTicket = useConciergeStore((s) => s.reopenTicket);
  const deleteTicket = useConciergeStore((s) => s.deleteTicket);
  const attachmentDownloadUrl = useConciergeStore((s) => s.attachmentDownloadUrl);
  const uploadAttachment = useConciergeStore((s) => s.uploadAttachment);

  /* Account Management accounts merged with the non-dormant Concierge
   * accounts. Only the former have ids valid for tickets_account_id_fkey, so
   * a Concierge-only pick is stored by name with a null account_id — see
   * src/lib/ticketAccountOptions.ts. */
  const { options: accountOptions, accountNameById } =
    useTicketAccountOptions(ticket.account, ticket.accountId);
  const directory = useAuthStore((s) => s.directory);
  const currentUser = useAuthStore((s) => s.currentUser);
  const users = Object.values(directory).sort((a, b) =>
    (a.fullName || a.email).localeCompare(b.fullName || b.email));

  const [notesDraft, setNotesDraft] = useState('');
  // Informational fields admins fill in on any ticket; committed on blur.
  const [estHoursDraft, setEstHoursDraft] = useState(
    ticket.estimatedHours == null ? '' : String(ticket.estimatedHours));
  const [resolutionEdit, setResolutionEdit] = useState(ticket.resolution ?? '');
  /* Blank shows the placeholder "same month it was raised"; committed on change
   * because a month input has no useful intermediate state. */
  const [billingMonthDraft, setBillingMonthDraft] = useState(ticket.billingMonth ?? '');
  const [hoursInput, setHoursInput] = useState('');
  const [hoursNotes, setHoursNotes] = useState('');
  const [resolutionDraft, setResolutionDraft] = useState('');
  const [showResolve, setShowResolve] = useState(false);
  const [busy, setBusy] = useState<'note' | 'hours' | 'resolve' | 'delete' | null>(null);
  const [uploading, setUploading] = useState(false);
  const [acceptedVersion, setAcceptedVersion] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const attachInput = useRef<HTMLInputElement>(null);

  const messages = useConciergeStore((s) => s.messagesByTicket[ticket.id]) ?? NO_MESSAGES;
  const entries = useConciergeStore((s) => s.timeEntriesByTicket[ticket.id]) ?? NO_ENTRIES;
  const attachments = useConciergeStore((s) => s.attachmentsByTicket[ticket.id]) ?? NO_ATTACHMENTS;

  useEffect(() => {
    void loadMessages(ticket.id);
    void loadTimeEntries(ticket.id);
    void loadAttachments(ticket.id);
    // An upload failure belongs to the ticket it happened on.
    setUploadError(null);
  }, [ticket.id, loadMessages, loadTimeEntries, loadAttachments]);

  /* Inline images are referenced from the body as src="cid:<content_id>";
   * everything else is offered as a download. Memoized because EmailBody takes
   * the inline list as an effect dependency. */
  const inlineAttachments = useMemo(() => attachments.filter((a) => a.isInline), [attachments]);
  const fileAttachments = useMemo(() => attachments.filter((a) => !a.isInline), [attachments]);

  /* cid: references are per-message, so scope each body to its own inline
   * images. Rows written before message_id existed have none, so those fall
   * back to the ticket's whole inline set. Both branches return a reference
   * that is stable while `attachments` is — EmailBody depends on it. */
  const inlineByMessage = useMemo(() => {
    const m = new Map<string, ConciergeAttachment[]>();
    for (const a of inlineAttachments) {
      if (!a.messageId) continue;
      const list = m.get(a.messageId);
      if (list) list.push(a); else m.set(a.messageId, [a]);
    }
    return m;
  }, [inlineAttachments]);
  const inlineFor = (messageId: string | undefined) =>
    (messageId ? inlineByMessage.get(messageId) : undefined) ?? inlineAttachments;

  /* The rich body of the message this ticket was created from. desk-inbound
   * stores it on the message row, so there is no second copy (and no extra
   * migration) on `tickets`; `ticket.description` holds the plain-text
   * flattening that the list view and search use. */
  const firstInbound = useMemo(
    () => messages.find((m) => m.direction === 'inbound' && (m.bodyHtml || m.bodyText)) ?? null,
    [messages],
  );

  const openAttachment = async (storagePath: string) => {
    const url = await attachmentDownloadUrl(storagePath);
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  };

  /* Attach files to a ticket that already exists — uploadAttachment refreshes
   * the list itself. Serial, so the failure list follows the pick order. */
  const attachFiles = async (picked: FileList | null) => {
    const list = Array.from(picked ?? []);
    // Clearing the input lets the same file be picked again after a failure.
    if (attachInput.current) attachInput.current.value = '';
    if (list.length === 0) return;
    setUploading(true);
    setUploadError(null);
    const failed: string[] = [];
    for (const file of list) {
      const res = await uploadAttachment(ticket.id, file);
      if (!res.ok) failed.push(res.message ?? file.name);
    }
    setUploading(false);
    if (failed.length > 0) setUploadError(failed.join('; '));
  };

  const priorityChip = (p: string | null) => {
    const val = (p ?? 'medium').toLowerCase();
    const map: Record<string, string> = {
      urgent: 'bg-red-100 text-red-800 border-red-300',
      high: 'bg-orange-100 text-orange-800 border-orange-300',
      medium: 'bg-surface-2 text-ink/80 border-line',
      low: 'bg-emerald-100 text-emerald-800 border-emerald-300',
    };
    return `inline-block px-2 py-0.5 text-xs font-semibold rounded border ${map[val] || map.medium}`;
  };

  const isResolved = ticket.status === 'Resolved' || ticket.status === 'Closed';

  // Where the ticket stands, shared by the summary row and the guide so they always agree.
  const progress = useTicketProgress(ticket.id);
  // Client accounts work on the support flow (Deep Dive from code, GitHub repos, no org login).
  // A client ticket that already started a Review fix or an org analysis keeps those panels.
  const kind = guideKind(ticket.account, progress);
  const showOrgPanel = isInternalAccount(ticket.account) || progress.orgDone || progress.orgRunning || !!progress.session;
  const startResolve = () => {
    setShowResolve(true);
    window.setTimeout(() => document.getElementById('ts-resolve')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
  };

  return (
    <Drawer open={true} onClose={onClose} title={`#${ticket.ticketNumber} — ${ticket.subject}`} width="max-w-3xl" maximizeKey="concierge-ticket" fullWidth defaultMaximized>
      <div className="space-y-6">
        {/* Header meta */}
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <span className={priorityChip(ticket.priority)}>{ticket.priority ?? 'medium'}</span>
          <span className="px-2 py-0.5 rounded border border-line bg-surface font-medium">{ticket.status}</span>
          {ticket.source && <span className="text-muted/70">via {ticket.source}</span>}
          {ticket.senderEmail && <span>from {ticket.senderName ?? ticket.senderEmail}</span>}
          {/* Resolved only on a terminal ticket: an em-dash "Resolved" on every
            * open one is noise, but a Resolved ticket that predates the stamp
            * should still show the field rather than hide it. Both dates sit in
            * one right-aligned group so the second does not wrap to its own row. */}
          <span className="ml-auto flex items-center gap-3">
            <button type="button" className="text-primary hover:underline" onClick={() => setAllSections(true)}>Collapse all</button>
            <button type="button" className="text-primary hover:underline" onClick={() => setAllSections(false)}>Expand all</button>
            <span>Created {fmt(ticket.createdTime)}</span>
            {isResolved && <span>Resolved {fmt(ticket.resolvedAt)}</span>}
          </span>
        </div>


        {/* Whole window when maximized. Top: the ticket at a glance (problem, functionality, what to fix,
          * where it stands) and the one next step. Below: the ticket | the work | details and close. */}
        <div className="@container space-y-4">
        <TicketBrief progress={progress} description={ticket.description} status={ticket.status} />
        <TicketGuide ticketId={ticket.id} status={ticket.status} progress={progress} kind={kind} onResolve={startResolve} />

        <div className="space-y-6 @5xl:grid @5xl:grid-cols-[minmax(0,1fr)_320px] @5xl:items-start @5xl:gap-6 @5xl:space-y-0 @7xl:grid-cols-[minmax(0,0.85fr)_minmax(0,1.35fr)_320px]">

        {/* The ticket — what the client sent */}
        <div className="min-w-0 space-y-4 @5xl:col-start-1 @5xl:row-start-2 @7xl:row-start-1">
        <h3 className="px-1 text-xs font-semibold uppercase tracking-wider text-muted">The ticket<span className="ml-2 font-normal normal-case tracking-normal text-muted/80">what the client sent</span></h3>
        {(firstInbound || ticket.description) && (
          <TicketSection id="description" title="Description" icon={<FileText size={14} />} windowTitle={`#${ticket.ticketNumber} · Description`}>
            <div className="rounded border border-line bg-surface-2/70 p-3 text-sm text-ink">
              <EmailBody
                html={firstInbound?.bodyHtml ?? null}
                text={firstInbound?.bodyText ?? ticket.description}
                inlineAttachments={inlineFor(firstInbound?.id)}
              />
            </div>
          </TicketSection>
        )}
        {/* Attachments — inline images render inside the body above, so only
          * the real files are listed here. The section always renders: the
          * upload control has to be reachable on a ticket with no files yet. */}
        <TicketSection id="attachments" title="Attachments" icon={<Paperclip size={14} />}
          meta={fileAttachments.length > 0 ? `${fileAttachments.length} file${fileAttachments.length === 1 ? '' : 's'}` : undefined}
          windowTitle={`#${ticket.ticketNumber} · Attachments`}>
          {fileAttachments.length > 0 && (
            <ul className="space-y-1">
              {fileAttachments.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    onClick={() => { void openAttachment(a.storagePath); }}
                    className="w-full flex items-center gap-2 rounded border border-line bg-surface px-3 py-2 text-sm text-left hover:bg-surface-2/70 hover:border-primary/40"
                  >
                    <Download size={14} className="text-muted/70 shrink-0" />
                    <span className="flex-1 truncate text-ink">{a.fileName}</span>
                    <span className="text-xs text-muted shrink-0">{fmtSize(a.sizeBytes)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input ref={attachInput} type="file" multiple className="hidden"
              onChange={(e) => { void attachFiles(e.target.files); }}
            />
            <Button variant="secondary" size="sm" disabled={uploading}
              onClick={() => attachInput.current?.click()}
            >
              {uploading ? <Loader2 size={12} className="animate-spin" /> : <UploadCloud size={12} />}
              {uploading ? 'Uploading…' : 'Attach files'}
            </Button>
            <span className="text-[11px] text-muted">Up to {MAX_ATTACHMENT_MB} MB per file.</span>
          </div>
          {uploadError && <div className="mt-1 text-xs text-red-600">{uploadError}</div>}
        </TicketSection>
        {/* Timeline */}
        <TicketSection id="timeline" title="Timeline" icon={<MessagesSquare size={14} />}
          meta={messages.length ? `${messages.length} message${messages.length === 1 ? '' : 's'}` : undefined}
          windowTitle={`#${ticket.ticketNumber} · Timeline`}>
          {messages.length === 0 ? (
            <div className="text-xs text-muted italic">No messages yet.</div>
          ) : (
            <ul className="space-y-2">
              {messages.map((m) => {
                const icon = m.direction === 'internal_note' ? <StickyNote size={14} className="text-amber-600" />
                  : m.direction === 'outbound' ? <Mail size={14} className="text-primary" />
                  : m.direction === 'system' ? <Check size={14} className="text-muted/70" />
                  : <Mail size={14} className="text-muted" />;
                const bg = m.direction === 'internal_note' ? 'bg-amber-50 border-amber-200'
                  : m.direction === 'outbound' ? 'bg-primary/5 border-primary/20'
                  : 'bg-surface border-line';
                return (
                  <li key={m.id} className={`rounded border p-3 ${bg}`}>
                    <div className="flex items-center gap-2 text-xs text-muted mb-1">
                      {icon}
                      <span className="font-medium text-ink/80">{m.fromName || m.fromEmail || 'unknown'}</span>
                      <span className="text-muted/70">{fmt(m.receivedAt)}</span>
                      <span className="ml-auto uppercase tracking-wide text-[10px]">{m.direction.replace('_', ' ')}</span>
                    </div>
                    {/* Internal notes are ours and plain text by construction;
                      * inbound/outbound mail goes through the sanitizer. */}
                    {m.direction === 'internal_note' ? (
                      <div className="text-sm text-ink whitespace-pre-wrap">
                        {m.bodyText || <em className="text-muted/70">(empty)</em>}
                      </div>
                    ) : (
                      <EmailBody
                        html={m.bodyHtml}
                        text={m.bodyText}
                        inlineAttachments={inlineFor(m.id)}
                        className="text-sm text-ink"
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </TicketSection>
        {/* Internal note composer */}
        <TicketSection id="internal-note" title="Add internal note" icon={<StickyNote size={14} className="text-amber-700" />}
          windowTitle={`#${ticket.ticketNumber} · Internal note`}>
        <div className="rounded-lg border border-amber-200 bg-amber-50/40 p-4">
          <Textarea rows={3} value={notesDraft} onChange={(e) => setNotesDraft(e.target.value)} placeholder="Not visible to the client." />
          <div className="flex justify-end mt-2">
            <Button
              variant="secondary"
              disabled={busy === 'note' || !notesDraft.trim()}
              onClick={async () => {
                setBusy('note');
                await addInternalNote(ticket.id, notesDraft.trim(), currentUser?.email ?? 'unknown');
                setNotesDraft('');
                setBusy(null);
              }}
            >Post note</Button>
          </div>
        </div>
        </TicketSection>
        </div>

        {/* The work — only the panel for the current step is open; the guide above says which button to press */}
        <div className="min-w-0 space-y-4 @5xl:col-start-1 @5xl:row-start-1 @7xl:col-start-2">
        <h3 className="px-1 text-xs font-semibold uppercase tracking-wider text-muted">Work on the fix<span className="ml-2 font-normal normal-case tracking-normal text-muted/80">the open panel is the current step</span></h3>
        {progress.codeDive && <IncidentProgress ticketId={ticket.id} status={ticket.status} />}
        {/* ADLC Incident skill — diagnose the issue from the thread + attachments above */}
        <TicketSection id="incident-analysis" title="ADLC Incident analysis" framed windowTitle={`#${ticket.ticketNumber} · ADLC Incident analysis`}>
          <IncidentAnalysisPanel key={ticket.id} ticketId={ticket.id} ticketNumber={ticket.ticketNumber}
          onAcceptedChange={() => setAcceptedVersion((v) => v + 1)} />
        </TicketSection>

        {/* Deep Dive Analysis — log in to the client's org and read it against the ticket.
            Internal tickets only; a client ticket shows it only to read an analysis already run. */}
        {showOrgPanel && (
        <TicketSection id="org-deep-dive" title="Deep Dive Analysis" framed windowTitle={`#${ticket.ticketNumber} · Deep Dive Analysis`}>
          <OrgDeepDivePanel key={`org-${ticket.id}`} ticketId={ticket.id} ticketNumber={ticket.ticketNumber}
          accountName={ticket.account ?? ''} />
        </TicketSection>
        )}

        {/* Deep Dive from code — the ADLC engine reads the client's code through BA and architect gates */}
        <TicketSection id="code-deep-dive" title="Deep Dive from code" framed windowTitle={`#${ticket.ticketNumber} · Deep Dive from code`}>
          <CodeDeepDivePanel key={`code-${ticket.id}`} ticketId={ticket.id} ticketNumber={ticket.ticketNumber}
          accountName={ticket.account ?? ''} attachments={fileAttachments} />
        </TicketSection>

        {/* Review fix — staged checklist: AI proposes, the reviewer decides, ends in a design document + KB entry */}
        {kind === 'internal' && (
        <TicketSection id="review-checklist" title="Review fix" framed windowTitle={`#${ticket.ticketNumber} · Review fix`}>
          <ReviewChecklistPanel key={`review-${ticket.id}`} ticketId={ticket.id} ticketNumber={ticket.ticketNumber} />
        </TicketSection>
        )}

        {/* ADLC Incident Review — independent review of a written fix, against the accepted diagnosis */}
        {/* Client tickets get the engine's independent review inside Fix review instead. */}
        {(kind === 'internal' || !!progress.review) && (
        <TicketSection id="fix-review" title="Independent code review" framed windowTitle={`#${ticket.ticketNumber} · Independent code review`}>
          <FixReviewPanel key={`fix-${ticket.id}`} ticketId={ticket.id} ticketNumber={ticket.ticketNumber}
          attachments={fileAttachments} acceptedVersion={acceptedVersion} />
        </TicketSection>
        )}
        </div>

        {/* Details, close, hours, history */}
        <aside className="space-y-4 @5xl:col-start-2 @5xl:row-start-1 @5xl:row-span-2 @7xl:col-start-3">
        {/* Editable fields grid */}
        <TicketSection id="details" title="Details" icon={<SlidersHorizontal size={14} />} windowTitle={`#${ticket.ticketNumber} · Details`}>
        <section className="grid grid-cols-2 gap-4 @5xl:grid-cols-1">
          <Select label="Assignee" value={ticket.assigneeEmail ?? ''}
            placeholder="— unassigned —"
            options={users.map((u) => ({ value: u.email, label: u.fullName || u.email }))}
            onChange={(e) => updateTicket(ticket.id, { assigneeEmail: e.target.value || null })}
          />
          <Select label="Ticket type" value={ticket.ticketType ?? ''}
            placeholder="— not set —"
            options={hideCommercials ? TYPE_OPTIONS_FR : TYPE_OPTIONS}
            onChange={(e) => updateTicket(ticket.id, { ticketType: (e.target.value || null) as TicketType | null })}
          />
          <Select label="Priority" value={ticket.priority ?? 'medium'}
            options={[
              { value: 'low', label: 'Low' },
              { value: 'medium', label: 'Medium' },
              { value: 'high', label: 'High' },
              { value: 'urgent', label: 'Urgent' },
            ]}
            onChange={(e) => updateTicket(ticket.id, { priority: e.target.value })}
          />
          <div className="space-y-1.5">
            {accountOptions.length === 0 ? (
              /* Neither account store has hydrated (or both are empty). Rather
               * than offer a dropdown that can only write null, show what the
               * ticket is already routed to. */
              <>
                <label className="block text-xs font-semibold text-muted uppercase tracking-wider">Account</label>
                <div className="w-full px-3 py-2 rounded-lg border border-line bg-surface-2/70 text-sm text-ink">
                  {ticket.account || '— none —'}
                </div>
              </>
            ) : (
              <Select label="Account" value={ticketAccountValue(ticket)}
                placeholder="— none —"
                options={accountOptions}
                onChange={(e) => {
                  const { account, accountId } = resolveTicketAccount(e.target.value, accountNameById);
                  updateTicket(ticket.id, { accountId, account: account ?? '' });
                }}
              />
            )}
            {/* The name desk-inbound resolved from the sender's domain. Shown
              * always, because it is the answer to "which client is this?" */}
            <div className="text-[11px] text-muted">
              Routed to <span className="font-medium text-ink/80">{ticket.account || '—'}</span>
              {!ticket.accountId && ticket.account && (
                <span className="text-muted/70"> · by name (no Account Management record)</span>
              )}
            </div>
          </div>
          <Select label="Status" value={ticket.status}
            options={[
              { value: 'Open', label: 'Open' },
              { value: 'On Hold', label: 'On Hold' },
              { value: 'Escalated', label: 'Escalated' },
              { value: 'Resolved', label: 'Resolved' },
              { value: 'Closed', label: 'Closed' },
            ]}
            onChange={(e) => updateTicket(ticket.id, { status: e.target.value })}
          />
          <Input label="Estimated hours" type="number" step="0.25" min="0"
            value={estHoursDraft}
            onChange={(e) => setEstHoursDraft(e.target.value)}
            onBlur={() => {
              const next = estHoursDraft.trim() === '' ? null : Number(estHoursDraft);
              if (next !== null && !Number.isFinite(next)) return;
              if (next !== ticket.estimatedHours) updateTicket(ticket.id, { estimatedHours: next });
            }}
            placeholder="e.g. 4"
          />
          {!hideCommercials && <div>
            <Input label="Bill in" type="month"
              value={billingMonthDraft}
              onChange={(e) => {
                const next = e.target.value || null;
                setBillingMonthDraft(e.target.value);
                if (next !== (ticket.billingMonth ?? null)) updateTicket(ticket.id, { billingMonth: next });
              }}
            />
            <p className="mt-1 text-[11px] text-muted">
              {billingMonthDraft
                ? 'Counts toward this month on the Billing tab.'
                : 'Empty — bills in the month it was raised.'}
            </p>
          </div>}
        </section>
        </TicketSection>
        {/* Resolve / reopen */}
        <section id="ts-resolve" className="rounded-lg border border-line bg-surface p-4">
          {isResolved ? (
            <div className="flex items-center justify-between">
              <div className="text-sm text-emerald-700">
                <Check size={14} className="inline mr-1" />
                Resolved on {fmt(ticket.resolvedAt)}
              </div>
              <Button variant="secondary" onClick={() => reopenTicket(ticket.id)}>
                <RotateCcw size={14} /> Reopen
              </Button>
            </div>
          ) : showResolve ? (
            <div className="space-y-2">
              <Textarea label="Resolution" rows={3} value={resolutionDraft} onChange={(e) => setResolutionDraft(e.target.value)} placeholder="What was done to resolve this?" />
              <div className="flex justify-end gap-2">
                <Button variant="secondary" onClick={() => setShowResolve(false)}>Cancel</Button>
                <Button
                  disabled={busy === 'resolve' || !resolutionDraft.trim()}
                  onClick={async () => {
                    setBusy('resolve');
                    await resolveTicket(ticket.id, resolutionDraft.trim());
                    setBusy(null);
                    setShowResolve(false);
                    onClose();
                  }}
                ><Check size={14} /> Mark resolved</Button>
              </div>
            </div>
          ) : (
            <Button onClick={() => setShowResolve(true)}>
              <Check size={14} /> Resolve ticket
            </Button>
          )}

          {/* Delete — separated visually so it's obviously destructive */}
          <div className="mt-4 pt-3 border-t border-line/60 flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted">
              Permanently delete this ticket and all its messages/notes/hours.
            </span>
            <button
              type="button"
              disabled={busy === 'delete'}
              onClick={async () => {
                if (!confirm(`Delete ticket #${ticket.ticketNumber} — "${ticket.subject}"?\n\nThis is permanent and removes all messages, internal notes, and hours logs.`)) return;
                setBusy('delete');
                try {
                  await deleteTicket(ticket.id);
                  onClose();
                } catch (e) {
                  alert(`Delete failed: ${(e as Error).message}`);
                } finally {
                  setBusy(null);
                }
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-md border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 disabled:opacity-50"
            >
              {busy === 'delete' ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
              Delete ticket
            </button>
          </div>
        </section>
        {/* Resolution — free-text write-up, editable on any ticket and committed on blur */}
        <TicketSection id="resolution" title="Resolution" icon={<CheckCircle2 size={14} />} windowTitle={`#${ticket.ticketNumber} · Resolution`}>
          <Textarea rows={4} value={resolutionEdit}
            onChange={(e) => setResolutionEdit(e.target.value)}
            onBlur={() => {
              const next = resolutionEdit.trim() === '' ? null : resolutionEdit;
              if (next !== (ticket.resolution ?? null)) updateTicket(ticket.id, { resolution: next });
            }}
            placeholder="Summary of how this ticket was resolved."
          />
        </TicketSection>
        {/* Time tracker */}
        <TicketSection id="hours" title="Hours logged" icon={<Clock size={14} />} meta={`total ${ticket.hoursLogged.toFixed(1)}h`}
          windowTitle={`#${ticket.ticketNumber} · Hours logged`}>
        <div className="rounded-lg border border-line bg-surface p-4">
          <div className="grid grid-cols-[80px_1fr_auto] gap-2 items-end">
            <Input label="Hours" type="number" step="0.25" min="0" value={hoursInput} onChange={(e) => setHoursInput(e.target.value)} placeholder="1.5" />
            <Input label="Notes" value={hoursNotes} onChange={(e) => setHoursNotes(e.target.value)} placeholder="What did you work on?" />
            <Button
              disabled={busy === 'hours' || !hoursInput}
              onClick={async () => {
                const h = Number(hoursInput);
                if (!Number.isFinite(h) || h <= 0) return;
                setBusy('hours');
                await logHours(ticket.id, h, hoursNotes, currentUser?.email ?? 'unknown');
                setHoursInput(''); setHoursNotes('');
                setBusy(null);
              }}
            >Log</Button>
          </div>
          {entries.length > 0 && (
            <ul className="mt-3 space-y-1 text-xs text-muted max-h-40 overflow-auto">
              {entries.map((e) => (
                <li key={e.id} className="flex gap-2">
                  <span className="font-mono w-14">{e.hours.toFixed(2)}h</span>
                  <span className="flex-1 truncate">{e.notes || <em className="text-muted/70">no notes</em>}</span>
                  <span className="text-muted/70">{e.userEmail} · {fmt(e.loggedAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
        </TicketSection>
        {/* Audit trail — everything done on the ticket, by a person, an AI agent, the client or the system */}
        <TicketSection id="audit-trail" title="Audit trail" icon={<History size={14} />}
          windowTitle={`#${ticket.ticketNumber} · Audit trail`}>
          <AuditTrail key={`audit-${ticket.id}`} ticketId={ticket.id} ticketNumber={ticket.ticketNumber} />
        </TicketSection>
        </aside>
        </div>
        </div>
        {/* Quick actions stay at the bottom of the ticket while you scroll */}
        <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center gap-2 border-t border-line bg-surface/95 px-1 py-3 backdrop-blur">
          <Button size="sm" variant="secondary" onClick={() => openSection('internal-note')}><StickyNote size={13} /> Internal note</Button>
          <Button size="sm" variant="secondary" onClick={() => openSection('hours')}><Clock size={13} /> Log hours</Button>
          <Button size="sm" variant="secondary" onClick={() => openSection('audit-trail')}><History size={13} /> Audit trail</Button>
          {!isResolved && <Button size="sm" className="ml-auto" onClick={startResolve}><Check size={13} /> Resolve</Button>}
        </div>
      </div>
    </Drawer>
  );
}
