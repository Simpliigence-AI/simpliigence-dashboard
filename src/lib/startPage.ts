/**
 * Each person's start page: the first screen they land on when they open the cockpit.
 *
 * A recruiter wants India Demand, a PM Delivery Home, the Strategic Placement lead the
 * India roster, a Concierge engineer the ticket board. Roles alone (admin / manager /
 * employee) can't tell these apart, so the person picks it on Home. Saved in this
 * browser per user. Applied once per browser session, on the first visit to "/", so the
 * Dashboard link still works afterwards.
 */
const key = (userId: string) => `start-page:${userId}`;
const APPLIED = 'start-page:applied';

/** Suggested start pages, by the job people do. Only those the person can open are offered. */
export const START_PAGE_PRESETS: { to: string; label: string; who: string }[] = [
  { to: '/india-staffing', label: 'India Demand', who: 'Recruiters' },
  { to: '/delivery-home', label: 'Delivery Home', who: 'Project managers' },
  { to: '/projects?tab=roster', label: 'India T&M roster', who: 'Strategic Placement' },
  { to: '/concierge', label: 'Concierge tickets', who: 'Concierge engineers' },
  { to: '/', label: 'Dashboard', who: 'Leadership' },
  { to: '/my-time', label: 'My Time', who: 'Everyone' },
];

export function getStartPage(userId: string | undefined): string | null {
  if (!userId) return null;
  try { return window.localStorage.getItem(key(userId)); } catch { return null; }
}

export function setStartPage(userId: string, to: string | null) {
  try {
    if (to) window.localStorage.setItem(key(userId), to);
    else window.localStorage.removeItem(key(userId));
  } catch { /* private mode */ }
}

/** True the first time it's asked in this browser session; false after. */
export function takeStartPageTurn(): boolean {
  try {
    if (window.sessionStorage.getItem(APPLIED)) return false;
    window.sessionStorage.setItem(APPLIED, '1');
    return true;
  } catch { return false; }
}
