/**
 * What is being dragged, what sits in the carry tray, and the last action (for Undo).
 *
 * The payload is kept here rather than read back from dnd-kit, because switching screens in the
 * middle of a drag unmounts the card it came from.
 */
import { create } from 'zustand';

export type CarryKind = 'project' | 'person' | 'ticket' | 'role' | 'candidate' | 'time' | 'timeproject' | 'nav' | 'panel';
export interface CarryItem { kind: CarryKind; id: string; label: string; sub?: string }

export const CARRY_HINT: Partial<Record<CarryKind, string>> = {
  ticket: 'Drop on a status, a person or a day',
  project: 'Drop on a stage or a day',
  person: 'Drop on a project, ticket or pod',
  role: 'Drop on a stage',
  candidate: 'Drop on a role',
};
export const isCarryable = (k: CarryKind) => k in CARRY_HINT;

interface CarryState {
  dragging: (CarryItem & { from?: 'tray' }) | null;
  tray: CarryItem[];
  notice: { text: string; undo?: () => void | Promise<void>; error?: boolean } | null;
  setDragging: (d: CarryState['dragging']) => void;
  add: (i: CarryItem) => void;
  remove: (i: Pick<CarryItem, 'kind' | 'id'>) => void;
  say: (text: string, undo?: () => void | Promise<void>) => void;
  fail: (text: string) => void;
  clearNotice: () => void;
}

const KEY = 'new-look:tray';
const load = (): CarryItem[] => { try { return JSON.parse(window.sessionStorage.getItem(KEY) || '[]'); } catch { return []; } };
const save = (t: CarryItem[]) => { try { window.sessionStorage.setItem(KEY, JSON.stringify(t)); } catch { /* ignore */ } return t; };

export const useCarryStore = create<CarryState>((set) => ({
  dragging: null,
  tray: load(),
  notice: null,
  setDragging: (dragging) => set({ dragging }),
  add: (i) => set((s) => (s.tray.some((x) => x.kind === i.kind && x.id === i.id) ? s
    : { tray: save([...s.tray, { kind: i.kind, id: i.id, label: i.label, sub: i.sub }]) })),
  remove: (i) => set((s) => ({ tray: save(s.tray.filter((x) => !(x.kind === i.kind && x.id === i.id))) })),
  say: (text, undo) => set({ notice: { text, undo } }),
  fail: (text) => set({ notice: { text, error: true } }),
  clearNotice: () => set({ notice: null }),
}));
