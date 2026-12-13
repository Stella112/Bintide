// The off-chain reading mirrors the validator: the same pool and bins as the
// Aiken tests in on-chain/validators/observation.ak give the same datum.
import { describe, expect, it } from "vitest";
import { observe, twap, binsInRange, type Observation } from "./observation.js";
import { ladderPrice } from "./math.js";
import type { BinState, PoolState } from "./pool.js";

const pool = {
  activeIndex: 0,
  config: { basePriceNum: 400_000_000_000n, stepBps: 50n },
} as unknown as PoolState;

const bin = (index: number, x: bigint, y: bigint) => ({ index, x, y }) as unknown as BinState;

// Same reserves as `bin_refs()` in observation.ak.
const bins = [
  bin(-11, 0n, 99n),
  bin(-10, 0n, 4_000_000n),
  bin(-2, 0n, 3_000_000n),
  bin(-1, 0n, 2_000_000n),
  bin(0, 5_000_000n, 1_000_000n),
  bin(1, 10_000_000n, 0n),
  bin(2, 20_000_000n, 0n),
  bin(3, 40_000_000n, 0n),
  bin(10, 80_000_000n, 0n),
  bin(11, 160_000_000n, 0n),
];

const old: Observation = {
  poolId: "b0".repeat(28),
  lastUpdate: 1_000_000n,
  lastPrice: ladderPrice(400_000_000_000n, 50n, -1),
  cumulative: 5n,
  askNear: 0n,
  askFar: 0n,
  bidNear: 0n,
  bidFar: 0n,
  volBps: 40n,
};

describe("price observation reading", () => {
  it("matches the datum the validator accepts in update_accepted", () => {
    expect(observe(pool, bins, 1_060_000n, 2, 10, old, old.poolId)).toEqual({
      poolId: old.poolId,
      lastUpdate: 1_060_000n,
      lastPrice: 400_000_000_000n,
      cumulative: 23_880_597_014_880_005n,
      askNear: 35_000_000n,
      askFar: 155_000_000n,
      bidNear: 6_000_000n,
      bidFar: 10_000_000n,
      volBps: 41n,
    });
  });

  it("starts the cumulative value at zero when creating", () => {
    expect(observe(pool, bins, 1_060_000n, 2, 10, null, old.poolId).cumulative).toBe(0n);
  });

  it("refuses an update with no time passed", () => {
    expect(() => observe(pool, bins, 1_000_000n, 2, 10, old, old.poolId)).toThrow(/no time has passed/);
  });

  it("references only bins within k_far", () => {
    expect(binsInRange(pool, bins, 10).map((b) => b.index)).toEqual([-10, -2, -1, 0, 1, 2, 3, 10]);
  });

  it("gives the time-weighted price between two observations", () => {
    const a = { ...old, cumulative: 0n, lastUpdate: 0n };
    const b = { ...old, cumulative: 400n * 1_000n + 500n * 3_000n, lastUpdate: 4_000n };
    expect(twap(a, b)).toBe(475n);
    expect(twap(b, a)).toBe(475n);
  });
});
