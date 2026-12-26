/**
 * Whether the viewer is on the Account Management access list (migration 089). Asked once per
 * session; the database enforces it either way. A stalled server is retried, not read as "no".
 */
import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import { useAuthStore } from '../store/useAuthStore';

const RETRY_MS = [1000, 2000, 4000, 8000, 15000];
const cache = new Map<string, Promise<boolean>>();

function ask(email: string): Promise<boolean> {
  let p = cache.get(email);
  if (!p) {
    p = (async () => {
      const { data, error } = await supabase.rpc('can_view_accounts');
      if (error) throw new Error(error.message);
      return data === true;
    })().catch((e) => { cache.delete(email); throw e; });
    cache.set(email, p);
  }
  return p;
}

export function useAccountsAccess(): { allowed: boolean; loading: boolean } {
  const email = useAuthStore((s) => s.currentUser?.email?.toLowerCase() ?? null);
  const [state, setState] = useState({ allowed: false, loading: true });
  useEffect(() => {
    if (!email) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = (n: number) => {
      ask(email)
        .then((allowed) => { if (alive) setState({ allowed, loading: false }); })
        .catch(() => {
          if (!alive) return;
          if (n < RETRY_MS.length) timer = setTimeout(() => load(n + 1), RETRY_MS[n]);
          else setState({ allowed: false, loading: false });
        });
    };
    load(0);
    return () => { alive = false; clearTimeout(timer); };
  }, [email]);
  return state;
}
