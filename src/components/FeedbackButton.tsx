/**
 * "Feedback" on every page: report a problem or an idea in one go, with the page attached.
 *
 * It files a Concierge ticket (the sfconsulting@ helpdesk queue, where app issues are
 * already worked) with the page, the person and the browser filled in, and any screenshot
 * pasted or chosen as an attachment. If the ticket can't be created from this login, it
 * opens a prefilled email to sfconsulting@ instead, so nothing is lost.
 */
import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { MessageSquarePlus, X, Loader2, ImagePlus, CheckCircle2 } from 'lucide-react';
import { useAuthStore } from '../store/useAuthStore';
import { useConciergeStore } from '../store/useConciergeStore';

const HELPDESK = 'sfconsulting@simpliigence.com';

export function FeedbackButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className="fixed bottom-[calc(var(--dock-h,0px)+1rem)] z-20 hidden md:inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-xs font-semibold text-muted shadow hover:text-primary hover:border-primary"
        style={{ left: 'calc(var(--sidebar-w, 240px) + 16px)' }}
        title="Report a problem or suggest an improvement for this page">
        <MessageSquarePlus size={13} /> Feedback
      </button>
      {open && <FeedbackDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function FeedbackDialog({ onClose }: { onClose: () => void }) {
  const location = useLocation();
  const user = useAuthStore((s) => s.currentUser);
  const createTicket = useConciergeStore((s) => s.createTicket);
  const uploadAttachment = useConciergeStore((s) => s.uploadAttachment);
  const [kind, setKind] = useState<'bug' | 'idea'>('bug');
  const [text, setText] = useState('');
  const [shot, setShot] = useState<File | null>(null);
  const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [ticketNo, setTicketNo] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const page = `${window.location.origin}${location.pathname}${location.search}`;
  const pageTitle = document.title;

  // Paste a screenshot straight from the clipboard.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const f = Array.from(e.clipboardData?.files ?? []).find((x) => x.type.startsWith('image/'));
      if (f) setShot(new File([f], `screenshot-${Date.now()}.png`, { type: f.type }));
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  const details = [
    `Page: ${page}`,
    `Page title: ${pageTitle}`,
    `Reported by: ${user?.fullName ?? ''} <${user?.email ?? ''}>`,
    `Browser: ${navigator.userAgent}`,
    `Screen: ${window.innerWidth}×${window.innerHeight}`,
    `When: ${new Date().toISOString()}`,
  ].join('\n');

  const send = async () => {
    if (!text.trim()) return;
    setState('sending');
    const subject = `[Delivery Cockpit ${kind === 'bug' ? 'issue' : 'idea'}] ${text.trim().split('\n')[0].slice(0, 80)}`;
    const res = await createTicket({
      subject,
      description: `${text.trim()}\n\n---\n${details}`,
      priority: kind === 'bug' ? 'medium' : 'low',
      senderEmail: user?.email ?? null,
      senderName: user?.fullName ?? null,
      ticketType: kind === 'bug' ? 'bug' : 'change',
    }).catch((e: Error) => ({ ok: false, message: e.message }) as { ok: boolean; id?: string; message?: string });
    if (res.ok && res.id) {
      if (shot) await uploadAttachment(res.id, shot).catch(() => undefined);
      const t = useConciergeStore.getState().tickets.find((x) => x.id === res.id);
      setTicketNo(t?.ticketNumber ?? null);
      setState('sent');
      return;
    }
    // No ticket rights from this login: hand over to email so the report still lands.
    const body = `${text.trim()}\n\n---\n${details}${shot ? '\n\n(Please attach the screenshot you took.)' : ''}`;
    window.location.href = `mailto:${HELPDESK}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    setState('sent');
  };

  return (
    <div className="fixed inset-0 z-[90] flex items-end md:items-center justify-center bg-black/40 p-4" onMouseDown={onClose}>
      <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-5 shadow-xl" onMouseDown={(e) => e.stopPropagation()}
        role="dialog" aria-modal="true" aria-label="Send feedback">
        <div className="flex items-center gap-2">
          <MessageSquarePlus size={16} className="text-primary" />
          <h2 className="text-sm font-bold text-ink">Feedback on this page</h2>
          <button type="button" onClick={onClose} className="ml-auto text-muted hover:text-ink" aria-label="Close"><X size={16} /></button>
        </div>
        {state === 'sent' ? (
          <div className="mt-4 flex items-start gap-2 text-sm text-ink">
            <CheckCircle2 size={18} className="text-emerald-600 mt-0.5" />
            <div>Thanks — {ticketNo ? <>logged as ticket <strong>#{ticketNo}</strong> on the helpdesk.</> : <>your email to the helpdesk is ready to send.</>} You'll hear back there.</div>
          </div>
        ) : (
          <>
            <div className="mt-3 flex gap-1 rounded-lg bg-surface-2 p-1 w-fit">
              {(['bug', 'idea'] as const).map((k) => (
                <button key={k} type="button" onClick={() => setKind(k)}
                  className={`px-3 py-1 rounded-md text-xs font-semibold ${kind === k ? 'bg-surface text-primary shadow-sm' : 'text-muted'}`}>
                  {k === 'bug' ? 'Something is wrong' : 'Idea / improvement'}
                </button>
              ))}
            </div>
            <textarea autoFocus rows={4} value={text} onChange={(e) => setText(e.target.value)}
              placeholder={kind === 'bug' ? 'What happened, and what did you expect?' : 'What would make this page better?'}
              className="mt-3 w-full rounded-lg border border-line bg-surface p-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40" />
            <div className="mt-2 flex items-center gap-2 text-xs text-muted">
              <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => setShot(e.target.files?.[0] ?? null)} />
              <button type="button" onClick={() => fileRef.current?.click()} className="inline-flex items-center gap-1 font-semibold text-primary hover:underline">
                <ImagePlus size={13} /> {shot ? 'Change screenshot' : 'Add screenshot'}
              </button>
              <span>{shot ? shot.name : 'or paste one (Ctrl/Cmd+V)'}</span>
            </div>
            <p className="mt-2 text-[11px] text-muted">The page link, your name and browser are attached automatically.</p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg text-xs font-semibold text-muted hover:text-ink">Cancel</button>
              <button type="button" onClick={() => { void send(); }} disabled={!text.trim() || state === 'sending'}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-primary text-xs font-semibold text-white hover:bg-primary-dark disabled:opacity-50">
                {state === 'sending' && <Loader2 size={12} className="animate-spin" />} Send
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
