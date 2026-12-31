/**
 * Route gate for role='employee' users.
 *
 * When applied to the root index route, an employee landing on `/` is
 * redirected to `/my-time` (their only authorized page). Admins/managers
 * see the wrapped child unchanged.
 */
import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuthStore } from '../store/useAuthStore';
import { getStartPage, takeStartPageTurn } from '../lib/startPage';
import { useNewLook } from '../lib/newLook';

export function EmployeeRedirect({ children }: { children: React.ReactNode }) {
  const role = useAuthStore((s) => s.currentUser?.role);
  const loading = useAuthStore((s) => s.loading);

  // Cold start only — a background refresh must not unmount the page.
  if (loading && !role) return null; // wait for auth profile before deciding
  if (role === 'employee') return <Navigate to="/my-time" replace />;
  if (role === 'partner') return <Navigate to="/concierge" replace />;
  return <StartPage>{children}</StartPage>;
}

/** First visit to "/" in a browser session goes to the person's chosen start page (lib/startPage). */
function StartPage({ children }: { children: React.ReactNode }) {
  const userId = useAuthStore((s) => s.currentUser?.id);
  const newLook = useNewLook();
  // Decided once on mount: a later re-render must not redirect the Dashboard away.
  const [target] = useState(() => {
    const to = getStartPage(userId) ?? (newLook ? '/today' : null);
    return to && to !== '/' && takeStartPageTurn() ? to : null;
  });
  if (target) return <Navigate to={target} replace />;
  return <>{children}</>;
}
