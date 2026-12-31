/** Drag and drop pieces shared by the top bar, the tray and every board. */
import { useDraggable, useDroppable } from '@dnd-kit/core';
import type { ReactNode } from 'react';
import { useCarryStore, type CarryItem, type CarryKind } from '../store/useCarryStore';
import type { DropData } from './collide';

export function Drag({ item, from, disabled, className = '', children, label }: {
  item: CarryItem; from?: 'tray'; disabled?: boolean; className?: string; children: ReactNode; label?: string;
}) {
  const { setNodeRef, listeners, attributes, isDragging } = useDraggable({ id: `${from ?? 'board'}:${item.kind}:${item.id}`, data: { item, from }, disabled, attributes: { role: 'group' } });
  return (
    <div ref={setNodeRef} {...(disabled ? {} : { ...attributes, ...listeners })} aria-label={label ?? item.label}
      className={`${disabled ? '' : 'cursor-grab touch-manipulation select-none active:cursor-grabbing'} ${isDragging ? 'opacity-35' : ''} ${className}`}>
      {children}
    </div>
  );
}

export function Drop({ id, accepts, onDrop, disabled, className = '', children }: {
  id: string; accepts: CarryKind[]; onDrop: (item: CarryItem) => void | Promise<void>; disabled?: boolean; className?: string; children?: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id, data: { accepts, onDrop } satisfies DropData, disabled });
  const kind = useCarryStore((s) => s.dragging?.kind);
  const ready = !disabled && !!kind && accepts.includes(kind);
  return (
    <div ref={setNodeRef} className={`${className} outline-2 -outline-offset-2 outline-dashed transition-[outline-color,background-color] ${
      ready && isOver ? 'outline-[#B87A00] !bg-[#FFB422]/25' : ready ? 'outline-[#E2B75A]' : 'outline-transparent'}`}>
      {children}
    </div>
  );
}
