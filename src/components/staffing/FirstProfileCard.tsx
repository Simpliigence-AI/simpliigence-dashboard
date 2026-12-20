/** Small card on India Demand: median days from a role opening to the first profile sent. */
import { Timer } from 'lucide-react';
import type { FirstProfileTiming } from '../../lib/taskTiming';

export function FirstProfileCard({ t }: { t: FirstProfileTiming }) {
  return (
    <div className="rounded-xl border border-line bg-surface shadow-sm px-4 py-3 w-56"
      title="Median days from a role opening to the first candidate submitted, over roles whose first profile went out in the last 90 days.">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">Time to first profile</span>
        <Timer size={14} className="text-muted/60" aria-hidden="true" />
      </div>
      <div className="mt-1 text-2xl font-extrabold text-ink tabular-nums">
        {t.medianDays == null ? '—' : `${t.medianDays % 1 ? t.medianDays.toFixed(1) : t.medianDays}d`}
        <span className="ml-1 text-xs font-semibold text-muted">median · {t.sample} roles</span>
      </div>
      {t.waitingOver7Days > 0 && (
        <div className="text-[11px] font-semibold text-amber-700">{t.waitingOver7Days} live role{t.waitingOver7Days === 1 ? '' : 's'} 7+ days with no profile</div>
      )}
    </div>
  );
}
