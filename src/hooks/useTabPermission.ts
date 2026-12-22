/**
 * useTabPermission(tabKey) — the same verdict RLS reaches, fetched once per
 * tab per session through the tab_permission() SQL function.
 *
 * The UI uses it to hide the nav item and the edit controls; RLS is still
 * what actually enforces it, so a stale answer here can only mean a button
 * that fails with a clear error, never data the user shouldn't see.
 */
import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import { useAuthStore } from '../store/useAuthStore';

export interface TabPermission {
  canView: boolean;
  canEdit: boolean;
  canApprove: boolean;
  loading: boolean;
}

/** Waits between tries when the server doesn't answer. After the last, treat as no access. */
const RETRY_MS = [1000, 2000, 4000, 8000, 15000, 30000];

const cache = new Map<string, Promise<Omit<TabPermission, 'loading'>>>();

function fetchPermission(email: string, tabKey: string) {
  const key = `${email}|${tabKey}`;
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      const { data, error } = await supabase.rpc('tab_permission', { p_tab_key: tabKey });
      if (error) throw new Error(error.message);
      const row = Array.isArray(data) ? data[0] : data;
      return {
        canView: !!row?.can_view,
        canEdit: !!row?.can_edit,
        canApprove: !!row?.can_approve,
      };
    })().catch((e) => {
      cache.delete(key); // let the next mount retry
      throw e;
    });
    cache.set(key, p);
  }
  return p;
}

export function useTabPermission(tabKey: string): TabPermission {
  const email = useAuthStore((s) => s.currentUser?.email?.toLowerCase() ?? null);
  const [state, setState] = useState<TabPermission>({ canView: false, canEdit: false, canApprove: false, loading: true });

  useEffect(() => {
    let alive = true;
    if (!email) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = (n: number) => {
      fetchPermission(email, tabKey)
        .then((p) => { if (alive) setState({ ...p, loading: false }); })
        .catch(() => {
          if (!alive) return;
          // A stalled server is not "no access": pages redirect on that, so try again first.
          if (n < RETRY_MS.length) timer = setTimeout(() => load(n + 1), RETRY_MS[n]);
          else setState({ canView: false, canEdit: false, canApprove: false, loading: false });
        });
    };
    load(0);
    return () => { alive = false; clearTimeout(timer); };
  }, [email, tabKey]);

  return email ? state : { canView: false, canEdit: false, canApprove: false, loading: true };
}
