import { describe, expect, it } from "vitest";
import {
  beaconName,
  bitIsSet,
  depositShares,
  emptyBitmap,
  ladderPrice,
  maxOutFor,
  minInFor,
  nameIndex,
  setBit,
  shareName,
  withdrawAmounts,
} from "./math.js";

// The same vectors the Aiken tests use (on-chain/lib/bintide/ladder.ak and
// validators/swap.ak), computed independently with Python integers.
const BASE = 400_000_000_000n;
const STEP = 50n;
const FEE = 30n;

describe("ladder (INVARIANTS P-3: ladder_matches_sdk_vectors)", () => {
  it("matches the on-chain vectors", () => {
    expect(ladderPrice(BASE, STEP, 0)).toBe(400_000_000_000n);
    expect(ladderPrice(BASE, STEP, 1)).toBe(402_000_000_000n);
    expect(ladderPrice(BASE, STEP, -1)).toBe(398_009_950_248n);
    expect(ladderPrice(BASE, STEP, 200)).toBe(1_084_606_849_171n);
    expect(ladderPrice(BASE, STEP, -200)).toBe(147_518_891_404n);
  });
});

describe("swap amounts match the on-chain boundary tests", () => {
  it("BuyBase minimum payments", () => {
    expect(minInFor(10_000_000n, ladderPrice(BASE, STEP, 0), FEE, true)).toBe(4_012_037n);
    expect(minInFor(5_000_000n, ladderPrice(BASE, STEP, 1), FEE, true)).toBe(2_016_049n);
    expect(minInFor(3_000_000n, ladderPrice(BASE, STEP, 4), FEE, true)).toBe(1_227_865n);
    expect(minInFor(1n, ladderPrice(BASE, STEP, 0), FEE, true)).toBe(2n);
    expect(minInFor(10n ** 15n, ladderPrice(BASE, STEP, 0), FEE, true)).toBe(401_203_610_832_498n);
  });
  it("SellBase minimum payments", () => {
    expect(minInFor(4_000_000n, ladderPrice(BASE, STEP, 0), FEE, false)).toBe(10_030_091n);
    expect(minInFor(1_000_000n, ladderPrice(BASE, STEP, -1), FEE, false)).toBe(2_520_062n);
  });
  it("maxOutFor never exceeds what minInFor charges", () => {
    for (const dIn of [1n, 2n, 999n, 4_012_037n, 123_456_789n]) {
      const p = ladderPrice(BASE, STEP, 3);
      const out = maxOutFor(dIn, p, FEE, true);
      expect(minInFor(out, p, FEE, true) <= dIn).toBe(true);
      expect(minInFor(out + 1n, p, FEE, true) > dIn).toBe(true);
    }
  });
});

describe("shares", () => {
  const common = { priceNum: 402_000_000_000n, minFirstDeposit: 10_000_000n * 10n ** 12n, lockedShares: 1_000n };
  it("first deposit locks shares (H-3)", () => {
    expect(depositShares({ ...common, totalShares: 0n, x0: 0n, y0: 0n, dx: 25_000_000n, dy: 0n })).toEqual({
      minted: 10_049_000n,
      newTotal: 10_050_000n,
    });
    expect(depositShares({ ...common, totalShares: 0n, x0: 0n, y0: 0n, dx: 24_800_000n, dy: 0n })).toBeNull();
  });
  it("later deposits round down (H-2)", () => {
    expect(depositShares({ ...common, totalShares: 10_050_000n, x0: 25_000_000n, y0: 0n, dx: 5_000_000n, dy: 0n })).toEqual({
      minted: 2_010_000n,
      newTotal: 12_060_000n,
    });
    expect(depositShares({ ...common, totalShares: 10_050_000n, x0: 25_000_000n, y0: 0n, dx: 1n, dy: 0n })).toBeNull();
  });
  it("withdrawals round down (H-4)", () => {
    expect(withdrawAmounts(25_000_000n, 0n, 10_049_000n, 10_050_000n)).toEqual({ dx: 24_997_512n, dy: 0n });
  });
});

describe("names and bitmap", () => {
  it("encodes names like the on-chain module", () => {
    expect(beaconName(0)).toBe("018000");
    expect(shareName(-1)).toBe("027fff");
    expect(nameIndex(beaconName(-200), "01")).toBe(-200);
    expect(nameIndex(shareName(5), "01")).toBeNull();
  });
  it("sets bits most significant first", () => {
    let b = emptyBitmap(401);
    expect(b.length).toBe(102);
    b = setBit(setBit(b, 0), 9);
    expect(b.slice(0, 4)).toBe("8040");
    expect(bitIsSet(b, 0) && bitIsSet(b, 9) && !bitIsSet(b, 1)).toBe(true);
    expect(() => setBit(b, 0)).toThrow();
  });
});
