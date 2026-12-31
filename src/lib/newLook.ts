/**
 * The new look (Dec 2026): pinned screens across the top and a carry tray, in place of the sidebar.
 *
 * On by default for the owner; everyone else turns it on from the sidebar and can go back at any
 * time. Outside partners always keep their own branded sidebar. Choices are saved per browser,
 * like the start page and saved views.
 */
import { useSyncExternalStore } from 'react';
import { useAuthStore } from '../store/useAuthStore';
import { useIsOwner } from '../components/OwnerOnly';

const LOOK = 'new-look';
const subs = new Set<() => void>();
const read = (k: string) => { try { return window.localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string) => { try { window.localStorage.setItem(k, v); } catch { /* private mode */ } subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

export const setNewLook = (on: boolean) => write(LOOK, on ? 'on' : 'off');

export function useNewLook(): boolean {
  const pref = useSyncExternalStore(subscribe, () => read(LOOK));
  const role = useAuthStore((s) => s.currentUser?.role);
  const isOwner = useIsOwner();
  if (role === 'partner') return false;
  return pref ? pref === 'on' : isOwner;
}

/** A saved list (pinned screens, panel order), re-read by every component when it changes. */
export function useSavedList(name: string, fallback: string[]): [string[], (next: string[]) => void] {
  const raw = useSyncExternalStore(subscribe, () => read(`new-look:${name}`));
  let list = fallback;
  if (raw) { try { const v = JSON.parse(raw); if (Array.isArray(v)) list = v.filter((x) => typeof x === 'string'); } catch { /* keep the fallback */ } }
  return [list, (next) => write(`new-look:${name}`, JSON.stringify(next))];
}

/** Board or full page, remembered per screen. Boards come first. */
export function useBoardView(path: string): ['board' | 'full', (v: 'board' | 'full') => void] {
  const v = useSyncExternalStore(subscribe, () => read(`new-look:view:${path}`));
  return [v === 'full' ? 'full' : 'board', (next) => write(`new-look:view:${path}`, next)];
}

/** Move `id` to where `before` is (or to the end). */
export function placeBefore(list: string[], id: string, before?: string): string[] {
  const at = before ? list.indexOf(before) : -1;
  const next = list.filter((x) => x !== id);
  next.splice(at < 0 ? next.length : at, 0, id);
  return next;
}
