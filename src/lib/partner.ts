/**
 * Partner access — role='partner' in authorized_users.
 *
 * An outside delivery partner (first: the Fondation de France team) gets the
 * delivery surface only: Concierge, Current Projects, Project Plans, Delivery
 * Home, Candidates and their own time. No financials, no people data (rosters,
 * team allocations, other people's time or leave, the staff list), no staffing
 * or recruiting operations, no admin. The database enforces the people and
 * commercial tables separately (see the partner_role migration); this file is
 * the app-side lockdown so screens and links never offer the rest.
 */
import type { NavGroup } from './navConfig';
import { useAuthStore } from '../store/useAuthStore';
import { Gauge, FolderKanban, ListChecks, Headset, Contact, Timer, CalendarCheck, PhoneCall } from 'lucide-react';

/** Paths a partner may open. Anything else redirects to /concierge. */
const PARTNER_PATH_PREFIXES = [
  '/concierge',
  '/projects',
  '/project-plans',
  '/delivery-home',
  '/candidates',
  '/my-time',
  '/leave',
  '/dialer',
  '/settings',
];

export function isPartnerPathAllowed(path: string): boolean {
  return PARTNER_PATH_PREFIXES.some((p) => path === p || path.startsWith(p + '/'));
}

/** Concierge tabs a partner never sees. */
export const PARTNER_HIDDEN_CONCIERGE_TABS = new Set<string>(['billing']);

export const PARTNER_HOME = '/concierge';

/** The partner's whole sidebar. */
export const PARTNER_NAV: NavGroup[] = [
  {
    key: 'delivery', label: 'Delivery', tagline: 'Concierge, projects and plans', accent: 'indigo', icon: Headset,
    roles: ['admin', 'manager', 'employee'],
    items: [
      { to: '/concierge',     icon: Headset,      label: 'Concierge',        desc: 'Accounts, tickets, AI incident analysis and fix review' },
      { to: '/projects',      icon: FolderKanban, label: 'Current Projects', desc: 'Projects in flight' },
      { to: '/project-plans', icon: ListChecks,   label: 'Project Plans',    desc: 'Plans, issues, check-ins, documents' },
      { to: '/delivery-home', icon: Gauge,        label: 'Delivery Home',    desc: 'Flags, issues and upcoming meetings' },
      { to: '/dialer',        icon: PhoneCall,    label: 'Dialer',           desc: 'Outbound calling with AI call notes', keywords: 'phone call softphone' },
    ],
  },
  {
    key: 'talent', label: 'Resumes', tagline: 'Resume database', accent: 'violet', icon: Contact,
    roles: ['admin', 'manager', 'employee'],
    items: [
      { to: '/candidates', icon: Contact, label: 'Candidates', desc: 'Resume database with Ask Claude search', keywords: 'resume cv pool skills' },
    ],
  },
  {
    key: 'mywork', label: 'My Work', tagline: 'Your time and leave', accent: 'sky', icon: Timer,
    roles: ['admin', 'manager', 'employee'],
    items: [
      { to: '/my-time', icon: Timer,         label: 'My Time', desc: 'Log your own time', keywords: 'timesheet' },
      { to: '/leave',   icon: CalendarCheck, label: 'Leave',   desc: 'Request and track your leave', keywords: 'pto vacation' },
    ],
  },
];


/** True when the signed-in user is an outside delivery partner. */
export function useIsPartner(): boolean {
  return useAuthStore((s) => s.currentUser?.role === 'partner');
}
