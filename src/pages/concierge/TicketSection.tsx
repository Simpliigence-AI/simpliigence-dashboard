import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, ExternalLink, PanelLeftClose } from 'lucide-react';
import { OPEN_SECTION_EVENT, SECTIONS_EVENT, SectionContext, useSectionControls, type SectionControls } from './sectionControls';

/**
 * One section of the ticket drawer that can be collapsed or opened in its own browser window.
 *
 * - Collapsing hides the section but keeps it mounted, so a running analysis keeps polling.
 *   Each section remembers, in this browser, whether it was last collapsed.
 * - "Open in new window" moves the live section into a separate window (styles copied, buttons
 *   still work); the drawer shows a line with "Bring back". Closing that window brings it back.
 *   The window closes with the ticket.
 *
 * `framed` sections (the analysis panels) draw their own header and put <SectionTools /> in it;
 * other sections get a header from here.
 */

const storeKey = (id: string) => `ticket-section:${id}`;
function readCollapsed(id: string, fallback: boolean): boolean {
  try {
    const v = window.localStorage.getItem(storeKey(id));
    return v === null ? fallback : v === '1';
  } catch { return fallback; }
}

interface Popout { win: Window; el: HTMLElement }

function openWindow(title: string): Popout | null {
  const win = window.open('', '', 'width=980,height=900,resizable=yes,scrollbars=yes');
  if (!win) return null;
  const doc = win.document;
  doc.title = title;
  const base = doc.createElement('base');
  base.href = window.location.href;
  doc.head.appendChild(base);
  document.querySelectorAll('link[rel="stylesheet"], style').forEach((n) => doc.head.appendChild(n.cloneNode(true)));
  doc.documentElement.className = document.documentElement.className;
  doc.body.className = `${document.body.className} bg-surface-2 p-4`;
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return { win, el };
}

/** Collapse and pop-out buttons; panels with their own header place this in it. */
export function SectionTools({ className = '' }: { className?: string }) {
  const c = useSectionControls();
  if (!c) return null;
  const btn = 'rounded p-1 text-muted hover:bg-surface-2 hover:text-ink';
  return (
    <span className={`inline-flex items-center gap-0.5 ${className}`}>
      {c.popped ? (
        <button type="button" className={btn} title="Bring back into the ticket" onClick={c.dock}>
          <PanelLeftClose size={14} />
        </button>
      ) : (
        <>
          <button type="button" className={btn} title="Open in a new window" onClick={c.popOut}>
            <ExternalLink size={14} />
          </button>
          <button type="button" className={btn} title={c.collapsed ? 'Expand' : 'Collapse'} onClick={c.toggle}>
            {c.collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          </button>
        </>
      )}
    </span>
  );
}

export function TicketSection({ id, title, icon, meta, windowTitle, framed = false, defaultCollapsed = false, className = '', children }: {
  id: string;
  title: string;
  icon?: ReactNode;
  /** A short note shown beside the title, also when collapsed (a count, a status). */
  meta?: ReactNode;
  windowTitle: string;
  framed?: boolean;
  defaultCollapsed?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(() => readCollapsed(id, defaultCollapsed));
  const [popout, setPopout] = useState<Popout | null>(null);
  const [blocked, setBlocked] = useState(false);
  const popRef = useRef<Popout | null>(null);

  const setStored = useCallback((v: boolean) => {
    setCollapsed(v);
    try { window.localStorage.setItem(storeKey(id), v ? '1' : '0'); } catch { /* ignore */ }
  }, [id]);

  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ collapsed: boolean; ids?: string[] }>).detail;
      if (d?.ids && !d.ids.includes(id)) return;
      setStored(!!d?.collapsed);
    };
    const one = (e: Event) => { if ((e as CustomEvent<{ id: string }>).detail?.id === id) setStored(false); };
    window.addEventListener(SECTIONS_EVENT, on);
    window.addEventListener(OPEN_SECTION_EVENT, one);
    return () => { window.removeEventListener(SECTIONS_EVENT, on); window.removeEventListener(OPEN_SECTION_EVENT, one); };
  }, [setStored, id]);

  const dock = useCallback(() => {
    const p = popRef.current;
    popRef.current = null;
    setPopout(null);
    if (p && !p.win.closed) p.win.close();
  }, []);

  const popOut = useCallback(() => {
    const p = openWindow(windowTitle);
    if (!p) { setBlocked(true); return; }
    setBlocked(false);
    popRef.current = p;
    setPopout(p);
  }, [windowTitle]);

  // The person closing the window brings the section back.
  useEffect(() => {
    if (!popout) return;
    const t = window.setInterval(() => {
      if (popout.win.closed && popRef.current === popout) { popRef.current = null; setPopout(null); }
    }, 500);
    return () => window.clearInterval(t);
  }, [popout]);

  // The window goes when the ticket closes.
  useEffect(() => () => { const p = popRef.current; if (p && !p.win.closed) p.win.close(); }, []);

  const ctx: SectionControls = useMemo(() => ({
    collapsed, toggle: () => setStored(!collapsed), popped: !!popout, popOut, dock,
  }), [collapsed, popout, popOut, dock, setStored]);

  const header = (withBorder: boolean) => (
    <div className={`flex items-center gap-2 ${withBorder ? 'rounded-lg border border-line bg-surface px-3 py-2' : ''}`}>
      <button type="button" className="flex min-w-0 items-center gap-2 text-left text-sm font-semibold text-ink/80"
        onClick={() => !popout && setStored(!collapsed)}>
        {icon}<span className="truncate">{title}</span>
      </button>
      {meta && <span className="truncate text-xs font-normal text-muted">{meta}</span>}
      <SectionTools className="ml-auto" />
    </div>
  );

  if (popout) {
    return (
      <SectionContext.Provider value={ctx}>
        <div className={`flex items-center gap-2 rounded-lg border border-dashed border-line bg-surface-2/50 px-3 py-2 text-sm ${className}`}>
          {icon}<span className="font-semibold text-ink/80">{title}</span>
          <span className="text-xs text-muted">is open in a separate window</span>
          <span className="ml-auto flex gap-3 text-xs">
            <button type="button" className="text-primary hover:underline" onClick={() => popout.win.focus()}>Show window</button>
            <button type="button" className="text-primary hover:underline" onClick={dock}>Bring back</button>
          </span>
        </div>
        {createPortal(
          <div className="mx-auto max-w-5xl space-y-3">
            <div className="text-xs text-muted">{windowTitle}</div>
            {framed ? children : <div className="rounded-lg border border-line bg-surface p-4">{header(false)}<div className="mt-3">{children}</div></div>}
          </div>,
          popout.el,
        )}
      </SectionContext.Provider>
    );
  }

  return (
    <SectionContext.Provider value={ctx}>
      <div id={`ts-${id}`} className={`scroll-mt-4 ${className}`}>
        {blocked && (
          <div className="mb-1 text-xs text-amber-700">The browser blocked the new window. Allow pop-ups for this site, then try again.</div>
        )}
        {framed ? (
          <>
            {collapsed && header(true)}
            <div hidden={collapsed}>{children}</div>
          </>
        ) : (
          <section>
            {header(false)}
            <div hidden={collapsed} className="mt-2">{children}</div>
          </section>
        )}
      </div>
    </SectionContext.Provider>
  );
}
