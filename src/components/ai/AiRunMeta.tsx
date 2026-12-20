/** One standard line under every AI result: when, by whom, model, tokens and estimated cost. */
import { estimateCostUsd, formatCost, totalTokens, type AnthropicUsage } from '../../lib/aiCost';

export function AiRunMeta({ at, by, model, usage, className = '' }: {
  at?: string | null; by?: string | null; model?: string | null; usage?: AnthropicUsage | null; className?: string;
}) {
  const cost = estimateCostUsd(usage, model);
  const tokens = totalTokens(usage);
  const bits = [
    at ? new Date(at).toLocaleString() : null,
    by || null,
    model || null,
    tokens ? `${tokens.toLocaleString()} tokens` : null,
    cost != null ? `est. ${formatCost(cost)}` : null,
  ].filter(Boolean);
  if (!bits.length) return null;
  return <div className={`text-[11px] text-muted ${className}`} title="Estimated from list prices">{bits.join(' · ')}</div>;
}
