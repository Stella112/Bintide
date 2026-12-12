// SDK pieces that need no chain: pair and position ids, and the exact-output
// quote, checked against the exact-input quote and the validator's rule.
import { describe, expect, it } from "vitest";

import { emptyBitmap, ladderPrice, maxOutFor, minInFor, setBit } from "./math.js";
import { quoteSwap, quoteSwapExactOut, type BinState, type PoolState } from "./pool.js";
import { pairKey, parsePair, splitPositionId } from "./sdk.js";

const tusd = { policy: "a0".repeat(28), name: "74555344" };

function pool(active: number, indices: number[]): PoolState {
  let bins = emptyBitmap(401);
  for (const i of indices) bins = setBit(bins, i + 200);
  return {
    activeIndex: active,
    bins,
    config: { basePriceNum: 400_000_000_000n, stepBps: 50n, feeBps: 30n, minIndex: -200, maxIndex: 200, maxBinsPerSwap: 20 },
  } as unknown as PoolState;
}
const bin = (index: number, x: bigint, y: bigint) =>
  ({ index, x, y, priceNum: ladderPrice(400_000_000_000n, 50n, index), totalShares: 1n, utxo: {} }) as unknown as BinState;

describe("SDK ids", () => {
  it("round-trips a pair key", () => {
    const p = { base: { policy: "", name: "" }, quote: tusd };
    expect(pairKey(p)).toBe("lovelace-" + tusd.policy + tusd.name);
    expect(parsePair(pairKey(p))).toEqual(p);
    expect(() => parsePair("lovelace")).toThrow(/pair/);
  });

  it("splits a position id at the 56-hex pool id", () => {
    const id = "b0".repeat(28) + ":addr_test1xyz";
    expect(splitPositionId(id)).toEqual(["b0".repeat(28), "addr_test1xyz"]);
    expect(() => splitPositionId("short:addr")).toThrow(/position id/);
  });
});

describe("exact-output quotes", () => {
  const p = pool(0, [0, 1, 2]);
  const bins = [bin(0, 10_000_000n, 0n), bin(1, 10_000_000n, 0n), bin(2, 10_000_000n, 0n)];

  it("drains each bin before the next and pays minInFor on every leg", () => {
    const q = quoteSwapExactOut(p, bins, true, 15_000_000n);
    expect(q.legs.map((l) => [l.bin.index, l.dOut])).toEqual([
      [0, 10_000_000n],
      [1, 5_000_000n],
    ]);
    for (const l of q.legs) expect(l.dIn).toBe(minInFor(l.dOut, l.bin.priceNum, 30n, true));
    expect(q.amountOut).toBe(15_000_000n);
    expect(q.newActive).toBe(1);
    expect(q.shortfall).toBeUndefined();
  });

  it("asks no more than an exact-input swap needs for the same output", () => {
    const out = quoteSwapExactOut(p, bins, true, 12_345_678n);
    const back = quoteSwap(p, bins, true, out.amountIn);
    expect(back.amountOut).toBeGreaterThanOrEqual(12_345_678n);
    // One unit less input buys less than the target.
    expect(quoteSwap(p, bins, true, out.amountIn - 1n).amountOut).toBeLessThan(12_345_678n);
  });

  it("reports a shortfall when the pool cannot deliver", () => {
    const q = quoteSwapExactOut(p, bins, true, 30_000_001n);
    expect(q.amountOut).toBe(30_000_000n);
    expect(q.shortfall).toBe("not enough liquidity for the whole amount");
  });

  it("sells base down through the bins below", () => {
    const below = pool(0, [-2, -1, 0]);
    const bs = [bin(-2, 0n, 3_000_000n), bin(-1, 0n, 3_000_000n), bin(0, 0n, 1_000_000n)];
    const q = quoteSwapExactOut(below, bs, false, 4_500_000n);
    expect(q.legs.map((l) => [l.bin.index, l.dOut])).toEqual([
      [0, 1_000_000n],
      [-1, 3_000_000n],
      [-2, 500_000n],
    ]);
    const last = q.legs.at(-1)!;
    expect(maxOutFor(last.dIn, last.bin.priceNum, 30n, false)).toBeGreaterThanOrEqual(500_000n);
  });
});
