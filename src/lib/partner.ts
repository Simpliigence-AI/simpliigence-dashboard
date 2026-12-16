/**
 * Partner access — role='partner' in authorized_users.
 *
 * An outside delivery partner (first: the Fondation de France team) gets the
 * delivery surface only: Tickets (Concierge), Current Projects, Project Plans,
 * Delivery Home, the FDF Team page, their own time and the Dialer. No financials, no people data (rosters,
 * team allocations, other people's time or leave, the staff list), no staffing
 * or recruiting operations, no admin. The database enforces the people and
 * commercial tables separately (see the partner_role migration); this file is
 * the app-side lockdown so screens and links never offer the rest.
 */
import type { NavGroup } from './navConfig';
import { useAuthStore } from '../store/useAuthStore';
import { Gauge, FolderKanban, ListChecks, Headset, Users, Timer, CalendarCheck, PhoneCall } from 'lucide-react';

/** Paths a partner may open. Anything else redirects to /concierge. */
const PARTNER_PATH_PREFIXES = [
  '/concierge',
  '/projects',
  '/project-plans',
  '/delivery-home',
  '/equipe',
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

/** The partner's whole sidebar (order per Raghu, 13 Dec: Tickets first, Dialer last). */
export const PARTNER_NAV: NavGroup[] = [
  {
    key: 'delivery', label: 'Livraison', tagline: 'Tickets, projets et plans', accent: 'indigo', icon: Headset,
    roles: ['admin', 'manager', 'employee'],
    items: [
      { to: '/concierge',     icon: Headset,      label: 'Tickets',          desc: 'Incidents, changements et bugs : analyse, correction et suivi', keywords: 'incidents tickets concierge' },
      { to: '/projects',      icon: FolderKanban, label: 'Current Projects', desc: 'Projects in flight' },
      { to: '/project-plans', icon: ListChecks,   label: 'Project Plans',    desc: 'Plans, issues, check-ins, documents' },
      { to: '/delivery-home', icon: Gauge,        label: 'Delivery Home',    desc: 'Flags, issues and upcoming meetings' },
    ],
  },
  {
    key: 'team', label: 'Équipe', tagline: 'L’équipe Simpliigence pour la FDF', accent: 'violet', icon: Users,
    roles: ['admin', 'manager', 'employee'],
    items: [
      { to: '/equipe', icon: Users, label: 'Équipe', desc: 'Profils, CV et disponibilités', keywords: 'team cv resume availability' },
    ],
  },
  {
    key: 'mywork', label: 'Mon travail', tagline: 'Votre temps et vos congés', accent: 'sky', icon: Timer,
    roles: ['admin', 'manager', 'employee'],
    items: [
      { to: '/my-time', icon: Timer,         label: 'My Time', desc: 'Log your own time', keywords: 'timesheet' },
      { to: '/leave',   icon: CalendarCheck, label: 'Leave',   desc: 'Request and track your leave', keywords: 'pto vacation' },
    ],
  },
  {
    key: 'calls', label: 'Appels', tagline: 'Téléphonie', accent: 'emerald', icon: PhoneCall,
    roles: ['admin', 'manager', 'employee'],
    items: [
      { to: '/dialer', icon: PhoneCall, label: 'Dialer', desc: 'Outbound calling with AI call notes', keywords: 'phone call softphone' },
    ],
  },
];


/** True when the signed-in user is an outside delivery partner. */
export function useIsPartner(): boolean {
  return useAuthStore((s) => s.currentUser?.role === 'partner');
}
