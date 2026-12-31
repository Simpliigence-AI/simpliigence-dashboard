/** Which drop target a dragged card lands on. */
import { pointerWithin, rectIntersection, type CollisionDetection } from '@dnd-kit/core';
import { useCarryStore, type CarryItem, type CarryKind } from '../store/useCarryStore';

export interface DropData { accepts: CarryKind[]; onDrop?: (item: CarryItem) => void | Promise<void> }

/** Only targets that take the dragged kind count, and the smallest one under the pointer wins,
 *  so a card inside a column beats the column. */
export const collide: CollisionDetection = (args) => {
  const kind = useCarryStore.getState().dragging?.kind;
  const droppableContainers = args.droppableContainers.filter((c) => {
    const d = c.data.current as DropData | undefined;
    return !!kind && !!d?.accepts?.includes(kind);
  });
  const next = { ...args, droppableContainers };
  const hits = args.pointerCoordinates ? pointerWithin(next) : rectIntersection(next);
  const area = (id: string | number) => { const r = args.droppableRects.get(id); return r ? r.width * r.height : Infinity; };
  return [...hits].sort((a, b) => area(a.id) - area(b.id));
};
