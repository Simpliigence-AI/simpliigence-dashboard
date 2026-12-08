import { useCallback, useState } from 'react';

/** Collapsed / expanded state for a section, remembered in this browser under `key`. */
export function useCollapsed(key: string | undefined, initial = false): [boolean, () => void] {
  const storeKey = key ? `section-collapsed:${key}` : null;
  const [collapsed, setCollapsed] = useState(() => {
    if (!storeKey) return initial;
    try {
      const v = window.localStorage.getItem(storeKey);
      return v === null ? initial : v === '1';
    } catch { return initial; }
  });
  const toggle = useCallback(() => {
    setCollapsed((c) => {
      const next = !c;
      if (storeKey) { try { window.localStorage.setItem(storeKey, next ? '1' : '0'); } catch { /* ignore */ } }
      return next;
    });
  }, [storeKey]);
  return [collapsed, toggle];
}
