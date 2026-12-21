import type { ConciergeTicket } from '../../store/useConciergeStore';

/** "Bill in" month as YYYY-MM: the ticket's billing month, or — when unset —
 *  the month it was raised (same rule the EOM billing report uses). AppDesk #2549. */
export function ticketBillMonthKey(t: ConciergeTicket): string | null {
  if (t.billingMonth) return t.billingMonth;
  if (!t.createdTime) return null;
  const d = new Date(t.createdTime);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
