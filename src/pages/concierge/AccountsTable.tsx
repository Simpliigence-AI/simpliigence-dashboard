import type { ConciergeAccount } from '../../types/concierge';

/** Accounts as a sortable-at-a-glance table: health, billing, open tickets and this month's amount. */

const MODEL: Record<string, string> = { monthly_retainer: 'Monthly retainer', annual_unlimited: 'Annual unlimited', hourly: 'Hourly' };
const HEALTH: Record<string, { label: string; dot: string }> = {
  green: { label: 'Healthy', dot: 'bg-emerald-500' }, yellow: { label: 'Watch', dot: 'bg-amber-500' }, red: { label: 'At risk', dot: 'bg-rose-500' },
};
const usd = (n: number | null | undefined) => (n == null ? '—' : `$${Math.round(n).toLocaleString()}`);

export function AccountsTable({ accounts, openTickets, monthAmount, onOpen }: {
  accounts: ConciergeAccount[];
  openTickets: (a: ConciergeAccount) => number;
  monthAmount: (a: ConciergeAccount) => number;
  onOpen: (id: string) => void;
}) {
  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-sm">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-line text-left text-[11px] font-semibold uppercase tracking-wide text-muted">
            <th className="px-4 py-2.5">Account</th>
            <th className="py-2.5 pr-4">Health</th>
            <th className="py-2.5 pr-4">Billing model</th>
            <th className="py-2.5 pr-4 text-right">Rate</th>
            <th className="py-2.5 pr-4 text-right">This month</th>
            <th className="py-2.5 pr-4 text-right">Open tickets</th>
            <th className="py-2.5 pr-4">Owner</th>
          </tr>
        </thead>
        <tbody>
          {accounts.map((a) => {
            const h = HEALTH[a.health] ?? HEALTH.green;
            const open = openTickets(a);
            return (
              <tr key={a.id} onClick={() => onOpen(a.id)} className={`cursor-pointer border-t border-line/50 hover:bg-surface-2/70 ${a.isDormant ? 'opacity-60' : ''}`}>
                <td className="px-4 py-2.5">
                  <button type="button" className="text-left font-semibold text-ink hover:text-primary" onClick={(e) => { e.stopPropagation(); onOpen(a.id); }}>
                    {a.name}
                  </button>
                  {a.isDormant && <span className="ml-2 text-[11px] font-semibold uppercase text-muted">Dormant</span>}
                  {a.industry && <div className="text-xs text-muted">{a.industry}</div>}
                </td>
                <td className="py-2.5 pr-4"><span className="inline-flex items-center gap-1.5"><span className={`h-2 w-2 rounded-full ${h.dot}`} />{h.label}</span></td>
                <td className="py-2.5 pr-4 text-muted">{MODEL[a.billingModel] ?? a.billingModel}</td>
                <td className="py-2.5 pr-4 text-right tabular-nums">{a.billingModel === 'hourly' && a.monthlyRate != null ? `$${a.monthlyRate}/h` : usd(a.monthlyRate)}</td>
                <td className="py-2.5 pr-4 text-right tabular-nums">{usd(monthAmount(a))}</td>
                <td className={`py-2.5 pr-4 text-right tabular-nums ${open ? 'font-semibold text-ink' : 'text-muted'}`}>{open}</td>
                <td className="py-2.5 pr-4 text-muted">{a.ownerEmail ? a.ownerEmail.split('@')[0] : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
