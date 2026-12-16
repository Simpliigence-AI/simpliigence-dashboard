/**
 * Spending KPIs for the FDF partner overview (Thomas Prévost via Raghu,
 * 14 Dec 2026: "the main KPIs Loïc will look at are spending so far and
 * spending forecast").
 *
 * Budget per project comes from delivery_projects.portal_settings.budget_eur
 * (set by staff). RLS already limits the partner to its own projects.
 *   Dépensé à date   = budget × share of the planned schedule elapsed
 *   Avancement       = duration-weighted % complete of the top-level plan tasks
 *   Prévision finale = dépensé ÷ avancement (cost at completion at the current pace),
 *                      or the budget while there is too little progress to project.
 * Shown in French: the only audience is the partner login.
 */
import { useEffect, useState } from 'react';
import { Wallet, TrendingUp, Gauge } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { Card } from '../ui';

interface Row {
  id: string;
  name: string;
  budget: number;
  start: string | null;
  end: string | null;
  progress: number; // 0..1
}

const DAY = 86_400_000;
const eur = (n: number) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(n);
const pct = (n: number) => `${Math.round(n * 100)} %`;

function figures(r: Row) {
  const s = r.start ? Date.parse(r.start) : NaN;
  const e = r.end ? Date.parse(r.end) : NaN;
  const now = Date.now();
  const elapsed = Number.isFinite(s) && Number.isFinite(e) && e > s ? Math.min(1, Math.max(0, (now - s) / (e - s + DAY))) : 0;
  const spent = r.budget * elapsed;
  const forecast = r.progress >= 0.05 ? spent / r.progress : r.budget;
  return { elapsed, spent, forecast };
}

export function PartnerSpendCard() {
  const [rows, setRows] = useState<Row[] | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      const { data: projects } = await supabase
        .from('delivery_projects')
        .select('id,name,start_date,planned_end,current_end,portal_settings');
      const withBudget = (projects ?? []).filter((p) => Number(p.portal_settings?.budget_eur) > 0);
      if (withBudget.length === 0) { if (alive) setRows([]); return; }
      const { data: tasks } = await supabase
        .from('delivery_tasks')
        .select('project_id,start_date,end_date,percent,parent_id')
        .in('project_id', withBudget.map((p) => p.id))
        .is('parent_id', null);
      const out: Row[] = withBudget.map((p) => {
        let w = 0; let done = 0;
        for (const t of (tasks ?? []).filter((x) => x.project_id === p.id)) {
          const d = t.start_date && t.end_date ? Math.max(1, (Date.parse(t.end_date) - Date.parse(t.start_date)) / DAY + 1) : 1;
          w += d; done += d * (Number(t.percent) || 0) / 100;
        }
        return {
          id: p.id, name: p.name, budget: Number(p.portal_settings.budget_eur),
          start: p.start_date, end: p.current_end ?? p.planned_end,
          progress: w > 0 ? done / w : 0,
        };
      });
      if (alive) setRows(out);
    })().catch(() => { if (alive) setRows([]); });
    return () => { alive = false; };
  }, []);

  if (!rows || rows.length === 0) return null;

  const tot = rows.reduce((a, r) => {
    const f = figures(r);
    return { budget: a.budget + r.budget, spent: a.spent + f.spent, forecast: a.forecast + f.forecast };
  }, { budget: 0, spent: 0, forecast: 0 });
  const variance = tot.forecast - tot.budget;

  return (
    <Card>
      <div data-no-translate className="space-y-4">
        <div className="text-xs font-bold uppercase tracking-wide text-muted">Budget et dépenses</div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Kpi icon={<Wallet size={16} />} label="Dépensé à date" value={eur(tot.spent)} sub={`${pct(tot.budget ? tot.spent / tot.budget : 0)} du budget de ${eur(tot.budget)}`} />
          <Kpi icon={<TrendingUp size={16} />} label="Prévision de dépenses" value={eur(tot.forecast)}
            sub={variance > 0 ? `${eur(variance)} au-dessus du budget` : variance < 0 ? `${eur(-variance)} sous le budget` : 'Conforme au budget'}
            tone={variance > tot.budget * 0.05 ? 'text-rose' : 'text-emerald-700'} />
          <Kpi icon={<Gauge size={16} />} label="Budget total" value={eur(tot.budget)} sub={`${rows.length} projet${rows.length > 1 ? 's' : ''}`} />
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] font-semibold uppercase tracking-wide text-muted">
              <th className="py-1.5 pr-3">Projet</th>
              <th className="py-1.5 pr-3 text-right">Budget</th>
              <th className="py-1.5 pr-3 text-right">Dépensé</th>
              <th className="py-1.5 pr-3 text-right">Avancement</th>
              <th className="py-1.5 text-right">Prévision</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const f = figures(r);
              return (
                <tr key={r.id} className="border-t border-line/50">
                  <td className="py-2 pr-3 font-medium text-ink">{r.name}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{eur(r.budget)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{eur(f.spent)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{pct(r.progress)}</td>
                  <td className="py-2 text-right tabular-nums font-semibold">{eur(f.forecast)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="text-[11px] text-muted">
          Dépensé à date : part du planning écoulée × budget. Prévision : dépensé ÷ avancement réel du plan, soit le coût final au rythme actuel.
        </p>
      </div>
    </Card>
  );
}

function Kpi({ icon, label, value, sub, tone = 'text-muted' }: { icon: React.ReactNode; label: string; value: string; sub: string; tone?: string }) {
  return (
    <div className="rounded-xl border border-line/60 bg-canvas/40 px-4 py-3">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-muted">{icon} {label}</div>
      <div className="mt-1 text-2xl font-bold tabular-nums text-ink">{value}</div>
      <div className={`text-xs ${tone}`}>{sub}</div>
    </div>
  );
}
