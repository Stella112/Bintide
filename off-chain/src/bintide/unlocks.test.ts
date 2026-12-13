import { describe, expect, it } from "vitest";

import { buySideDepth, scheduleOf, sellLadder } from "./unlocks.js";

const DAY = 86_400_000;
const TOKEN = { policy: "ab".repeat(28), name: "74" };
const cred = { kind: "key" as const, hash: "cd".repeat(28) };
// TESTNET FIXTURE schedule: 100 tokens released evenly over 100 days from 0.
const datum = {
  beneficiary: cred,
  locker: cred,
  vesting: [{ policyId: TOKEN.policy, assetName: TOKEN.name, total: 100n }],
  startTime: 0,
  endTime: 100 * DAY,
  recoveryTime: 100 * DAY + 1,
};

describe("unlock-aware liquidity", () => {
  it("splits a schedule into claimable, locked and coming", () => {
    expect(scheduleOf(datum, TOKEN, 100n, 10 * DAY)).toEqual({ total: 100n, claimable: 10n, stillLocked: 90n, unlocksIn7d: 7n, unlocksIn30d: 30n });
    // After a claim the UTxO holds only what is still locked.
    expect(scheduleOf(datum, TOKEN, 90n, 10 * DAY).claimable).toBe(0n);
  });

  it("counts only the bids at or below the price", () => {
    const bins = [
      { index: -1, y: 10n, priceNum: 500_000_000_000n },
      { index: 0, y: 6n, priceNum: 1_000_000_000_000n },
      { index: 1, y: 99n, priceNum: 1_000_000_000_000n },
    ];
    expect(buySideDepth(bins, 0)).toBe(26n);
  });

  it("ladders an amount above the price without losing any of it", () => {
    const rungs = sellLadder({ basePriceNum: 500_000_000_000n, stepBps: 1_000n, maxIndex: 3 }, 0, 100n, 5);
    expect(rungs.map((r) => [r.index, r.amount])).toEqual([[1, 34n], [2, 33n], [3, 33n]]);
    expect(rungs[0]!.price).toBeGreaterThan(500_000_000_000n);
    expect(sellLadder({ basePriceNum: 1n, stepBps: 1_000n, maxIndex: 3 }, 3, 100n, 5)).toEqual([]);
  });
});
