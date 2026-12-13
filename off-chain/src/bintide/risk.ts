// Position-level risk helpers: alerts, rebalance planning and a comparison
// with a flat (constant-product, full-range) pool. Pure functions over the
// SDK's views, so they are tested without a chain. All are MODELS: they say
// what the numbers are now; they do not predict prices or fees.

import { PRICE_SCALE } from "./math.js";

/** One condition per alert; never a single score. */
export type Alert = {
  kind: "out-of-range" | "exposure" | "cover-held" | "cover-expired" | "cover-expiring" | "observation-stale" | "cover-pool-capacity" | "empty";
  positionId: string;
  message: string;
};

export type AlertLimits = {
  /** Alert when one asset is more than this share of the position's value (bps). Default 8000. */
  maxExposureBps?: number;
  /** Alert when cover ends within this many ms. Default 24 h. */
  coverEndingWithinMs?: number;
};

/** What `alertsFor` reads from a position view (a subset of PositionView). */
export type PositionLike = {
  positionId: string;
  bins: { index: number; base: bigint; quote: bigint }[];
  redeem: { base: bigint; quote: bigint };
  activePrice: bigint;
  inRange: boolean;
  observation?: { ageMs: number; stale: boolean };
  cover?: { policyName: string; state: string; expired: boolean; termEnd: bigint | string; cap: bigint | string }[];
  warnings: string[];
};

/** The base asset's share of the position's value at the active price, in bps (0 to 10000). */
export function baseExposureBps(p: Pick<PositionLike, "redeem" | "activePrice">): number {
  const baseValue = (p.redeem.base * p.activePrice) / PRICE_SCALE;
  const total = baseValue + p.redeem.quote;
  if (total === 0n) return 0;
  return Number((baseValue * 10_000n) / total);
}

export function alertsFor(p: PositionLike, now: bigint, limits: AlertLimits = {}): Alert[] {
  const out: Alert[] = [];
  const push = (kind: Alert["kind"], message: string) => out.push({ kind, positionId: p.positionId, message });
  if (p.bins.length === 0) {
    push("empty", "no shares held");
    return out;
  }
  if (!p.inRange) push("out-of-range", "out of range: no bin held at the current price, so the position earns no fees");
  const limit = limits.maxExposureBps ?? 8_000;
  const base = baseExposureBps(p);
  if (base > limit) push("exposure", `exposure: ${base / 100}% of the value is in the base asset (limit ${limit / 100}%)`);
  else if (10_000 - base > limit) push("exposure", `exposure: ${(10_000 - base) / 100}% of the value is in the quote asset (limit ${limit / 100}%)`);
  if (p.observation?.stale) push("observation-stale", `price observation stale: last updated ${Math.round(p.observation.ageMs / 60_000)} min ago`);
  const within = BigInt(limits.coverEndingWithinMs ?? 86_400_000);
  for (const c of p.cover ?? []) {
    const tag = `cover ${c.policyName.slice(0, 10)}…`;
    if (c.state === "held") push("cover-held", `${tag} is held: the external price and the pool disagree, or depth is low`);
    if (c.expired) push("cover-expired", `${tag} has passed its term: anyone may settle it now`);
    else if (BigInt(c.termEnd) - now <= within) push("cover-expiring", `${tag} ends in ${Math.max(0, Math.round(Number(BigInt(c.termEnd) - now) / 3_600_000))} h`);
  }
  for (const w of p.warnings) if (w.startsWith("cover pool near capacity")) push("cover-pool-capacity", w);
  return out;
}

// --------------------------------------------------------------- rebalance

export type RebalancePlan = {
  /** Bins to withdraw in full (every share held). */
  withdraw: number[];
  /** What to deposit in each target bin: base above the price, quote below, both at the active bin. */
  deposits: { index: number; base: bigint; quote: bigint }[];
  /** The swap that turns the withdrawn assets into what the deposits need, if any: exact output. */
  swap?: { side: "buy" | "sell"; amountOut: bigint };
  /** Withdrawals, the swap and the deposits, one transaction each. */
  transactions: number;
  /** The position's value at the active price, in quote units, before costs. */
  valueInQuote: bigint;
};

/**
 * Spread the position's value equally over `targets` at the active price.
 * Bins above the active bin can only hold base, bins below only quote, and the
 * active bin holds half of each (the pool's deposit rule). A MODEL of the
 * plan: the swap fee and network fees come from the quotes built from it.
 */
export function planRebalance(
  p: Pick<PositionLike, "bins" | "redeem" | "activePrice">,
  activeIndex: number,
  targets: number[],
): RebalancePlan {
  const uniq = [...new Set(targets)].sort((a, b) => a - b);
  if (uniq.length === 0) throw new Error("choose at least one target bin");
  const valueInQuote = (p.redeem.base * p.activePrice) / PRICE_SCALE + p.redeem.quote;
  const each = valueInQuote / BigInt(uniq.length);
  let needBase = 0n;
  let needQuote = 0n;
  const deposits = uniq.map((index) => {
    if (index > activeIndex) {
      const base = (each * PRICE_SCALE) / p.activePrice;
      needBase += base;
      return { index, base, quote: 0n };
    }
    if (index < activeIndex) {
      needQuote += each;
      return { index, base: 0n, quote: each };
    }
    const quote = each / 2n;
    const base = ((each - quote) * PRICE_SCALE) / p.activePrice;
    needBase += base;
    needQuote += quote;
    return { index, base, quote };
  });
  let swap: RebalancePlan["swap"];
  if (needBase > p.redeem.base) swap = { side: "buy", amountOut: needBase - p.redeem.base };
  else if (needQuote > p.redeem.quote) swap = { side: "sell", amountOut: needQuote - p.redeem.quote };
  const withdraw = p.bins.map((b) => b.index);
  return { withdraw, deposits, swap, transactions: withdraw.length + (swap ? 1 : 0) + deposits.length, valueInQuote };
}

// ------------------------------------------------------------- flat pool

/** Output of a constant-product (x·y = k) swap with the fee taken from the input; rounded down. */
export function flatOutput(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inAfterFee = amountIn * (10_000n - feeBps);
  return (inAfterFee * reserveOut) / (reserveIn * 10_000n + inAfterFee);
}

/**
 * A flat pool holding the same total value as the bins, split half and half
 * at the active price: the comparison the description's demo asks for. It
 * shows how much of the same liquidity a full-range pool keeps near the price.
 */
export function flatPoolLike(bins: { base: bigint; quote: bigint }[], activePrice: bigint) {
  const total = bins.reduce((t, b) => t + (b.base * activePrice) / PRICE_SCALE + b.quote, 0n);
  return { base: ((total / 2n) * PRICE_SCALE) / activePrice, quote: total / 2n, valueInQuote: total };
}

/** Loss to price impact against the spot price, in bps of the output a trade at spot would get. */
export function impactBps(amountIn: bigint, amountOut: bigint, spot: bigint, buyBase: boolean, feeBps: bigint): number {
  const net = amountIn - (amountIn * feeBps) / 10_000n;
  const atSpot = buyBase ? (net * PRICE_SCALE) / spot : (net * spot) / PRICE_SCALE;
  if (atSpot === 0n) return 0;
  return Number(((atSpot - amountOut) * 10_000n) / atSpot);
}

