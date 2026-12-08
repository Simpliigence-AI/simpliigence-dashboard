import { createContext, useContext } from 'react';

/** What a ticket section offers the panel inside it: collapse it, or move it to its own window. */
export interface SectionControls {
  collapsed: boolean;
  toggle: () => void;
  popped: boolean;
  popOut: () => void;
  dock: () => void;
}

export const SectionContext = createContext<SectionControls | null>(null);
export const useSectionControls = () => useContext(SectionContext);

/** Collapse or expand every section of the open ticket at once. */
export const SECTIONS_EVENT = 'ticket-sections:set';
export function setAllSections(collapsed: boolean) {
  window.dispatchEvent(new CustomEvent(SECTIONS_EVENT, { detail: { collapsed } }));
}
