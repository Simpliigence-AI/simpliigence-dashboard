import { useState, type JSX } from 'react';
import { useAuthStore } from '../../store/useAuthStore';
import { PARTNER_HIDDEN_CONCIERGE_TABS } from '../../lib/partner';
import { BookOpen, ChevronsLeft, ChevronsRight, ClipboardCheck, Home, LayoutGrid, Package, Receipt, Sparkles, Ticket } from 'lucide-react';

/**
 * Concierge's own navigation: a side menu beside the content on wide screens (Library items
 * grouped under their own heading), a scrolling row of the same items on narrow ones. The side
 * menu slides down to icons and back on demand (remembered in this browser).
 */

export type ConciergeTab = 'home' | 'weekly' | 'overview' | 'tickets' | 'backlog' | 'billing' | 'catalog' | 'cases';

const ITEMS: { key: ConciergeTab; label: string; icon: JSX.Element; group: 'work' | 'library' }[] = [
  { key: 'home', label: 'Home', icon: <Home size={16} />, group: 'work' },
  { key: 'weekly', label: 'Weekly check-ins', icon: <ClipboardCheck size={16} />, group: 'work' },
  { key: 'overview', label: 'Accounts', icon: <LayoutGrid size={16} />, group: 'work' },
  { key: 'tickets', label: 'Tickets', icon: <Ticket size={16} />, group: 'work' },
  { key: 'billing', label: 'Billing', icon: <Receipt size={16} />, group: 'work' },
  { key: 'backlog', label: 'Feature coverage', icon: <Package size={16} />, group: 'library' },
  { key: 'catalog', label: 'Feature catalog', icon: <Sparkles size={16} />, group: 'library' },
  { key: 'cases', label: 'Case studies', icon: <BookOpen size={16} />, group: 'library' },
];

export function ConciergeNav({ tab, onTab, employeeMode, counts }: {
  tab: ConciergeTab;
  onTab: (t: ConciergeTab) => void;
  employeeMode: boolean;
  counts: Partial<Record<ConciergeTab, number>>;
}) {
  const [slim, setSlim] = useState(() => {
    try { return window.localStorage.getItem('concierge-nav-slim') === '1'; } catch { return false; }
  });
  const toggle = () => setSlim((v) => {
    try { window.localStorage.setItem('concierge-nav-slim', v ? '0' : '1'); } catch { /* ignore */ }
    return !v;
  });
  const isPartner = useAuthStore((s) => s.currentUser?.role === 'partner');
  const items = ITEMS
    .filter((i) => !(isPartner && PARTNER_HIDDEN_CONCIERGE_TABS.has(i.key)))
    .filter((i) => !employeeMode || i.key === 'tickets');
  // "slim" only applies to the side menu (lg and up); the narrow row always shows labels.
  const hideOnSlim = slim ? 'lg:hidden' : '';
  const item = (i: (typeof ITEMS)[number]) => {
    const on = tab === i.key;
    return (
      <button key={i.key} type="button" onClick={() => onTab(i.key)} aria-current={on ? 'page' : undefined}
        title={slim ? `${i.label}${counts[i.key] != null ? ` (${counts[i.key]})` : ''}` : undefined}
        className={`relative flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors lg:w-full ${slim ? 'lg:justify-center lg:px-0' : ''} ${on
          ? 'bg-primary text-white shadow-sm' : 'text-muted hover:bg-surface-2 hover:text-ink'}`}>
        <span className={on ? 'text-white' : 'text-muted/80'}>{i.icon}</span>
        <span className={`whitespace-nowrap ${hideOnSlim}`}>{i.label}</span>
        {counts[i.key] != null && (
          <span className={`ml-auto rounded-full px-2 text-[11px] font-semibold ${hideOnSlim} ${on ? 'bg-white/20 text-white' : 'bg-surface-2 text-muted'}`}>
            {counts[i.key]}
          </span>
        )}
      </button>
    );
  };
  return (
    <nav aria-label="Concierge"
      className={`mb-6 flex gap-1 overflow-x-auto rounded-xl border border-line bg-surface p-1.5 shadow-sm transition-[width] duration-300 ease-in-out lg:sticky lg:top-4 lg:mb-0 lg:shrink-0 lg:flex-col lg:overflow-visible lg:p-2 ${slim ? 'lg:w-14' : 'lg:w-56'}`}>
      <button type="button" onClick={toggle} aria-label={slim ? 'Expand the Concierge menu' : 'Collapse the Concierge menu'}
        title={slim ? 'Expand menu' : 'Collapse menu'}
        className={`hidden items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium text-muted hover:bg-surface-2 hover:text-ink lg:flex ${slim ? 'lg:justify-center lg:px-0' : 'lg:justify-end'}`}>
        {slim ? <ChevronsRight size={16} /> : <><span>Collapse</span><ChevronsLeft size={16} /></>}
      </button>
      {items.filter((i) => i.group === 'work').map(item)}
      {!employeeMode && (
        slim
          ? <div className="mx-2 my-2 hidden border-t border-line lg:block" />
          : <div className="hidden px-3 pb-1 pt-4 text-[10px] font-bold uppercase tracking-[0.08em] text-muted/80 lg:block">Library</div>
      )}
      {items.filter((i) => i.group === 'library').map(item)}
    </nav>
  );
}
