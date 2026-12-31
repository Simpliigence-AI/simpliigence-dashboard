import { useState, useEffect, Suspense, type ComponentType } from 'react';
import { isPartnerPathAllowed, PARTNER_HOME } from '../lib/partner';
import { startPartnerFrench } from '../lib/partnerFrench';
import { Outlet, useLocation, Navigate } from 'react-router-dom';
import { Menu, PanelLeftOpen } from 'lucide-react';
import { Sidebar } from './Sidebar';
import { DemoBanner } from '../components/DemoBanner';
import { RouteTracker } from '../components/RouteTracker';
import { useAuthStore } from '../store/useAuthStore';
import { useStaffingStore } from '../store/useStaffingStore';
import { useTimeMode } from '../hooks/useTimeMode';
import { FeedbackButton } from '../components/FeedbackButton';
import { useSidebarWidth } from '../hooks/useSidebarWidth';
import { AiJobsTray } from '../components/ai/AiJobsTray';
import { lazyWithReload } from '../lib/lazyWithReload';
import { useBoardView, useNewLook } from '../lib/newLook';

const NewLookShell = lazyWithReload(() => import('./newlook/NewLookShell'));
/** New look: screens that open as a drag-and-drop board, with the full page one click away. */
const BOARDS: Record<string, ComponentType> = {
  '/projects': lazyWithReload(() => import('../boards/ProjectsBoard')),
  '/concierge': lazyWithReload(() => import('../boards/ConciergeBoard')),
  '/india-staffing': lazyWithReload(() => import('../boards/IndiaBoard')),
  '/my-time': lazyWithReload(() => import('../boards/TimeBoard')),
};
const NEW_LOOK_PATHS = new Set(['/today', '/pod-floor', '/runway']);

/** Paths that role='employee' is allowed to visit. Anything else redirects
 *  them to /my-time. Keeps the URL-typing escape hatch closed without having
 *  to wrap every route individually with RoleOnly. */
const EMPLOYEE_ALLOWED_PATHS = new Set<string>(['/today', '/my-time', '/leave', '/concierge', '/account-management']);

const SIDEBAR_KEY = 'sidebar-collapsed';
const SIDEBAR_HIDDEN_KEY = 'sidebar-hidden';

/**
 * Responsive shell.
 *  - Desktop (md+): fixed sidebar at left, 320px wide by default and
 *    drag-to-resize from its right edge (see useSidebarWidth; collapsible to
 *    76px). Main has a matching left margin (via --sidebar-w) so nothing
 *    slides under it.
 *  - Mobile (<md):  sidebar is off-canvas by default; a hamburger button
 *    over the content opens it as a drawer with a tap-to-dismiss backdrop.
 *    Main content has no left margin and uses the full viewport width.
 */
/** Shown for the split second a page's code chunk is downloading. */
function PageSkeleton() {
  return (
    <div className="animate-pulse space-y-4" aria-busy="true" aria-label="Loading page">
      <div className="h-7 w-56 rounded-md bg-surface-2" />
      <div className="h-4 w-80 rounded bg-surface-2" />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 pt-2">
        {[0, 1, 2, 3].map((i) => <div key={i} className="h-20 rounded-xl bg-surface-2" />)}
      </div>
      <div className="h-72 rounded-xl bg-surface-2" />
    </div>
  );
}

