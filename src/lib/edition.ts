/**
 * Build edition.
 *
 * The same code base ships two apps:
 *   - 'simpliigence' (default): the internal Delivery Cockpit.
 *   - 'fdf': the partner copy for the Fondation de France delivery team. It runs on
 *     its own Supabase project (never the internal one), signs in with email and
 *     password, and leaves out everything commercial: Financials, billing, rates,
 *     margins, the staffing / recruiting modules and the Dialer.
 *
 * Set with VITE_EDITION=fdf at build time.
 */
export type Edition = 'simpliigence' | 'fdf';

export const EDITION: Edition = import.meta.env.VITE_EDITION === 'fdf' ? 'fdf' : 'simpliigence';
export const IS_FDF = EDITION === 'fdf';

/** Routes (first path segment) that do not exist in the FDF edition. */
export const FDF_HIDDEN_ROUTES = new Set<string>([
  '/financials',
  '/margin-calculator',
  '/dialer',
  // Staffing, recruiting and T&M modules carry bill rates, vendor rates and margins.
  '/ta-daily-log', '/ta-metrics', '/candidates', '/screenings', '/hiring-radar',
  '/profile-format', '/india-hiring-forecast', '/vendors',
  '/india-staffing', '/india-demand-analytics', '/us-staffing', '/us-roster',
  '/tnm-accounts', '/open-bench',
]);

/** Nav groups left out of the FDF edition. */
export const FDF_HIDDEN_GROUPS = new Set<string>(['talent', 'india', 'global', 'apps']);

/** Concierge tabs left out of the FDF edition. */
export const FDF_HIDDEN_CONCIERGE_TABS = new Set<string>(['billing']);

export function isRouteHidden(path: string | undefined): boolean {
  if (!IS_FDF || !path) return false;
  for (const r of FDF_HIDDEN_ROUTES) {
    if (path === r || path.startsWith(r + '/') || path.startsWith(r + '?')) return true;
  }
  return false;
}

export const BRAND_SUBTITLE = IS_FDF ? 'Delivery Cockpit · FDF' : 'Delivery Cockpit';
