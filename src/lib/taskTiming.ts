/**
 * How long key work takes — measured from data the cockpit already has, not page views.
 *
 * Time to first profile: days from a requisition opening (start_date) to the first
 * candidate submitted against it (earliest submit_date). Median over roles whose first
 * profile went out in the last 90 days. Also counts live roles 7+ days old with no profile
 * yet — the ones the number is about to get worse on.
 */
import type { StaffingCandidate, StaffingRequisition } from '../types/staffing';
import { ARCHIVED_STATUSES } from '../types/staffing';

const DAY = 86_400_000;
const parse = (d?: string | null) => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? Date.parse(d.slice(0, 10) + 'T00:00:00Z') : NaN);

export interface FirstProfileTiming {
  medianDays: number | null;
  sample: number;
  waitingOver7Days: number;
}

export function timeToFirstProfile(
  reqs: Pick<StaffingRequisition, 'id' | 'start_date' | 'status_field'>[],
  candidates: Pick<StaffingCandidate, 'requisition_id' | 'submit_date'>[],
  today: Date = new Date(),
): FirstProfileTiming {
  const first = new Map<string, number>();
  for (const c of candidates) {
    const t = parse(c.submit_date);
    if (!c.requisition_id || Number.isNaN(t)) continue;
    const cur = first.get(c.requisition_id);
    if (cur === undefined || t < cur) first.set(c.requisition_id, t);
  }
  const now = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const days: number[] = [];
  let waiting = 0;
  for (const r of reqs) {
    const start = parse(r.start_date);
    if (Number.isNaN(start)) continue;
    const f = first.get(r.id);
    if (f !== undefined) {
      if (now - f <= 90 * DAY && f >= start) days.push(Math.round((f - start) / DAY));
    } else if (!ARCHIVED_STATUSES.includes(r.status_field) && r.status_field !== 'On Hold' && now - start >= 7 * DAY) {
      waiting++;
    }
  }
  days.sort((a, b) => a - b);
  const mid = days.length ? (days.length % 2 ? days[(days.length - 1) / 2] : (days[days.length / 2 - 1] + days[days.length / 2]) / 2) : null;
  return { medianDays: mid, sample: days.length, waitingOver7Days: waiting };
}