export default function AppLayout() {
  // App-wide time-of-day theme: light 06:00–18:00, dark otherwise.
  // The hook sets `<html data-mode="…">` and CSS in index.css takes care of
  // flipping every semantic token (--color-paper / --color-surface / …).
  useTimeMode();

  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(SIDEBAR_KEY) === 'true'; } catch { return false; }
  });
  const [mobileOpen, setMobileOpen] = useState(false);
  /** Desktop: the menu slid fully away, for more room. Ctrl/⌘+B toggles it. */
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(SIDEBAR_HIDDEN_KEY) === 'true'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem(SIDEBAR_HIDDEN_KEY, String(hidden)); } catch { /* ignore */ }
  }, [hidden]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        const t = e.target as HTMLElement | null;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        e.preventDefault();
        setHidden((h) => !h);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const sidebarWidth = useSidebarWidth();
  const location = useLocation();
  const role = useAuthStore((s) => s.currentUser?.role);
  // Partner accounts (FDF) see the whole app in French; staff stay in English.
  useEffect(() => {
    if (role === 'partner') {
      const prev = document.title;
      document.title = 'FDF Delivery Platform · powered by Simpliigence';
      const stop = startPartnerFrench();
      return () => { stop(); document.title = prev; };
    }
  }, [role]);
  const authLoading = useAuthStore((s) => s.loading);
  const hasProfile = useAuthStore((s) => s.currentUser !== null);
  // Block the page ONLY on a cold start. A background profile refresh (which
  // Supabase triggers on tab focus and on every token refresh) must never
  // unmount <Outlet /> — that is what wiped in-progress edits.
  const gateOnAuth = authLoading && !hasProfile;
  // Candidate profiles (~6k) load in the background after the shell is up.
  const candidatesLoaded = useStaffingStore((s) => s.candidatesLoaded);
  const needsCandidates = /^\/(india-staffing|candidates|ta-metrics|india-demand-analytics|screenings)/.test(location.pathname);

  // Hard lockdown: role='employee' may only visit EMPLOYEE_ALLOWED_PATHS.
  // Any other URL (typed, bookmarked, deep-linked) bounces back to /my-time.
  // Exception: /project-plans/* — BAs and project leads are role='employee'
  // but own plans. Those pages check the 'project-plans' tab themselves and
  // bounce anyone without it.
  const isEmployeeBlocked =
    role === 'employee' &&
    !EMPLOYEE_ALLOWED_PATHS.has(location.pathname) &&
    !location.pathname.startsWith('/project-plans');

  useEffect(() => {
    try { localStorage.setItem(SIDEBAR_KEY, String(collapsed)); } catch {}
  }, [collapsed]);

  const newLook = useNewLook();
  const isAdmin = useAuthStore((s) => !!s.currentUser?.isAdmin);
  const [boardView, setBoardView] = useBoardView(location.pathname);
  // A link with a query (?ticket=, ?tab=, ?account=) is aimed at the full page.
  const Board = newLook && !location.search && (location.pathname !== '/projects' || isAdmin) ? BOARDS[location.pathname] : undefined;

  // Close the mobile drawer whenever the route changes
  useEffect(() => { setMobileOpen(false); }, [location.pathname]);

  const page = gateOnAuth ? (
            <div className="text-sm text-muted/70 text-center py-20">Checking permissions…</div>
          ) : !newLook && NEW_LOOK_PATHS.has(location.pathname) ? (
            <Navigate to="/home" replace />
          ) : isEmployeeBlocked ? (
            <Navigate to="/my-time" replace />
          ) : role === 'partner' && !isPartnerPathAllowed(location.pathname) ? (
            <Navigate to={PARTNER_HOME} replace />
          ) : (
            <Suspense fallback={<PageSkeleton />}>
              {Board && boardView === 'board' ? <Board /> : <Outlet />}
            </Suspense>
          );

  const floating = (
    <>
        <FeedbackButton />
        {needsCandidates && !candidatesLoaded && (
          <div role="status" className="fixed bottom-[calc(var(--dock-h,0px)+1rem)] right-4 z-20 inline-flex items-center gap-2 rounded-full border border-line bg-surface px-3.5 py-2 text-xs font-semibold text-ink/80 shadow-lg">
            <span className="h-3 w-3 animate-spin rounded-full border-2 border-primary border-t-transparent" /> Loading candidate profiles…
          </div>
        )}
        <AiJobsTray />
    </>
  );

  if (newLook) {
    return (
      <Suspense fallback={<div className="p-8"><PageSkeleton /></div>}>
        <NewLookShell board={(!!Board && boardView === 'board') || NEW_LOOK_PATHS.has(location.pathname)}>
          <RouteTracker />
          <main>
            <DemoBanner />
            <div className="p-4 md:px-8 md:pb-8 md:pt-6">
              {Board && (
                <div role="group" aria-label="How to show this screen" className="mb-4 flex w-fit gap-1 rounded-xl bg-surface-2 p-1">
                  {(['board', 'full'] as const).map((v) => (
                    <button key={v} type="button" aria-pressed={boardView === v} onClick={() => setBoardView(v)}
                      className={`h-9 rounded-lg px-3.5 text-[13px] font-semibold ${boardView === v ? 'bg-surface text-ink shadow-sm' : 'text-muted hover:text-ink'}`}>{v === 'board' ? 'Board' : 'Full page'}</button>
                  ))}
                </div>
              )}
              {page}
            </div>
            {floating}
          </main>
        </NewLookShell>
      </Suspense>
    );
  }

  return (
    <div className="flex min-h-screen" style={{ '--sidebar-w': `${sidebarWidth.width}px` } as React.CSSProperties}>
      <RouteTracker />

      {/* Mobile backdrop */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/40 md:hidden"
          onClick={() => setMobileOpen(false)}
          aria-hidden="true"
        />
      )}

      <Sidebar
        collapsed={collapsed}
        onToggle={() => setCollapsed(!collapsed)}
        mobileOpen={mobileOpen}
        onMobileClose={() => setMobileOpen(false)}
        resize={sidebarWidth}
        hidden={hidden}
        onHide={() => setHidden(true)}
      />

      <main className={`flex-1 min-w-0 ml-0 ${hidden ? 'md:ml-0' : collapsed ? 'md:ml-[76px]' : 'md:ml-[var(--sidebar-w)]'} ${sidebarWidth.resizing ? '' : 'transition-[margin] duration-300 ease-in-out'}`}>
        <DemoBanner />

        {/* Mobile hamburger — overlays the content area, only visible on <md */}
        <button
          type="button"
          onClick={() => setMobileOpen(true)}
          className="md:hidden fixed top-3 left-3 z-20 inline-flex items-center justify-center w-10 h-10 rounded-lg bg-surface shadow-md border border-line text-ink/80 hover:bg-surface-2/70"
          aria-label="Open menu"
        >
          <Menu size={18} />
        </button>

        {/* Desktop: bring the hidden menu back */}
        {hidden && (
          <button
            type="button"
            onClick={() => setHidden(false)}
            title="Show the menu (Ctrl/⌘+B)"
            className="hidden md:inline-flex fixed top-3 left-3 z-20 items-center justify-center w-10 h-10 rounded-lg bg-surface shadow-md border border-line text-ink/80 hover:bg-surface-2/70"
            aria-label="Show menu"
          >
            <PanelLeftOpen size={18} />
          </button>
        )}

        <div className={`p-4 pt-16 md:p-6 md:pt-6 lg:p-8 bg-surface min-h-screen ${hidden ? 'md:pl-16 lg:pl-16' : ''}`}>
          {page}
        </div>
        {floating}
      </main>
    </div>
  );
}
