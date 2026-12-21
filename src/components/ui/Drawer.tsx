import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Maximize2, Minimize2, X } from 'lucide-react';

interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  width?: string;
  /** Shows a button that widens the drawer to the whole window; the choice is remembered under this key. */
  maximizeKey?: string;
  /** Maximized, use the whole window width instead of a centred 80rem column. */
  fullWidth?: boolean;
  /** Open maximized until the person chooses the side panel (then remembered under maximizeKey). */
  defaultMaximized?: boolean;
}

function readMax(key?: string, fallback = false): boolean {
  if (!key) return false;
  try {
    const v = window.localStorage.getItem(`drawer-max:${key}`);
    return v === null ? fallback : v === '1';
  } catch { return fallback; }
}

export function Drawer({ open, onClose, title, children, width = 'max-w-lg', maximizeKey, fullWidth = false, defaultMaximized = false }: DrawerProps) {
  const [maximized, setMaximized] = useState(() => readMax(maximizeKey, defaultMaximized));
  const toggleMax = () => {
    const next = !maximized;
    setMaximized(next);
    try { window.localStorage.setItem(`drawer-max:${maximizeKey}`, next ? '1' : '0'); } catch { /* ignore */ }
  };
  useEffect(() => {
    if (open) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => { document.body.style.overflow = ''; };
  }, [open]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div className={`absolute right-0 top-0 h-full ${maximized ? 'max-w-none' : width} w-full bg-surface shadow-2xl flex flex-col`}>
        <div className="flex items-center justify-between px-6 py-4 border-b border-line">
          <h2 className="min-w-0 truncate text-lg font-bold text-ink">{title}</h2>
          <div className="flex shrink-0 items-center gap-1">
          {maximizeKey && (
            <button
              type="button"
              onClick={toggleMax}
              title={maximized ? 'Restore to side panel' : 'Maximize to the whole window'}
              className="p-1.5 rounded-lg hover:bg-surface-2 text-muted/70 hover:text-muted transition-colors"
            >
              {maximized ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
            </button>
          )}
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-surface-2 text-muted/70 hover:text-muted transition-colors"
          >
            <X size={18} />
          </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-6">
          <div className={maximized ? (fullWidth ? 'mx-auto max-w-[1920px]' : 'mx-auto max-w-7xl') : ''}>{children}</div>
        </div>
      </div>
    </div>
  );
}
