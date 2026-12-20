/**
 * Two guards against losing work, for any page or panel.
 *
 * useUnsavedChanges(dirty)  — while `dirty`, closing or reloading the tab asks first, and so
 *                             does leaving the page inside the app (sidebar link, ⌘K, back).
 * usePersistentState(key)   — useState that survives the page being unmounted and remounted
 *                             (auth refresh, lazy-route reload, switching tabs and back) by
 *                             keeping its value in sessionStorage for this browser tab.
 */
import { useCallback, useEffect, useState } from 'react';
import { useBlocker } from 'react-router-dom';

export function useUnsavedChanges(dirty: boolean, message = 'You have unsaved changes. Leave anyway?') {
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = message; };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty, message]);

  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    dirty && currentLocation.pathname !== nextLocation.pathname);

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (window.confirm(message)) blocker.proceed();
    else blocker.reset();
  }, [blocker, message]);
}

export function usePersistentState<T>(key: string, initial: T): [T, (v: T | ((prev: T) => T)) => void, () => void] {
  const storageKey = `draft:${key}`;
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = window.sessionStorage.getItem(storageKey);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch { return initial; }
  });
  useEffect(() => {
    try { window.sessionStorage.setItem(storageKey, JSON.stringify(value)); } catch { /* full or private mode: keep in memory */ }
  }, [storageKey, value]);
  const clear = useCallback(() => {
    try { window.sessionStorage.removeItem(storageKey); } catch { /* ignore */ }
  }, [storageKey]);
  return [value, setValue, clear];
}
