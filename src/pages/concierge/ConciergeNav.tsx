import type { JSX } from 'react';
import { BookOpen, ClipboardCheck, Home, LayoutGrid, Package, Receipt, Sparkles, Ticket } from 'lucide-react';

/**
 * Concierge's own navigation: a side menu beside the content on wide screens (Library items
 * grouped under their own heading), a scrolling row of the same items on narrow ones.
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
  const items = ITEMS.filter((i) => !employeeMode || i.key === 'tickets');
  const item = (i: (typeof ITEMS)[number]) => {
    const on = tab === i.key;
    return (
      <button key={i.key} type="button" onClick={() => onTab(i.key)} aria-current={on ? 'page' : undefined}
        className={`flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors lg:w-full ${on
          ? 'bg-primary text-white shadow-sm' : 'text-muted hover:bg-surface-2 hover:text-ink'}`}>
        <span className={on ? 'text-white' : 'text-muted/80'}>{i.icon}</span>
        <span className="whitespace-nowrap">{i.label}</span>
        {counts[i.key] != null && (
          <span className={`ml-auto rounded-full px-2 text-[11px] font-semibold ${on ? 'bg-white/20 text-white' : 'bg-surface-2 text-muted'}`}>
            {counts[i.key]}
          </span>
        )}
      </button>
    );
  };
  return (
    <nav aria-label="Concierge"
      className="mb-6 flex gap-1 overflow-x-auto rounded-xl border border-line bg-surface p-1.5 shadow-sm lg:sticky lg:top-4 lg:mb-0 lg:w-56 lg:shrink-0 lg:flex-col lg:overflow-visible lg:p-2">
      {items.filter((i) => i.group === 'work').map(item)}
      {!employeeMode && (
        <div className="hidden px-3 pb-1 pt-4 text-[10px] font-bold uppercase tracking-[0.08em] text-muted/80 lg:block">Library</div>
      )}
      {items.filter((i) => i.group === 'library').map(item)}
    </nav>
  );
}
