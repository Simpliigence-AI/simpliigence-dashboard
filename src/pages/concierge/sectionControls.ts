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
export function setAllSections(collapsed: boolean, ids?: string[]) {
  window.dispatchEvent(new CustomEvent(SECTIONS_EVENT, { detail: { collapsed, ids } }));
}

/** Expand one section of the open ticket and scroll it into view. */
export const OPEN_SECTION_EVENT = 'ticket-sections:open';
export function openSection(id: string) {
  window.dispatchEvent(new CustomEvent(OPEN_SECTION_EVENT, { detail: { id } }));
  window.setTimeout(() => document.getElementById(`ts-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
}
