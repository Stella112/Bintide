// Range Cover arithmetic off-chain must equal cover_math.ak (INVARIANTS C-1, C-2).
import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";

import { deserializeAddress, serializeData } from "@meshsdk/core";
import { vestingScriptAddress } from "@contracts-library/meshjs";
import { coverPoolData, coverValue, DAY_MS, decodeCoverDatum, diverged, feedMessage, payout, premium, redeemOf, VESTING_HASH } from "./cover.js";
import { generateFeedKey, signFeed } from "../fixture-feed.js";

const demo = { r0: 100n, kt: 5n, ku: 1n, kw: 2n, kd: 1n, kv: 10n };

describe("cover math (mirrors cover_math.ak)", () => {
  it("payout: the five named cases", () => {
    expect(payout(1_000n, 1_000n, 0n, 10_000n, 500n)).toBe(0n); // no loss
    expect(payout(1_000n, 951n, 50n, 10_000n, 500n)).toBe(0n); // below the deductible
    expect(payout(10_000n, 1_000n, 0n, 10_000n, 500n)).toBe(500n); // above the cap
    expect(payout(10_000n, 10_100n, 0n, 10_000n, 5_000n)).toBe(0n); // fees exceed the loss
    expect(payout(1_001n, 1_000n, 0n, 8_000n, 500n)).toBe(0n); // one unit rounds down
    expect(payout(1_002n, 1_000n, 0n, 8_000n, 500n)).toBe(1n);
    expect(payout(5_000n, 4_000n, 100n, 5_000n, 10_000n)).toBe(450n);
  });

  it("premium: the D-31 worked example and the cover.ak buy test", () => {
    expect(premium(demo, 1_000_000n, 10n, 7n * DAY_MS, 0n, 5_000n)).toBe(30_500n);
    expect(premium(demo, 5_000_000n, 1n, 604_800_000n, 0n, 500n)).toBe(220_000n);
    expect(premium(demo, 1_000_000n, 10n, 1n, 0n, 5_000n)).toBe(premium(demo, 1_000_000n, 10n, DAY_MS, 0n, 5_000n));
  });

  it("premium: volatility, as cover_math.ak premium_rises_with_volatility and cover.ak premium_includes_volatility", () => {
    expect(premium(demo, 1_000_000n, 10n, 7n * DAY_MS, 0n, 5_000n, 100n)).toBe(premium(demo, 1_000_000n, 10n, 7n * DAY_MS, 0n, 5_000n, 0n) + 1_000n);
    expect(premium(demo, 5_000_000n, 1n, 604_800_000n, 0n, 500n, 100n)).toBe(225_000n);
  });

  it("values and divergence", () => {
    expect(coverValue(0n, 4_011_033n, 10n ** 12n, 2n * 10n ** 12n)).toBe(8_022_066n);
    expect(diverged(1_050n, 1_000n, 500n)).toBe(false);
    expect(diverged(1_051n, 1_000n, 500n)).toBe(true);
  });

  it("redeemOf rounds each bin down, as a withdrawal does", () => {
    const bin = (index: number, x: bigint, y: bigint, totalShares: bigint) => ({ utxo: null as never, index, priceNum: 0n, totalShares, x, y });
    expect(redeemOf([bin(0, 0n, 4_012_037n, 4_000_000n)], [{ index: 0, shares: 3_999_000n }])).toEqual({ base: 0n, quote: 4_011_033n });
  });
});

describe("TESTNET FIXTURE feed", () => {
  it("signs the message price_source.ak verifies", () => {
    const key = generateFeedKey();
    const pair = "b0".repeat(28);
    const f = signFeed(key, pair, 10n ** 12n, 2n * 10n ** 12n, 1_099_990_000n);
    const msg = feedMessage(pair, 10n ** 12n, 2n * 10n ** 12n, 1_099_990_000n);
    expect(msg.length).toBe(2 * (28 + 16 + 16 + 8));
    const pub = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key.publicKeyHex, "hex")]), format: "der", type: "spki" });
    expect(verify(null, Buffer.from(msg, "hex"), pub, Buffer.from(f.signature, "hex"))).toBe(true);
  });
});

describe("streamed payouts and the per-term cap (D-38)", () => {
  it("VESTING_HASH is the hash in the contracts library's own vesting address", () => {
    expect(deserializeAddress(vestingScriptAddress(0)).scriptHash).toBe(VESTING_HASH);
  });

  it("the cover-pool datum round-trips with period and sold", () => {
    const d = { totalShares: 5n, reserved: 6n, period: 7n, sold: 8n };
    const cbor = serializeData(coverPoolData(d));
    const u = { input: { txHash: "00".repeat(32), outputIndex: 0 }, output: { address: "", amount: [], plutusData: cbor } };
    expect(decodeCoverDatum(u)).toEqual({ kind: "pool", ...d });
  });
});

describe("card gateway fee (item 8)", () => {
  it("Paystack NG local list price: waived flat under NGN 2,500, capped at NGN 2,000 (kobo)", async () => {
    const { gatewayFee, PAYSTACK_NG_LOCAL: P } = await import("./sdk.js");
    expect(gatewayFee(200_000n, P)).toBe(3_000n); // NGN 2,000: 1.5% only
    expect(gatewayFee(1_000_000n, P)).toBe(25_000n); // NGN 10,000: 150 + 100
    expect(gatewayFee(100_000_000n, P)).toBe(200_000n); // NGN 1,000,000: capped
  });
});
