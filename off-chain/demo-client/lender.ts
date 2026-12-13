// Demo client: a lender's two needs from BinTide, built ONLY on the SDK's
// public exports. A lender takes base (ADA) as collateral and lends quote
// (tUSD), and it needs:
//
//   1. a price to value collateral: the external price (in this demo the
//      signed TESTNET FIXTURE feed; a production lender would use an
//      independent oracle), never this pool's own price alone;
//   2. a depth signal and an exit: how much quote the pool's bids hold within
//      5% of the price caps what the lender lends against this market, and a
//      liquidation sells seized collateral into the bins.
//
// The tokens are TESTNET FIXTUREs. A demonstration of the SDK, not a lender
// anyone should use. The import rule is enforced by boundary.test.ts.

import { BinTide, PRICE_SCALE, type BuiltTx, type Pair, type SwapQuoteView } from "bintide-off-chain";

export type LendingTerms = {
  /** Loan-to-value against the external price, bps. */
  maxLtvBps: bigint;
  /** The share of the bids within 5% of the price the lender may rely on, bps. */
  depthShareBps: bigint;
  /** Refuse to lend if the external price is older than this. */
  maxPriceAgeMs: number;
};

export type BorrowLimit = {
  collateral: bigint;
  /** Collateral value at the external price, in quote units. */
  collateralValue: bigint;
  byLtv: bigint;
  /** What the pool's bids within 5% would absorb in a liquidation, times depthShareBps. */
  byDepth: bigint;
  /** The smaller of the two: what may be lent. */
  limit: bigint;
  /** Why the limit is zero, when it is. */
  refused?: string;
};

export class Lender {
  private constructor(
    private readonly sdk: BinTide,
    readonly pair: Pair,
    readonly terms: LendingTerms,
  ) {}

  static async open(sdk: BinTide, pair: Pair, terms: LendingTerms): Promise<Lender> {
    const [pool] = await sdk.discoverPools(pair);
    if (!pool) throw new Error("no pool for this pair");
    return new Lender(sdk, pair, terms);
  }

  /** How much quote may be lent against `collateral` base. */
  async borrowLimit(collateral: bigint): Promise<BorrowLimit> {
    const p = await this.sdk.getPrice(this.pair);
    const zero = (refused: string): BorrowLimit => ({ collateral, collateralValue: 0n, byLtv: 0n, byDepth: 0n, limit: 0n, refused });
    if (!p.external) return zero("no external price");
    if (p.external.ageMs > this.terms.maxPriceAgeMs) return zero(`the external price is ${Math.round(p.external.ageMs / 60_000)} min old`);
    if (!p.observation) return zero("no depth observation for this pool");
    if (p.observation.stale) return zero("the pool's depth observation is stale");
    const collateralValue = (collateral * p.external.price) / PRICE_SCALE;
    const byLtv = (collateralValue * this.terms.maxLtvBps) / 10_000n;
    const byDepth = (p.observation.bidFar * this.terms.depthShareBps) / 10_000n;
    const limit = byLtv < byDepth ? byLtv : byDepth;
    return { collateral, collateralValue, byLtv, byDepth, limit };
  }

  /** Quote selling seized collateral into the bins (exact input), refusing less than `minOut`. */
  async quoteLiquidation(collateral: bigint, minOut: bigint): Promise<SwapQuoteView> {
    const q = await this.sdk.quoteSwap({ pair: this.pair, side: "sell", amount: collateral, exact: "in" });
    if (q.fillable && q.amountOut < minOut) return { ...q, fillable: false, failure: `the bins pay ${q.amountOut}, below the debt ${minOut}` };
    return q;
  }

  /** Build the liquidation for the lender's address to sign. */
  buildLiquidation(quote: SwapQuoteView, address: string): Promise<BuiltTx> {
    return this.sdk.buildSwap(quote, address);
  }
}
