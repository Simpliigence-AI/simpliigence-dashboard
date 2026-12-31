/**
 * The nav groups the current viewer may see, after:
 *   1. role        — employee / manager (TA) / admin
 *   2. tab perms   — e.g. Project Plans for non-admin plan owners
 *      and the Account Management access list
 *   3. access matrix — items keyed to a page set to `none` are hidden
 *   4. financials  — Financials is removed entirely while "Financials hidden"
 *
 * Sidebar, ⌘K palette and Home all call this, so they always agree.
 */
import { useMemo } from 'react';
import { useAuthStore } from '../store/useAuthStore';
import { useAccessStore } from '../store/useAccessStore';
import { useIsOwner } from '../components/OwnerOnly';
import { useShowFinancials } from './usePageAccess';
import { useTabPermission } from './useTabPermission';
import { useAccountsAccess } from './useAccountsAccess';
import { normalizePageKey } from '../lib/pageCatalog';
import { NAV_GROUPS, type NavGroup, type NavRole } from '../lib/navConfig';
import { PARTNER_NAV } from '../lib/partner';
import { useNewLook } from '../lib/newLook';

export function useNavSections(): NavGroup[] {
  const role = useAuthStore((s) => s.currentUser?.role);
  const isAdmin = useAuthStore((s) => !!s.currentUser?.isAdmin);
  const currentEmail = useAuthStore((s) => s.currentUser?.email);
  const accessEntries = useAccessStore((s) => s.entries);
  const isOwner = useIsOwner();
  const showFinancials = useShowFinancials();
  const plansPerm = useTabPermission('project-plans');

  const accountsAllowed = useAccountsAccess().allowed;
  const newLook = useNewLook();

  const navRole: NavRole = isAdmin ? 'admin' : role === 'employee' ? 'employee' : 'manager';
  const tabAllowed: Record<string, boolean> = { 'project-plans': plansPerm.canView };

  return useMemo(() => {
    if (role === 'partner') return PARTNER_NAV;
    const email = (currentEmail ?? '').toLowerCase();
    const blockedByMatrix = (to: string | undefined) => {
      if (isOwner || !to) return false;
      const key = normalizePageKey(to);
      const row = accessEntries.find((e) => e.userEmail === email && e.pageKey === key);
      return row?.level === 'none';
    };
    return NAV_GROUPS
      .filter((g) => g.roles.includes(navRole))
      .map((g) => ({
        ...g,
        items: g.items.filter((item) => {
          if (item.newLook && !newLook) return false;
          if (item.roles && !item.roles.includes(navRole)) return false;
          if (item.tabKey && navRole !== 'admin' && !tabAllowed[item.tabKey]) return false;
          if (item.accountsList) return accountsAllowed; // its own list is the only gate
          if (item.financial && !showFinancials) return false;
          if (item.href) return true;
          return !blockedByMatrix(item.to);
        }),
      }))
      .filter((g) => g.items.length > 0);
    // tabAllowed is derived from plansPerm.canView
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role, navRole, plansPerm.canView, accountsAllowed, showFinancials, isOwner, currentEmail, accessEntries, newLook]);
}
