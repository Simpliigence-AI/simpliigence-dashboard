/** Top bar of the new look: logo, the person's pinned screens, every other screen, clocks and account menu. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDraggable } from '@dnd-kit/core';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { Eye, EyeOff, LayoutGrid, LogOut, Moon, PanelLeft, Search, Settings, Sun } from 'lucide-react';
import logo from '../../assets/simpliigence-logo.png';
import logoWhite from '../../assets/simpliigence-logo-white.png';
import { signOut } from '../../lib/auth';
import { navMatches } from '../../lib/navConfig';
import { placeBefore, setNewLook, useSavedList } from '../../lib/newLook';
import { useScreenMode } from '../../hooks/useTimeMode';
import { useNavSections } from '../../hooks/useNavSections';
import { useCanRevealFinancials } from '../../hooks/usePageAccess';
import { useAuthStore } from '../../store/useAuthStore';
import { useFinancialsRevealStore } from '../../store/useFinancialsRevealStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useCarryStore, type CarryKind } from '../../store/useCarryStore';
import { CommandPalette } from '../../components/CommandPalette';
import { UserAvatar } from '../../components/UserAvatar';
import { Drop } from '../../boards/dnd';

const DEFAULT_PINS = ['/today', '/projects', '/concierge', '/india-staffing', '/my-time'];
const ANY: CarryKind[] = ['nav', 'project', 'person', 'ticket', 'role', 'candidate'];
const clock = (tz: string) => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz }).format(new Date());

function Pin({ to, label, active, inBar, onGo }: { to: string; label: string; active: boolean; inBar?: boolean; onGo?: () => void }) {
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: `${inBar ? 'pin' : 'list'}:${to}`, data: { item: { kind: 'nav', id: to, label } } });
  return (
    <NavLink ref={setNodeRef} to={to} draggable={false} {...listeners} onKeyDown={undefined} onClick={onGo} aria-current={active ? 'page' : undefined}
      className={`inline-flex items-center whitespace-nowrap rounded-[10px] text-sm font-semibold transition-colors ${isDragging ? 'opacity-40' : ''} ${inBar
        ? `h-11 px-4 ${active ? 'bg-[#0E2340] text-white [[data-mode=dark]_&]:bg-[#FFB422] [[data-mode=dark]_&]:text-[#0E2340]' : 'text-ink/80 hover:bg-brand-soft hover:text-ink'}`
        : `min-h-9 px-3 ${active ? 'bg-primary text-white' : 'bg-brand-soft text-ink hover:bg-primary hover:text-white'}`}`}>{label}</NavLink>
  );
}

export function TopBar() {
  const groups = useNavSections();
  const location = useLocation();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.currentUser);
  const mode = useScreenMode();
  const setTheme = useThemeStore((s) => s.setPreference);
  const canReveal = useCanRevealFinancials();
  const { revealed, toggle } = useFinancialsRevealStore();
  const say = useCarryStore((s) => s.say);
  const [pins, setPins] = useSavedList('pins', DEFAULT_PINS);
  const [all, setAll] = useState(false);
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);
  const [, tick] = useState(0);
  const bar = useRef<HTMLElement>(null);

  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 20_000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((o) => !o); }
      if (e.key === 'Escape') { setAll(false); setMenu(false); }
    };
    const onDown = (e: PointerEvent) => { if (!bar.current?.contains(e.target as Node)) { setAll(false); setMenu(false); } };
    window.addEventListener('keydown', onKey); window.addEventListener('pointerdown', onDown);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('pointerdown', onDown); };
  }, []);

  const byPath = useMemo(() => new Map(groups.flatMap((g) => g.items.filter((i) => i.to).map((i) => [i.to!, i.label] as const))), [groups]);
  const shown = pins.filter((p) => byPath.has(p));
  const pin = (id: string, before?: string) => {
    if (id === before) return;
    const had = shown.includes(id);
    const prev = pins;
    setPins(placeBefore(shown, id, before));
    if (!had) say(`${byPath.get(id)} pinned`, () => setPins(prev));
  };
  const unpin = (id: string) => { if (!shown.includes(id) || shown.length < 2) return; const prev = pins; setPins(shown.filter((x) => x !== id)); say(`${byPath.get(id)} unpinned`, () => setPins(prev)); };
  const item = 'flex h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm font-semibold text-ink hover:bg-surface-2';

  return (
    <header ref={bar} className="sticky top-0 z-40 border-b border-line bg-surface">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 md:flex-nowrap md:px-8">
        <button type="button" onClick={() => navigate('/today')} aria-label="Simpliigence Delivery Cockpit, go to Today" className="flex shrink-0 items-center gap-3.5">
          <img src={mode === 'dark' ? logoWhite : logo} alt="" className="h-7 w-auto" />
          <span className="hidden border-l border-line pl-3.5 text-[13px] font-bold leading-tight text-ink xl:block">Delivery Cockpit</span>
        </button>
        <nav aria-label="Pinned screens" className="order-last w-full min-w-0 md:order-none md:w-auto md:flex-1">
          <Drop id="pins" accepts={['nav']} onDrop={(i) => pin(i.id)} className="flex items-center gap-1 overflow-x-auto rounded-xl p-0.5">
            {shown.map((to) => (
              <Drop key={to} id={`screen:${to}`} accepts={ANY} onDrop={(i) => { if (i.kind === 'nav') pin(i.id, to); else navigate(to); }} className="shrink-0 rounded-[10px]">
                <Pin inBar to={to} label={byPath.get(to)!} active={navMatches(location.pathname, to)} />
              </Drop>
            ))}
            <button type="button" onClick={() => { setAll((o) => !o); setMenu(false); }} aria-expanded={all} className="inline-flex h-11 shrink-0 items-center gap-2 rounded-[10px] border border-dashed border-muted/60 px-3.5 text-sm font-semibold text-muted hover:text-ink"><LayoutGrid size={15} /> All screens</button>
          </Drop>
        </nav>
        <div className="ml-auto flex shrink-0 items-center gap-3">
          <div className="hidden gap-4 text-xs text-muted xl:flex">
            <div><div className="text-[15px] font-bold tabular-nums text-ink">{clock('America/New_York')}</div>New Jersey</div>
            <div><div className="text-[15px] font-bold tabular-nums text-ink">{clock('Asia/Kolkata')}</div>Bangalore</div>
          </div>
          <button type="button" onClick={() => setPalette(true)} aria-label="Search pages and records" title="Search (Ctrl or ⌘ K)" className="grid h-11 w-11 place-items-center rounded-[10px] text-ink hover:bg-surface-2"><Search size={18} /></button>
          <button type="button" onClick={() => { setMenu((o) => !o); setAll(false); }} aria-expanded={menu} aria-label="Your account" className="grid h-11 w-11 place-items-center rounded-full"><UserAvatar email={user?.email ?? ''} name={user?.fullName} avatarUrl={user?.avatarUrl} size={36} /></button>
        </div>
      </div>

      {all && (
        <div className="absolute inset-x-0 top-full max-h-[75vh] overflow-y-auto border-b border-line bg-surface px-4 py-5 shadow-2xl md:px-8">
          <p className="mb-4 text-sm text-muted">Drag a screen up to the bar to pin it. Drag pinned screens sideways to reorder them. Drop one here to unpin it.</p>
          <Drop id="unpin" accepts={['nav']} onDrop={(i) => unpin(i.id)} className="grid gap-6 rounded-xl [grid-template-columns:repeat(auto-fit,minmax(210px,1fr))]">
            {groups.map((g) => (
              <div key={g.key}>
                <h2 className="mb-2.5 text-[13px] font-bold text-ink">{g.label}</h2>
                <div className="flex flex-wrap gap-1.5">
                  {g.items.map((i) => i.to
                    ? <Pin key={i.to} to={i.to} label={i.label} active={navMatches(location.pathname, i.to)} onGo={() => setAll(false)} />
                    : <a key={i.href} href={i.href} target="_blank" rel="noreferrer" className="inline-flex min-h-9 items-center rounded-[10px] bg-brand-soft px-3 text-sm font-semibold text-ink">{i.label}</a>)}
                </div>
              </div>
            ))}
          </Drop>
        </div>
      )}

      {menu && (
        <div className="absolute right-4 top-full w-72 rounded-2xl border border-line bg-surface p-2 shadow-2xl md:right-8">
          <div className="truncate px-3 py-2 text-[13px] text-muted">{user?.email}</div>
          {canReveal && <button type="button" className={item} onClick={toggle}>{revealed ? <Eye size={17} /> : <EyeOff size={17} />}{revealed ? 'Hide financials' : 'Show financials'}</button>}
          <button type="button" className={item} onClick={() => setTheme(mode === 'dark' ? 'light' : 'dark')}>{mode === 'dark' ? <Sun size={17} /> : <Moon size={17} />}{mode === 'dark' ? 'Light colors' : 'Dark colors'}</button>
          <button type="button" className={item} onClick={() => { setMenu(false); navigate('/settings'); }}><Settings size={17} />Settings</button>
          <button type="button" className={item} onClick={() => setNewLook(false)}><PanelLeft size={17} />Back to the classic look</button>
          <button type="button" className={item} onClick={() => void signOut()}><LogOut size={17} />Sign out</button>
        </div>
      )}
      {palette && createPortal(<CommandPalette groups={groups} onClose={() => setPalette(false)} />, document.body)}
    </header>
  );
}
