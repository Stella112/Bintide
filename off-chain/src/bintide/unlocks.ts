// Unlock-aware liquidity: what a token's vesting schedules release, set beside
// how much of it the pool's bids could take now. Vesting does not stop anyone
// selling and promises no price; it shows the supply coming and the depth
// waiting for it. Pure functions; the chain reads are in ./sdk.ts.

import { requiredRemainder, type VestingDatum } from "@contracts-library/meshjs";

import { ladderPrice, PRICE_SCALE } from "./math.js";

const DAY_MS = 86_400_000;

export type UnlockSchedule = {
  /** The vesting UTxO, for claiming. */
  utxo: { txHash: string; outputIndex: number };
  beneficiary: string;
  total: bigint;
  /** Released by the schedule and not yet claimed. */
  claimable: bigint;
  stillLocked: bigint;
  unlocksIn7d: bigint;
  unlocksIn30d: bigint;
  startTime: number;
  endTime: number;
};

/** One schedule's numbers for `unit`, given what its UTxO still holds. */
export function scheduleOf(d: VestingDatum, unit: { policy: string; name: string }, held: bigint, now: number) {
  const locked = (at: number) =>
    requiredRemainder(d, at).find((a) => a.policyId === unit.policy && a.assetName === unit.name)?.total ?? 0n;
  const total = d.vesting.filter((v) => v.policyId === unit.policy && v.assetName === unit.name).reduce((s, v) => s + v.total, 0n);
  const stillLocked = locked(now);
  return {
    total,
    claimable: held > stillLocked ? held - stillLocked : 0n,
    stillLocked,
    unlocksIn7d: stillLocked - locked(now + 7 * DAY_MS),
    unlocksIn30d: stillLocked - locked(now + 30 * DAY_MS),
  };
}

/**
 * The base amount the bins at or below the price could buy with the quote they
 * hold, at their own prices, before fees.
 */
export function buySideDepth(bins: { index: number; y: bigint; priceNum: bigint }[], activeIndex: number): bigint {
  return bins.filter((b) => b.index <= activeIndex && b.priceNum > 0n).reduce((s, b) => s + (b.y * PRICE_SCALE) / b.priceNum, 0n);
}

export type Rung = { index: number; price: bigint; amount: bigint };

/**
 * Split `amount` over up to `rungs` bins just above the price, evenly, the
 * remainder in the nearest: each rung is a one-sided deposit (a limit order).
 */
export function sellLadder(
  config: { basePriceNum: bigint; stepBps: bigint; maxIndex: number },
  activeIndex: number,
  amount: bigint,
  rungs: number,
): Rung[] {
  const n = Math.min(rungs, config.maxIndex - activeIndex);
  if (n < 1 || amount < BigInt(n)) return [];
  const each = amount / BigInt(n);
  return Array.from({ length: n }, (_, i) => {
    const index = activeIndex + 1 + i;
    return { index, price: ladderPrice(config.basePriceNum, config.stepBps, index), amount: each + (i === 0 ? amount % BigInt(n) : 0n) };
  });
}
