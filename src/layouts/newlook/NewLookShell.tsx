/**
 * The new look's frame: pinned screens across the top, the page, and the carry tray.
 *
 * One DndContext wraps all of it, so a card can be dragged from any board onto a pinned screen.
 * Holding it there for half a second opens that screen with the card still in hand.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { DndContext, DragOverlay, KeyboardSensor, MeasuringStrategy, PointerSensor, useSensor, useSensors, type DragEndEvent, type DragOverEvent, type DragStartEvent } from '@dnd-kit/core';
import { X } from 'lucide-react';
import { collide, type DropData } from '../../boards/collide';
import { Drag, Drop } from '../../boards/dnd';
import { CARRY_HINT, isCarryable, useCarryStore, type CarryItem, type CarryKind } from '../../store/useCarryStore';
import { TopBar } from './TopBar';

const HOLD_MS = 550;
const ANY: CarryKind[] = ['project', 'person', 'ticket', 'role', 'candidate'];

export default function NewLookShell({ children, board }: { children: ReactNode; board: boolean }) {
  const { dragging, tray, notice, setDragging, add, remove, clearNotice, fail } = useCarryStore();
  const navigate = useNavigate();
  const location = useLocation();
  const hold = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [undoing, setUndoing] = useState(false);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor));
  const showTray = board || tray.length > 0 || !!notice || (!!dragging && isCarryable(dragging.kind));

  // Floating buttons and toasts elsewhere in the app sit above the tray (--dock-h in index.css).
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.look = 'new';
    return () => { delete root.dataset.look; delete root.dataset.dock; };
  }, []);
  useEffect(() => { document.documentElement.dataset.dock = showTray ? 'on' : 'off'; }, [showTray]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(clearNotice, notice.undo ? 12_000 : 7_000);
    return () => clearTimeout(t);
  }, [notice, clearNotice]);

  const start = (e: DragStartEvent) => { const d = e.active.data.current as { item: CarryItem; from?: 'tray' }; setDragging({ ...d.item, from: d.from }); };
  const over = (e: DragOverEvent) => {
    clearTimeout(hold.current);
    const id = String(e.over?.id ?? '');
    const kind = useCarryStore.getState().dragging?.kind;
    if (!id.startsWith('screen:') || !kind || !isCarryable(kind)) return;
    const to = id.slice(7);
    if (to !== location.pathname) hold.current = setTimeout(() => navigate(to), HOLD_MS);
  };
  const end = async (e: DragEndEvent) => {
    clearTimeout(hold.current);
    const item = useCarryStore.getState().dragging;
    setDragging(null);
    const drop = (e.over?.data.current as DropData | undefined)?.onDrop;
    if (!item || !drop || (e.over?.id === 'tray' && item.from === 'tray')) return;
    try {
      await drop(item);
      if (item.from === 'tray' && e.over?.id !== 'tray' && !String(e.over?.id).startsWith('screen:') && !useCarryStore.getState().notice?.error) remove(item);
    } catch (err) { fail((err as Error)?.message ?? 'That did not save.'); }
  };
  const undo = async () => {
    if (!notice?.undo) return;
    setUndoing(true);
    try { clearNotice(); await notice.undo(); if (!useCarryStore.getState().notice?.error) useCarryStore.getState().say('Undone'); }
    catch (err) { fail(`Could not undo: ${(err as Error)?.message ?? 'the save was refused'}`); }
    finally { setUndoing(false); }
  };

  return (
    <DndContext sensors={sensors} collisionDetection={collide} measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      onDragStart={start} onDragOver={over} onDragEnd={(e) => void end(e)} onDragCancel={() => { clearTimeout(hold.current); setDragging(null); }}>
      <div className="flex min-h-screen flex-col bg-paper text-ink" style={{ '--sidebar-w': '0px' } as React.CSSProperties}>
        <TopBar />
        <div className="min-w-0 flex-1 pb-[var(--dock-h,0px)]">{children}</div>
        {showTray && (
          <div className="fixed inset-x-0 bottom-0 z-30 bg-[#0E2340] text-white ring-1 ring-white/10">
            <Drop id="tray" accepts={ANY} onDrop={(i) => add(i)} className="flex min-h-[76px] items-center gap-4 overflow-x-auto px-4 py-2.5 md:px-8">
              <div className="hidden w-60 shrink-0 md:block"><h2 className="text-[0.95rem] font-bold">Carry tray</h2><p className="text-[13px] leading-snug text-[#BFD0E6]">Park work here, switch screens, then drop it where it belongs.</p></div>
              <div className="flex flex-1 gap-2.5">
                {tray.length === 0 && <span className="self-center text-sm text-[#BFD0E6] md:hidden">Carry tray: park work here</span>}
                {tray.map((t) => (
                  <Drag key={`${t.kind}:${t.id}`} item={t} from="tray" className="flex shrink-0 items-center gap-2 rounded-xl bg-[#fff] py-2 pl-3.5 pr-1.5 text-[#0E2340]">
                    <span className="max-w-60 text-[13px] font-semibold leading-tight"><span className="block truncate">{t.label}</span><span className="block truncate font-medium text-[#55627A]">{CARRY_HINT[t.kind]}</span></span>
                    <button type="button" onClick={() => remove(t)} onKeyDown={(e) => e.stopPropagation()} aria-label={`Take ${t.label} out of the tray`} className="grid h-9 w-8 place-items-center rounded-lg text-[#1F4A90] hover:bg-[#F1F6FC]"><X size={15} /></button>
                  </Drag>
                ))}
              </div>
              <div role="status" aria-live="polite" className="flex shrink-0 items-center gap-3 text-sm font-semibold">
                {notice && <span className={notice.error ? 'rounded-lg bg-[#A32E25] px-3 py-2' : ''}>{notice.text}</span>}
                {notice?.undo && <button type="button" disabled={undoing} onClick={() => void undo()} className="h-11 rounded-[10px] bg-[#FFB422] px-4 font-bold text-[#0E2340]">Undo</button>}
              </div>
            </Drop>
          </div>
        )}
      </div>
      <DragOverlay dropAnimation={null}>
        {dragging && <div className="w-max max-w-64 -rotate-2 rounded-xl bg-[#1F4A90] px-4 py-2.5 text-sm font-semibold text-white shadow-2xl">{dragging.label}</div>}
      </DragOverlay>
    </DndContext>
  );
}
