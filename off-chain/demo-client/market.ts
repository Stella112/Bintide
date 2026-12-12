// Demo client: a small prediction market built ONLY on the BinTide SDK's
// public exports (the "bintide-off-chain" package entry). A market is a pool
// of a YES token against a dollar token; each bin is a probability level,
// because a YES token that pays 1 dollar if the event happens is worth the
// probability of the event. Buying YES moves the price, and so the odds, up.
//
// The YES and dollar tokens of the demo are TESTNET FIXTUREs. This is a
// demonstration that the SDK is pluggable, not a market anyone should use.
//
// The import rule is enforced by demo-client/boundary.test.ts.

import {
  BinTide,
  PRICE_SCALE,
  type BuiltTx,
  type DepositQuoteView,
  type Pair,
  type PositionView,
  type SwapQuoteView,
} from "bintide-off-chain";

/** One probability level: a bin, with what is on offer there. */
export type OddsLevel = {
  /** Probability in basis points (10 000 = certain), from the bin's price. */
  probabilityBps: number;
  /** YES tokens offered here (bins at or above the current odds). */
  yesOffered: bigint;
  /** Dollars bid for YES here (bins at or below the current odds). */
  dollarsBid: bigint;
};

const toBps = (price: bigint) => Number((price * 10_000n) / PRICE_SCALE);
const fromBps = (bps: number) => (BigInt(bps) * PRICE_SCALE) / 10_000n;

export class PredictionMarket {
  private constructor(
    private readonly sdk: BinTide,
    readonly pair: Pair,
    readonly poolId: string,
    readonly question: string,
  ) {}

  /** Find the market's pool (SDK action 1: discover). */
  static async open(sdk: BinTide, pair: Pair, question: string): Promise<PredictionMarket> {
    const [pool] = await sdk.discoverPools(pair);
    if (!pool) throw new Error("no pool for this market");
    return new PredictionMarket(sdk, pair, pool.poolId, question);
  }

  /** The market's current probability of YES, in bps: the price of the active bin. */
  async probabilityBps(): Promise<number> {
    return toBps((await this.sdk.getPrice(this.pair)).activePrice);
  }

  /** The order book as probability levels. */
  async odds(): Promise<OddsLevel[]> {
    const depth = await this.sdk.getPoolDepth(this.pair);
    return depth.bins.map((b) => ({ probabilityBps: toBps(b.price), yesOffered: b.base, dollarsBid: b.quote }));
  }

  /** Quote buying YES with `dollars` (SDK action 2: quote). */
  quoteBuyYes(dollars: bigint, slippageBps = 50): Promise<SwapQuoteView> {
    return this.sdk.quoteSwap({ pair: this.pair, side: "buy", amount: dollars, exact: "in", slippageBps });
  }

  /** Quote selling `yes` YES tokens for dollars. */
  quoteSellYes(yes: bigint, slippageBps = 50): Promise<SwapQuoteView> {
    return this.sdk.quoteSwap({ pair: this.pair, side: "sell", amount: yes, exact: "in", slippageBps });
  }

  /** Build the trade for `address` to sign (SDK action 3: build). */
  buildTrade(quote: SwapQuoteView, address: string): Promise<BuiltTx> {
    return this.sdk.buildSwap(quote, address);
  }

  /**
   * Back YES at `probabilityBps` or better: a limit order bidding `dollars`
   * for YES at that level, filled only if the odds fall to it.
   */
  quoteBackYes(probabilityBps: number, dollars: bigint): Promise<DepositQuoteView> {
    return this.sdk.quoteLimitOrder({ pair: this.pair, side: "buy", price: fromBps(probabilityBps), amount: dollars });
  }

  /** A market maker's liquidity in this market (SDK action 4: position lookup). */
  async position(owner: string): Promise<PositionView | undefined> {
    return (await this.sdk.getPositions(owner)).find((p) => p.poolId === this.poolId);
  }
}
