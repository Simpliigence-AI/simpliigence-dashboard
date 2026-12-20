/**
 * Estimated model cost of one AI run, from the Anthropic `usage` block every edge function
 * stores with its result. List prices per million tokens; an estimate, not an invoice
 * (cache writes count 1.25× input, cache reads 0.1×). Unknown models fall back to Sonnet.
 */
export interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

const PRICES: { match: RegExp; input: number; output: number }[] = [
  { match: /haiku/i, input: 1, output: 5 },
  { match: /opus/i, input: 15, output: 75 },
  { match: /sonnet/i, input: 3, output: 15 },
];

export function estimateCostUsd(usage: AnthropicUsage | null | undefined, model?: string | null): number | null {
  if (!usage) return null;
  const p = PRICES.find((x) => x.match.test(model ?? '')) ?? PRICES[2];
  const inTok = (usage.input_tokens ?? 0) + 1.25 * (usage.cache_creation_input_tokens ?? 0) + 0.1 * (usage.cache_read_input_tokens ?? 0);
  const outTok = usage.output_tokens ?? 0;
  if (!inTok && !outTok) return null;
  return (inTok * p.input + outTok * p.output) / 1_000_000;
}

export function totalTokens(usage: AnthropicUsage | null | undefined): number {
  if (!usage) return 0;
  return (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)
    + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

export function formatCost(usd: number | null): string {
  if (usd == null) return '';
  return usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
}
