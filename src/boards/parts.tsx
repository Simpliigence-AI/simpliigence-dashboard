/** Building blocks for the boards: heading, stage columns, cards, and the small dialog. */
import { useEffect, useRef, type ReactNode } from 'react';
import { ArrowRight } from 'lucide-react';
import { Drag, Drop } from './dnd';
import { initials } from './initials';
import type { CarryItem, CarryKind } from '../store/useCarryStore';

export function BoardHead({ title, sub, children }: { title: string; sub: string; children?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end gap-x-6 gap-y-3">
      <div className="min-w-0 flex-1 basis-96">
        <h1 className="text-[2.1rem] font-bold leading-tight tracking-[-0.02em] text-ink">{title}</h1>
        <div aria-hidden className="mt-2 mb-2.5 h-[3px] w-16 bg-[#FFB422]" />
        <p className="text-[0.95rem] text-muted">{sub}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </header>
  );
}

const TILE = { navy: 'bg-[#0E2340] text-white', blue: 'bg-[#1F4A90] text-white', amber: 'bg-[#FFB422] text-[#0E2340]' } as const;
export type TileTone = keyof typeof TILE;
export function Tile({ text, tone = 'blue', size = 'sm' }: { text: string; tone?: TileTone; size?: 'sm' | 'md' }) {
  return <span aria-hidden className={`grid shrink-0 place-items-center rounded-lg font-bold ${TILE[tone]} ${size === 'sm' ? 'h-7 w-7 text-[11px]' : 'h-9 w-9 text-xs'}`}>{initials(text)}</span>;
}

/** A person, project or profile that can be picked up; also a drop target when given one. */
export function Chip({ item, tone, meta, drop, disabled }: {
  item: CarryItem; tone?: TileTone; meta?: string; disabled?: boolean;
  drop?: { accepts: CarryKind[]; onDrop: (i: CarryItem) => void | Promise<void> };
}) {
  const body = (
    <Drag item={item} disabled={disabled} className="flex items-center gap-2.5 rounded-xl bg-surface py-1.5 pl-1.5 pr-3.5 shadow-[0_1px_3px_rgba(22,52,101,.12)]">
      <Tile text={item.label} tone={tone} size="md" />
      <span className="min-w-0 text-[13px] font-semibold leading-tight text-ink">{item.label}{meta && <span className="block font-medium text-muted">{meta}</span>}</span>
    </Drag>
  );
  return drop ? <Drop id={`chip:${item.kind}:${item.id}`} accepts={drop.accepts} onDrop={drop.onDrop} className="rounded-xl">{body}</Drop> : body;
}

export function Strip({ label, children }: { label: string; children: ReactNode }) {
  return <div className="mb-5 flex flex-wrap items-center gap-2.5"><span className="mr-1 text-sm font-bold text-ink">{label}</span>{children}</div>;
}

/** Stages as stops on one line, each with a column of cards under it. */
export function Line({ children, min = 214 }: { children: ReactNode; min?: number }) {
  return (
    <div className="-mx-4 overflow-x-auto px-4 pb-3 md:-mx-8 md:px-8">
      <div className="grid gap-3" style={{ gridAutoFlow: 'column', gridAutoColumns: `minmax(${min}px, 1fr)` }}>{children}</div>
    </div>
  );
}
export function Stop({ id, name, count, last, accepts, onDrop, disabled, children }: {
  id: string; name: string; count: number; last?: boolean; accepts: CarryKind[]; onDrop: (i: CarryItem) => void | Promise<void>; disabled?: boolean; children: ReactNode;
}) {
  return (
    <section aria-label={`${name}, ${count}`} className="min-w-0">
      <div className="relative flex h-10 items-start justify-between text-sm font-bold text-ink">
        <span>{name}</span><span className="pr-1.5 tabular-nums text-muted">{count}</span>
        <span aria-hidden className={`absolute bottom-[9px] left-0 h-[3px] bg-[#C7D9F3] ${last ? 'right-0' : '-right-3'}`} />
        <span aria-hidden className={`absolute bottom-1 left-0 h-[13px] w-[13px] rounded-full ${last ? 'bg-[#FFB422]' : 'bg-[#1F4A90]'}`} />
      </div>
      <Drop id={id} accepts={accepts} onDrop={onDrop} disabled={disabled} className="flex max-h-[64vh] min-h-[340px] flex-col gap-2 overflow-y-auto rounded-2xl bg-surface-2 p-2">{children}</Drop>
    </section>
  );
}

const PILL = { bad: 'bg-[#FBE9E8] text-[#A32E25]', warn: 'bg-[#FBF3DC] text-[#7A5A00]', good: 'bg-[#E7F5EE] text-[#12693F]', info: 'bg-[#E9EDF4] text-[#1F4A90]' } as const;
export type PillTone = keyof typeof PILL;
export const Pill = ({ tone, children }: { tone: PillTone; children: ReactNode }) => (
  <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold leading-none ${PILL[tone]}`}>{children}</span>
);

export function WorkCard({ item, top, tone, title, onOpen, next, disabled, children }: {
  item: CarryItem; top: string; tone?: TileTone; title: string; onOpen?: () => void; next?: { label: string; go: () => void }; disabled?: boolean; children?: ReactNode;
}) {
  return (
    <Drag item={item} disabled={disabled} className="rounded-xl bg-surface p-3 shadow-[0_1px_3px_rgba(22,52,101,.12)] transition-shadow hover:shadow-[0_12px_28px_rgba(22,52,101,.16)]">
      <div className="mb-2 flex items-center gap-2">
        <Tile text={top} tone={tone} />
        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-muted" title={top}>{top}</span>
        {next && !disabled && (
          <button type="button" onClick={next.go} onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} title={next.label} aria-label={`${next.label}: ${title}`}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-brand-soft text-primary hover:bg-primary hover:text-white"><ArrowRight size={15} /></button>
        )}
      </div>
      {onOpen
        ? <button type="button" onClick={onOpen} onKeyDown={(e) => e.stopPropagation()} className="mb-2 block text-left text-sm font-semibold leading-snug text-ink hover:text-primary hover:underline">{title}</button>
        : <div className="mb-2 text-sm font-semibold leading-snug text-ink">{title}</div>}
      <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-muted">{children}</div>
    </Drag>
  );
}

export function SmallDialog({ title, onClose, onSave, saveLabel, children }: { title: string; onClose: () => void; onSave: () => void; saveLabel: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} onClose={onClose} className="m-auto w-full max-w-md rounded-2xl bg-surface p-6 text-ink shadow-2xl backdrop:bg-[#0E2340]/55">
      <form method="dialog" onSubmit={(e) => { e.preventDefault(); onSave(); }}>
        <h2 className="mb-4 text-lg font-bold">{title}</h2>
        {children}
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-11 rounded-[10px] px-4 text-sm font-semibold text-muted hover:bg-surface-2">Cancel</button>
          <button type="submit" className="h-11 rounded-[10px] bg-primary px-5 text-sm font-semibold text-white hover:bg-primary-dark">{saveLabel}</button>
        </div>
      </form>
    </dialog>
  );
}
