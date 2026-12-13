// Demo client: a token launch on BinTide, built ONLY on the SDK's public
// exports. A team selling a new token (here tYES, a TESTNET FIXTURE) does not
// need a separate sale contract: one-sided deposits of the token into bins
// above the price are a sale ladder (each bin a limit order at a higher
// price), and buyers fill it by swapping. To show buyers the team cannot pull
// that liquidity at once, the team locks the share tokens it received in the
// contracts library's linear vesting through the SDK (D-41), so they release
// over the stated schedule only; anyone can check the lock with `verify`.
//
// A demonstration of the SDK, not a launchpad anyone should use. The import
// rule is enforced by boundary.test.ts.

import { BinTide, type BuiltTx, type Pair, type ShareLock } from "bintide-off-chain";

export type LaunchPlan = {
  /** Bins (above the current price) and how much of the token each sells. */
  ladder: { index: number; price: bigint; amount: bigint }[];
  /** Total tokens offered. */
  total: bigint;
  /** What the ladder raises in the quote asset if it all sells (before fees). */
  raises: bigint;
};

export class Launch {
  private constructor(
    private readonly sdk: BinTide,
    readonly pair: Pair,
  ) {}

  static async open(sdk: BinTide, pair: Pair): Promise<Launch> {
    await sdk.getPoolDepth(pair);
    return new Launch(sdk, pair);
  }

  /**
   * Spread `total` evenly over the bins at `indices`, which must exist and
   * lie above the active bin (a one-sided deposit of the token there is a
   * sell order; INVARIANTS H-5).
   */
  async plan(total: bigint, indices: number[]): Promise<LaunchPlan> {
    const { pool } = await this.sdk.getPoolDepth(this.pair);
    const below = indices.filter((i) => i <= pool.activeIndex);
    if (below.length) throw new Error(`bins ${below.join(", ")} are not above the price (active bin ${pool.activeIndex})`);
    const each = total / BigInt(indices.length);
    const ladder = [];
    for (const index of indices) {
      const q = await this.sdk.quoteDeposit(this.pair, index, each, 0n);
      if (!q.fillable) throw new Error(`bin ${index}: ${q.failure}`);
      ladder.push({ index, price: q.price, amount: each });
    }
    const raises = ladder.reduce((a, l) => a + (l.amount * l.price) / 1_000_000_000_000n, 0n);
    return { ladder, total: each * BigInt(indices.length), raises };
  }

  /**
   * One deposit per bin of the ladder, from `team`. Each is built only after
   * the previous one is on chain (`submit` signs, submits and waits), since
   * every deposit spends the team's UTxOs.
   */
  async placeLadder(
    plan: LaunchPlan,
    team: string,
    submit: (built: BuiltTx) => Promise<string>,
  ): Promise<{ index: number; shares: bigint; txHash: string }[]> {
    const out = [];
    for (const l of plan.ladder) {
      const q = await this.sdk.quoteDeposit(this.pair, l.index, l.amount, 0n);
      if (!q.fillable) throw new Error(`bin ${l.index}: ${q.failure}`);
      out.push({ index: l.index, shares: q.shares, txHash: await submit(await this.sdk.buildDeposit(q, team)) });
    }
    return out;
  }

  /** Lock the team's ladder shares, releasing linearly from `start` over `days`. */
  buildLock(shares: { index: number; shares: bigint }[], team: string, start: number, days: number): Promise<BuiltTx> {
    return this.sdk.buildShareLock({ pair: this.pair, shares, startTime: start, endTime: start + days * 86_400_000 }, team);
  }

  /**
   * What a buyer checks: the share locks of this pool whose beneficiary is
   * the team, and how much of each bin's shares are still locked now.
   */
  async verify(teamKeyHash: string, now?: number): Promise<ShareLock[]> {
    return (await this.sdk.shareLocks(this.pair, now)).filter((l) => l.beneficiary === teamKeyHash);
  }
}
