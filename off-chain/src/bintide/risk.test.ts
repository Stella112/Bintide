import { describe, expect, it } from "vitest";

import { alertsFor, baseExposureBps, flatOutput, flatPoolLike, impactBps, planRebalance } from "./risk.js";

const S = 1_000_000_000_000n;
const P = 400_000_000_000n; // 0.4 quote per base

const position = (over: Partial<Parameters<typeof alertsFor>[0]> = {}) => ({
  positionId: "pool:addr",
  bins: [{ index: 0, base: 10_000_000n, quote: 4_000_000n }],
  redeem: { base: 10_000_000n, quote: 4_000_000n },
  activePrice: P,
  inRange: true,
  warnings: [],
  ...over,
});

describe("alerts", () => {
  it("base exposure is the base asset's share of the value", () => {
    expect(baseExposureBps(position())).toBe(5_000); // 4 + 4
    expect(baseExposureBps({ redeem: { base: 0n, quote: 0n }, activePrice: P })).toBe(0);
  });

  it("a balanced in-range position raises nothing", () => {
    expect(alertsFor(position(), 0n)).toEqual([]);
  });

  it("raises each condition separately", () => {
    const a = alertsFor(
      position({
        inRange: false,
        redeem: { base: 100_000_000n, quote: 0n },
        observation: { ageMs: 3_600_000, stale: true },
        cover: [
          { policyName: "50aaaaaaaaaaaa", state: "held", expired: false, termEnd: 10_000_000n, cap: 1n },
          { policyName: "50bbbbbbbbbbbb", state: "active", expired: true, termEnd: 0n, cap: 1n },
        ],
        warnings: ["cover pool near capacity: 85% of capital reserved"],
      }),
      1_000n,
    );
    expect(a.map((x) => x.kind)).toEqual(["out-of-range", "exposure", "observation-stale", "cover-held", "cover-expiring", "cover-expired", "cover-pool-capacity"]);
  });

  it("the exposure limit is the caller's", () => {
    const p = position({ redeem: { base: 30_000_000n, quote: 4_000_000n } }); // 12 vs 4: 75% base
    expect(alertsFor(p, 0n).some((x) => x.kind === "exposure")).toBe(false);
    expect(alertsFor(p, 0n, { maxExposureBps: 7_000 }).some((x) => x.kind === "exposure")).toBe(true);
  });

  it("an empty position says so and nothing else", () => {
    expect(alertsFor(position({ bins: [] }), 0n).map((x) => x.kind)).toEqual(["empty"]);
  });
});

describe("rebalance plan", () => {
  it("spreads the value equally, base above, quote below, both at the active bin", () => {
    const plan = planRebalance(position(), 0, [-1, 0, 1]); // value 8 tUSD
    const each = 8_000_000n / 3n;
    expect(plan.deposits).toEqual([
      { index: -1, base: 0n, quote: each },
      { index: 0, base: ((each - each / 2n) * S) / P, quote: each / 2n },
      { index: 1, base: (each * S) / P, quote: 0n },
    ]);
    expect(plan.withdraw).toEqual([0]);
    expect(plan.valueInQuote).toBe(8_000_000n);
  });

  it("asks for a swap only for the shortfall of one asset", () => {
    const allAsks = planRebalance(position(), 0, [1, 2]); // needs 20 base, has 10
    expect(allAsks.swap).toEqual({ side: "buy", amountOut: 2n * ((4_000_000n * S) / P) - 10_000_000n });
    const allBids = planRebalance(position(), 0, [-2, -1]); // needs 8 quote, has 4
    expect(allBids.swap).toEqual({ side: "sell", amountOut: 4_000_000n });
    expect(allBids.transactions).toBe(1 + 1 + 2);
  });

  it("refuses an empty target list", () => {
    expect(() => planRebalance(position(), 0, [])).toThrow(/at least one/);
  });
});

describe("flat pool comparison", () => {
  it("constant product output, fee from the input, rounded down", () => {
    expect(flatOutput(1_000n, 10_000n, 10_000n, 0n)).toBe(909n); // 10000*1000/11000 = 909.09
    expect(flatOutput(1_000n, 10_000n, 10_000n, 30n)).toBe(906n);
    expect(flatOutput(0n, 10_000n, 10_000n, 30n)).toBe(0n);
  });

  it("the flat pool holds the same value, half in each asset at the price", () => {
    const f = flatPoolLike([{ base: 20_000_000n, quote: 0n }, { base: 0n, quote: 8_000_000n }], P);
    expect(f.valueInQuote).toBe(16_000_000n);
    expect(f.quote).toBe(8_000_000n);
    expect(f.base).toBe(20_000_000n);
  });

  it("impact is zero at the spot price and grows with the shortfall", () => {
    expect(impactBps(4_000_000n, 10_000_000n, P, true, 0n)).toBe(0);
    expect(impactBps(4_000_000n, 9_000_000n, P, true, 0n)).toBe(1_000);
    expect(impactBps(10_000_000n, 4_000_000n, P, false, 0n)).toBe(0);
  });
});
