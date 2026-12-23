import type { Price, Prices, Usage } from "./types.ts";

/** Exact match first, then the longest configured prefix (so "claude-sonnet-5-5" prices dated variants too). */
export function priceFor(prices: Prices, model: string): Price | undefined {
  const exact = prices[model];
  if (exact) return exact;
  let best: string | undefined;
  for (const key of Object.keys(prices)) {
    if (model.startsWith(key) && (best === undefined || key.length > best.length)) best = key;
  }
  return best === undefined ? undefined : prices[best];
}

/**
 * Cost in US dollars, or null when the model has no configured price. Unpriced requests are
 * counted separately so the dashboard can show that spend is understated.
 * Cache prices that are not configured fall back to the input price (a deliberate overcount).
 */
export function costUsd(prices: Prices, model: string | undefined, usage: Usage): number | null {
  if (model === undefined) return null;
  const price = priceFor(prices, model);
  if (!price) return null;
  const cacheRead = price.cacheReadPerMTok ?? price.inputPerMTok;
  const cacheWrite = price.cacheWritePerMTok ?? price.inputPerMTok;
  return (
    (usage.input * price.inputPerMTok +
      usage.output * price.outputPerMTok +
      usage.cacheRead * cacheRead +
      usage.cacheWrite * cacheWrite) /
    1_000_000
  );
}
