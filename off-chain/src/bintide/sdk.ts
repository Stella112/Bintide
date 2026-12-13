// The BinTide SDK: the public actions other apps use (docs/DESIGN.md §12).
//
//   1. discover pools for a pair          discoverPools
//   2. quote a swap, deposit, limit order quoteSwap, quoteDeposit, quoteLimitOrder
//   3. build a transaction from a quote   buildSwap, buildDeposit, buildLimitOrder, buildWithdraw
//   4. look up a position                 getPosition, getPositions, simulatePosition
//   5. buy cover for a position           quoteCover, buildCoveredPosition (on-chain parametric cover)
//
// Plus the depth and price views (getPoolDepth, getPrice) and the swap path
// that recovers from stale state (executeSwap). Every build returns an
// UNSIGNED transaction; the caller's wallet signs it. Amounts are bigints;
// prices are scaled by PRICE_SCALE (10^12) and are quote per base unit.

import { type BuiltTx, type NetworkInput, type Payer, type TxWallet, type UTxO } from "@meshsdk/core";

/** The unsigned transaction every build returns; sign it with `sign({ signers })`, then `submit()`. */
export type { BuiltTx };

import { type ChainAccess, type SettingsRef } from "../contract.js";
import { chainTime } from "../settings.js";
import { bitIsSet, depositShares, ladderPrice, PRICE_SCALE, shareName, withdrawAmounts } from "./math.js";
import { announcements, beaconAddress } from "./discovery.js";
import { depthGuardParts, GUARD_WINDOW_MS } from "./depth-guard.js";
import { buySideDepth, scheduleOf, sellLadder, type UnlockSchedule } from "./unlocks.js";
import { BinTideObservation, type Observation, type ObservationParams } from "./observation.js";
import { BinTideCover, DEMO_COVER, type CoverParams, type CoverPoolView, type CoverQuote, type PolicyDatum } from "./cover.js";
import { addWitnesses, deserializeAddress, deserializeDatum, pubKeyAddress, serializeAddressObj, TxBuilder } from "@meshsdk/core";
import { claimParts, lockParts, requiredRemainder, vestingScript, type VestingDatum } from "@contracts-library/meshjs";
import { alertsFor, flatOutput, flatPoolLike, impactBps, planRebalance, type Alert, type AlertLimits, type RebalancePlan } from "./risk.js";
import {
  amountOf,
  BinTidePool,
  quoteSwap as quoteExactIn,
  quoteSwapExactOut,
  unitOf,
  type AssetId,
  type BinState,
  type EpochClock,
  type OutRef,
  type PoolState,
  type SwapQuote,
} from "./pool.js";

// ------------------------------------------------------------------ types

/** A trading pair: the base asset is priced in the quote asset. */
export type Pair = { base: AssetId; quote: AssetId };

/** A pair as one string: `<base unit>-<quote unit>`, ADA as `lovelace`. */
export function pairKey(p: Pair): string {
  return `${unitOf(p.base)}-${unitOf(p.quote)}`;
}

export function parsePair(key: string): Pair {
  const parts = key.split("-");
  if (parts.length !== 2) throw new Error(`a pair is "<base unit>-<quote unit>", got "${key}"`);
  const asset = (u: string): AssetId => (u === "lovelace" ? { policy: "", name: "" } : { policy: u.slice(0, 56), name: u.slice(56) });
  return { base: asset(parts[0]!), quote: asset(parts[1]!) };
}

const samePair = (a: Pair, b: Pair) => pairKey(a) === pairKey(b);

/**
 * One deployed pool, as recorded at deployment (the pool registry): enough to
 * re-derive its scripts and find it on chain. JSON-safe.
 */
export type PoolRecord = {
  /** D-51: the pool's depth guard is registered, so checkouts enforce their floor on chain. */
  depthGuard?: boolean;
  /** A display name, e.g. "ADA/tUSD". */
  name: string;
  seed: OutRef;
  settings: SettingsRef;
  refScripts: { policy: OutRef; spend: OutRef; swap: OutRef; stake?: OutRef };
  /** D-40: a staked pool's stake operator (its bins carry the pool's stake script). */
  stake?: { operator: string };
  /** D-46: a staked pool's epoch clock, read from the chain at deployment. */
  epoch?: EpochClock;
  /** The pool's price observation, if one was created. */
  observation?: ObservationParams;
  /** The pool's Range Cover, if deployed; it needs the observation. */
  cover?: CoverRecord;
  /** Assets of this pool that are TESTNET FIXTUREs, by unit, with their label. */
  fixtures?: Record<string, string>;
};

/** A deployed cover pool. JSON-safe: parameters are decimal strings; unset ones take DEMO_COVER. */
export type CoverRecord = {
  seed: OutRef;
  /** TESTNET FIXTURE: the price feed's Ed25519 public key (hex). */
  feedKey: string;
  /** Where the TESTNET FIXTURE feed publishes signed prices. */
  feedAddress: string;
  /** D-54: this cover takes Pyth prices instead of the fixture feed. */
  pyth?: { statePolicy: string; baseFeedId: number };
  params?: Partial<Record<keyof typeof DEMO_COVER, string>>;
  /** D-45: the cover pool's stake operator; its capital is delegated and earns rewards. */
  stakeOperator?: string;
};

/** The cover status of one policy, as a position view shows it. */
export type CoverStatus = {
  policyName: string;
  state: "active" | "held";
  heldSince?: bigint;
  cap: bigint;
  coverBps: bigint;
  deductible: bigint;
  termEnd: bigint;
  premium: bigint;
  bins: number[];
  expired: boolean;
};

export type BinTideOptions = {
  provider: ChainAccess;
  network: NetworkInput;
  /** The pool registry. Discovery reads each on chain and keeps the ones found. */
  pools: PoolRecord[];
  /** The default payer and signer; builds may name another payer (a wallet or an address). */
  wallet?: TxWallet;
  /** D-54: signed Pyth updates (server side; see pythRest). Needed to settle Pyth-priced cover. */
  pythUpdate?: (feedId: number) => Promise<string>;
  /**
   * D-50: also find pools from their pair beacons on chain, trusting only this
   * Settings instance (and, for staked pools, this epoch clock).
   */
  discovery?: { settings: SettingsRef; epoch?: EpochClock };
  /** How long a quote stays valid, in ms (default 120 000). */
  quoteTtlMs?: number;
  /** An observation older than this is flagged stale, in ms (default 3 600 000). */
  staleAfterMs?: number;
};

export type PoolInfo = {
  name: string;
  poolId: string;
  /** The pool state's address. */
  address: string;
  /** Where the bins live; differs from `address` for a staked pool (D-40). */
  binAddress: string;
  /** Whether the bins' ADA is staked through the pool's stake script. */
  staked: boolean;
  pair: Pair;
  pairKey: string;
  activeIndex: number;
  /** Price of the active bin, scaled by 10^12. */
  price: bigint;
  feeBps: bigint;
  stepBps: bigint;
  maxBinsPerSwap: number;
  binCount: number;
  fixtures: Record<string, string>;
};

export type DepthBin = { index: number; price: bigint; base: bigint; quote: bigint; side: "ask" | "bid" | "active" };

export type SwapRequest = {
  pair: Pair;
  /** "buy" pays quote for base; "sell" pays base for quote. */
  side: "buy" | "sell";
  /** The input for `exact: "in"`, the output for `exact: "out"`. */
  amount: bigint;
  exact?: "in" | "out";
  /** Refuse a quote that needs more bins (default: the pool's cap). */
  maxBins?: number;
  /** Tolerance for a rebuild against moved state, in bps (default 50). */
  slippageBps?: number;
};

export type QuoteLeg = { index: number; price: bigint; amountIn: bigint; amountOut: bigint };

export type SwapQuoteView = {
  kind: "swap";
  poolId: string;
  request: SwapRequest;
  amountIn: bigint;
  amountOut: bigint;
  fee: bigint;
  /**
   * D-39: the protocol fee paid to the treasury on top of amountIn, in the
   * input asset, at Settings' rate when quoted (an ADA fee output holds at
   * least 1 ADA; a token fee output also carries its minimum ADA).
   */
  protocolFee?: bigint;
  protocolFeeBps?: bigint;
  /** Exact-in: the least output a rebuild may accept. Exact-out: equals amountOut. */
  minReceived: bigint;
  /** Exact-out: the most input a rebuild may pay. Exact-in: equals amountIn. */
  maxPaid: bigint;
  binsUsed: number;
  legs: QuoteLeg[];
  newActiveIndex: number;
  newPrice: bigint;
  /** The UTxOs the quote was computed from: the pool state, then each bin. */
  dependsOn: OutRef[];
  /** POSIX ms: the quote's window. A swap built from it cannot land after validUntil. */
  validFrom: number;
  validUntil: number;
  fillable: boolean;
  /** Why it cannot be filled in full; set exactly when fillable is false. */
  failure?: string;
};

export type DepositQuoteView = {
  kind: "deposit";
  poolId: string;
  index: number;
  price: bigint;
  base: bigint;
  quote: bigint;
  /** Shares the deposit mints, rounded down. */
  shares: bigint;
  binExists: boolean;
  /** "limit-sell" (base above the price), "limit-buy" (quote below) or "active". */
  role: "limit-sell" | "limit-buy" | "active";
  fillable: boolean;
  failure?: string;
};

export type LimitOrderRequest = {
  pair: Pair;
  /** "sell": offer base at `price` or above; "buy": offer quote for base at `price` or below. */
  side: "sell" | "buy";
  /** The limit price, scaled by 10^12. The order goes in the nearest bin on the right side of it. */
  price: bigint;
  /** Base to sell, or quote to spend. */
  amount: bigint;
};

/** What a provider put in, to compare against: needed for fees earned and hold value. */
export type PositionEntry = { base: bigint; quote: bigint };

export type PositionBin = {
  index: number;
  price: bigint;
  shares: bigint;
  totalShares: bigint;
  /** The reserves these shares redeem now, rounded down. */
  base: bigint;
  quote: bigint;
};

export type PositionView = {
  /** `<pool id>:<owner address>`. */
  positionId: string;
  poolId: string;
  pair: Pair;
  owner: string;
  bins: PositionBin[];
  redeem: { base: bigint; quote: bigint };
  /** The redemption value at the active price, in quote units. */
  valueInQuote: bigint;
  activeIndex: number;
  activePrice: bigint;
  /** True when a bin held is the active bin, or bins are held on both sides of it. */
  inRange: boolean;
  /** Only with an entry: the entry held instead, valued at the active price. */
  holdValueInQuote?: bigint;
  /** Only with an entry: valueInQuote - holdValueInQuote. Fees are inside the redemption value. */
  vsHold?: bigint;
  observation?: { ageMs: number; stale: boolean };
  /** The owner's Range Cover policies on this pool (their shares are locked in the cover script). */
  cover?: CoverStatus[];
  /** One warning per condition; never a single safety score. */
  warnings: string[];
};

export type PoolSnapshot = {
  poolId: string;
  activeIndex: number;
  bins: { index: number; base: bigint; quote: bigint; txHash: string }[];
  observation?: { lastUpdate: bigint; txHash: string };
  policies: { name: string; state: string; owner: string; cap: bigint }[];
};

export type ScenarioResult = {
  price: bigint;
  base: bigint;
  quote: bigint;
  valueInQuote: bigint;
  holdValueInQuote?: bigint;
};

export type PriceView = {
  poolId: string;
  activeIndex: number;
  activePrice: bigint;
  observation?: Observation & { ageMs: number; stale: boolean; nearUpBps: number; nearDownBps: number; farUpBps: number; farDownBps: number };
  /**
   * TESTNET FIXTURE: the external price from the signed feed Range Cover
   * settles at, as quote per base scaled by 10^12. A separate signal from the
   * pool's own price, never merged with it.
   */
  external?: { price: bigint; timestamp: bigint; ageMs: number; label: "TESTNET FIXTURE" | "PYTH"; divergenceBps: number };
};

export class StaleQuoteError extends Error {
  constructor(readonly spent: OutRef[]) {
    super(`the quote's state changed: ${spent.map((r) => `${r.txHash}#${r.outputIndex}`).join(", ")} spent`);
  }
}

export type ExecuteResult = {
  txHash: string;
  quote: SwapQuoteView;
  attempts: number;
  /** True when the first build was stale and the swap was rebuilt against the current state. */
  rebuilt: boolean;
  partial: boolean;
};

// ------------------------------------------------------------------ client

type Entry = { record: PoolRecord; pool: BinTidePool; observation?: BinTideObservation; cover?: BinTideCover };

function coverParams(poolId: string, observationHash: string, r: CoverRecord): CoverParams {
  const p = { ...DEMO_COVER } as Record<keyof typeof DEMO_COVER, bigint>;
  for (const [k, v] of Object.entries(r.params ?? {})) p[k as keyof typeof DEMO_COVER] = BigInt(v as string);
  return { poolId, observationHash, feedKey: r.feedKey, ...p, ...(r.stakeOperator ? { stakeOperator: r.stakeOperator } : {}), ...(r.pyth ? { pyth: r.pyth } : {}) };
}

export type SwapStats = { built: number; stale: number; rebuilt: number; failed: number };

/** The price feed's depth on the side a checkout consumes, against its floor. */
export type CheckoutDepth = { near: bigint; floor: bigint; ageMs: number; stale: boolean };

/**
 * Item 8: a card gateway's fee on `amount` (percentage in bps, a flat fee
 * waived below a threshold, a cap, all in the amount's unit).
 */
/** Paystack Nigeria, local cards, list price read from paystack.com/pricing on 13 Dec 2026 (VERIFIED.md). Kobo. */
export const PAYSTACK_NG_LOCAL = { bps: 150n, flat: 10_000n, flatWaivedBelow: 250_000n, cap: 200_000n, settlement: "T+1" } as const;

export function gatewayFee(amount: bigint, terms: { bps: bigint; flat?: bigint; flatWaivedBelow?: bigint; cap?: bigint }): bigint {
  const waived = terms.flatWaivedBelow !== undefined && amount < terms.flatWaivedBelow;
  const fee = (amount * terms.bps + 9_999n) / 10_000n + (waived ? 0n : (terms.flat ?? 0n));
  return terms.cap !== undefined && fee > terms.cap ? terms.cap : fee;
}

/** The plan a quote was made from, kept out of the JSON view. */
const plans = new WeakMap<SwapQuoteView, { state: PoolState; swap: SwapQuote }>();

const refOf = (u: UTxO): OutRef => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });
const same = (a: OutRef, b: OutRef) => a.txHash === b.txHash && a.outputIndex === b.outputIndex;
const bps = (ratio: number) => Math.round(ratio * 10_000);

/** Share tokens locked in the contracts library's linear vesting (D-41). */
export type ShareLock = {
  utxo: OutRef;
  /** Key hash that receives the shares as they vest (and may recover them after `recoveryTime`). */
  beneficiary: string;
  bins: { index: number; total: bigint; stillLocked: bigint }[];
  startTime: number;
  endTime: number;
  recoveryTime: number;
};

/** Each bin's value in quote units at its own price; the three largest. */
export function largestBins(bins: { index: number; x: bigint; y: bigint; priceNum: bigint }[]): { index: number; value: bigint; shareBps: bigint }[] {
  const valued = bins.map((b) => ({ index: b.index, value: (b.x * b.priceNum) / PRICE_SCALE + b.y }));
  const total = valued.reduce((s, b) => s + b.value, 0n);
  if (total === 0n) return [];
  return valued
    .sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : a.index - b.index))
    .slice(0, 3)
    .filter((b) => b.value > 0n)
    .map((b) => ({ ...b, shareBps: (b.value * 10_000n) / total }));
}

export class BinTide {
  private readonly entries: Entry[];
  private readonly quoteTtlMs: number;
  private readonly staleAfterMs: number;

  constructor(private readonly options: BinTideOptions) {
    const input = { provider: options.provider, network: options.network, wallet: options.wallet, pythUpdate: options.pythUpdate };
    this.entries = options.pools.map((record) => {
      const pool = new BinTidePool(input, { seed: record.seed, settings: record.settings, refScripts: record.refScripts, stake: record.stake, epoch: record.epoch });
      const observation = record.observation ? new BinTideObservation(input, pool, record.observation) : undefined;
      const cover =
        record.cover && observation
          ? new BinTideCover(input, pool, observation, record.cover.seed, coverParams(pool.poolId, observation.script.hash, record.cover))
          : undefined;
      return { record, pool, observation, cover };
    });
    this.quoteTtlMs = options.quoteTtlMs ?? 120_000;
    this.staleAfterMs = options.staleAfterMs ?? 3_600_000;
  }

  /** The pool's contract objects, for operators and tests (not one of the five public actions). */
  async contracts(pair: Pair | string): Promise<{ pool: BinTidePool; observation?: BinTideObservation; cover?: BinTideCover }> {
    const { e } = await this.resolve(pair);
    return { pool: e.pool, observation: e.observation, cover: e.cover };
  }

  // ------------------------------------------------------- 1. discover

  /** Every registered pool found on chain, for `pair` if given. */
  /** The pair's pools announced on chain and not yet known, each verified before it is kept. */
  async discoverFromBeacons(pair: Pair): Promise<void> {
    const trust = this.options.discovery;
    if (!trust) return;
    const { provider, network, wallet } = this.options;
    const networkId = trust.settings.address.startsWith("addr_test") ? 0 : 1;
    for (const a of await announcements(provider, beaconAddress(networkId), pair.base, pair.quote)) {
      if (this.entries.some((e) => e.pool.poolId === a.poolId)) continue;
      if (a.operator && !trust.epoch) continue;
      try {
        const stake = a.operator ? { operator: a.operator } : undefined;
        const epoch = a.operator ? trust.epoch : undefined;
        const [policy, spendRef, swap, stakeRef] = a.refs;
        if (!policy || !spendRef || !swap) continue;
        const refScripts = { policy, spend: spendRef, swap, ...(stakeRef ? { stake: stakeRef } : {}) };
        const record: PoolRecord = { name: `beacon:${a.poolId.slice(0, 8)}`, seed: a.seed, settings: trust.settings, stake, epoch, refScripts };
        const pool = new BinTidePool({ provider, network, wallet }, { seed: a.seed, settings: trust.settings, stake, epoch, refScripts });
        // The id must derive from the seed, and the pool NFT must sit at the
        // address these scripts give, with this pair.
        if (pool.poolId !== a.poolId) continue;
        const { config } = await pool.poolState();
        if (!samePair(pair, { base: config.base, quote: config.quote })) continue;
        this.entries.push({ record, pool, observation: undefined, cover: undefined });
      } catch {
        continue; // announced, but not a pool of these scripts
      }
    }
  }

  async discoverPools(pair?: Pair): Promise<PoolInfo[]> {
    if (pair) await this.discoverFromBeacons(pair);
    const out: PoolInfo[] = [];
    for (const e of this.entries) {
      let state: PoolState;
      try {
        state = await e.pool.poolState();
      } catch {
        continue; // registered but not on chain (yet)
      }
      const c = state.config;
      const p = { base: c.base, quote: c.quote };
      if (pair && !samePair(pair, p)) continue;
      out.push(this.info(e, state));
    }
    return out;
  }

  private info(e: Entry, state: PoolState): PoolInfo {
    const c = state.config;
    let binCount = 0;
    for (let i = c.minIndex; i <= c.maxIndex; i++) if (bitIsSet(state.bins, i - c.minIndex)) binCount++;
    return {
      name: e.record.name,
      poolId: e.pool.poolId,
      address: e.pool.address,
      binAddress: e.pool.binAddress,
      staked: e.pool.scripts.stakeHash !== undefined,
      pair: { base: c.base, quote: c.quote },
      pairKey: pairKey({ base: c.base, quote: c.quote }),
      activeIndex: state.activeIndex,
      price: ladderPrice(c.basePriceNum, c.stepBps, state.activeIndex),
      feeBps: c.feeBps,
      stepBps: c.stepBps,
      maxBinsPerSwap: c.maxBinsPerSwap,
      binCount,
      fixtures: e.record.fixtures ?? {},
    };
  }

  /** The first pool on chain for a pair, or the pool with this id. */
  private async resolve(target: Pair | string): Promise<{ e: Entry; state: PoolState }> {
    for (const e of this.entries) {
      if (typeof target === "string") {
        if (e.pool.poolId !== target) continue;
        return { e, state: await e.pool.poolState() };
      }
      try {
        const state = await e.pool.poolState();
        if (samePair(target, { base: state.config.base, quote: state.config.quote })) return { e, state };
      } catch {
        // not on chain
      }
    }
    throw new Error(`no pool found for ${typeof target === "string" ? target : pairKey(target)}`);
  }

  // ----------------------------------------------------- depth and price

  /**
   * The pool's bins with their liquidity, and, with `size`, what buying and
   * selling `size` of the base asset would execute at now.
   */
  async getPoolDepth(pair: Pair, size?: bigint) {
    const { e, state } = await this.resolve(pair);
    const bins = await e.pool.bins(state.config);
    const depth: DepthBin[] = bins
      .filter((b) => b.x > 0n || b.y > 0n || b.index === state.activeIndex)
      .map((b) => ({
        index: b.index,
        price: b.priceNum,
        base: b.x,
        quote: b.y,
        side: b.index === state.activeIndex ? "active" : b.index > state.activeIndex ? "ask" : "bid",
      }));
    const result: {
      pool: PoolInfo;
      bins: DepthBin[];
      totalAskBase: bigint;
      totalBidQuote: bigint;
      /** The three bins holding the most value, with each one's share of the pool's. */
      largestBins: { index: number; value: bigint; shareBps: bigint }[];
      buy?: SwapQuoteView;
      sell?: SwapQuoteView;
    } = {
      pool: this.info(e, state),
      bins: depth,
      totalAskBase: bins.filter((b) => b.index >= state.activeIndex).reduce((s, b) => s + b.x, 0n),
      totalBidQuote: bins.filter((b) => b.index <= state.activeIndex).reduce((s, b) => s + b.y, 0n),
      largestBins: largestBins(bins),
    };
    if (size !== undefined) {
      const now = Date.now();
      result.buy = this.view(e, state, bins, { pair, side: "buy", amount: size, exact: "out" }, now);
      result.sell = this.view(e, state, bins, { pair, side: "sell", amount: size, exact: "in" }, now);
    }
    return result;
  }

  /** The pool's own price signals: the active bin and its price observation. Evidence about this pool only. */
  async getPrice(pair: Pair): Promise<PriceView> {
    const { e, state } = await this.resolve(pair);
    const c = state.config;
    const view: PriceView = {
      poolId: e.pool.poolId,
      activeIndex: state.activeIndex,
      activePrice: ladderPrice(c.basePriceNum, c.stepBps, state.activeIndex),
    };
    if (e.observation) {
      try {
        const { datum } = await e.observation.fetch();
        const ageMs = (await chainTime(this.options.provider)) - Number(datum.lastUpdate);
        const p = e.observation.params;
        const step = 1 + Number(c.stepBps) / 10_000;
        view.observation = {
          ...datum,
          ageMs,
          stale: ageMs > this.staleAfterMs,
          nearUpBps: bps(step ** p.kNear - 1),
          nearDownBps: bps(1 - step ** -p.kNear),
          farUpBps: bps(step ** p.kFar - 1),
          farDownBps: bps(1 - step ** -p.kFar),
        };
      } catch {
        // no observation on chain yet
      }
    }
    if (e.cover && e.record.cover) {
      try {
        const { feed } = await e.cover.currentPrice(e.record.cover.feedAddress);
        const price = (feed.basePrice * PRICE_SCALE) / feed.quotePrice;
        const ref = view.observation?.lastPrice ?? view.activePrice;
        view.external = {
          price,
          timestamp: feed.timestamp,
          ageMs: (await chainTime(this.options.provider)) - Number(feed.timestamp),
          label: e.record.cover.pyth ? "PYTH" : "TESTNET FIXTURE",
          divergenceBps: Number(((price > ref ? price - ref : ref - price) * 10_000n) / ref),
        };
      } catch {
        // no feed published yet
      }
    }
    return view;
  }

  // ------------------------------------------------------------ 2. quote

  /** Quote a swap against the pool as it is on chain now. */
  async quoteSwap(request: SwapRequest): Promise<SwapQuoteView> {
    const { e, state } = await this.resolve(request.pair);
    const bins = await e.pool.bins(state.config);
    const view = this.view(e, state, bins, request, await chainTime(this.options.provider));
    const fee = await e.pool.protocolFee(plans.get(view)!.swap);
    view.protocolFee = fee.amount;
    view.protocolFeeBps = fee.bps;
    return view;
  }

  private view(e: Entry, state: PoolState, bins: BinState[], request: SwapRequest, now: number): SwapQuoteView {
    const c = state.config;
    const buyBase = request.side === "buy";
    const exactOut = request.exact === "out";
    if (request.amount <= 0n) throw new Error("the amount must be positive");
    const swap = exactOut
      ? quoteSwapExactOut(state, bins, buyBase, request.amount)
      : quoteExactIn(state, bins, buyBase, request.amount);
    const slip = BigInt(request.slippageBps ?? 50);
    const maxBins = request.maxBins ?? c.maxBinsPerSwap;
    let failure = swap.shortfall;
    if (!failure && swap.legs.length > maxBins) failure = `the swap needs ${swap.legs.length} bins, more than the ${maxBins} allowed`;
    const view: SwapQuoteView = {
      kind: "swap",
      poolId: e.pool.poolId,
      request,
      amountIn: swap.amountIn,
      amountOut: swap.amountOut,
      fee: swap.fee,
      minReceived: exactOut ? swap.amountOut : (swap.amountOut * (10_000n - slip)) / 10_000n,
      maxPaid: exactOut ? (swap.amountIn * (10_000n + slip) + 9_999n) / 10_000n : swap.amountIn,
      binsUsed: swap.legs.length,
      legs: swap.legs.map((l) => ({ index: l.bin.index, price: l.bin.priceNum, amountIn: l.dIn, amountOut: l.dOut })),
      newActiveIndex: swap.newActive,
      newPrice: ladderPrice(c.basePriceNum, c.stepBps, swap.newActive),
      dependsOn: [refOf(state.utxo), ...swap.legs.map((l) => refOf(l.bin.utxo))],
      validFrom: now,
      validUntil: now + this.quoteTtlMs,
      fillable: failure === undefined,
      ...(failure === undefined ? {} : { failure }),
    };
    plans.set(view, { state, swap });
    return view;
  }

  /** Quote a deposit into the bin at `index` (it may hold base above the price, quote below, either at it). */
  async quoteDeposit(pair: Pair, index: number, base: bigint, quote: bigint): Promise<DepositQuoteView> {
    const { e, state } = await this.resolve(pair);
    return this.depositView(e, state, await e.pool.bins(state.config), index, base, quote);
  }

  private depositView(e: Entry, state: PoolState, bins: BinState[], index: number, base: bigint, quote: bigint): DepositQuoteView {
    const c = state.config;
    const bin = bins.find((b) => b.index === index);
    const price = ladderPrice(c.basePriceNum, c.stepBps, index);
    const role = index > state.activeIndex ? "limit-sell" : index < state.activeIndex ? "limit-buy" : "active";
    let failure: string | undefined;
    if (index < c.minIndex || index > c.maxIndex) failure = `bin ${index} is off the ladder [${c.minIndex}, ${c.maxIndex}]`;
    else if (role === "limit-sell" && quote > 0n) failure = "a bin above the price holds only the base asset";
    else if (role === "limit-buy" && base > 0n) failure = "a bin below the price holds only the quote asset";
    let shares = 0n;
    if (!failure) {
      const q = depositShares({
        totalShares: bin?.totalShares ?? 0n,
        x0: bin?.x ?? 0n,
        y0: bin?.y ?? 0n,
        dx: base,
        dy: quote,
        priceNum: price,
        minFirstDeposit: c.minFirstDeposit,
        lockedShares: c.lockedShares,
      });
      if (!q) failure = "the deposit mints no shares, or is below the first-deposit minimum";
      else shares = q.minted;
    }
    return {
      kind: "deposit",
      poolId: e.pool.poolId,
      index,
      price,
      base,
      quote,
      shares,
      binExists: bin !== undefined,
      role,
      fillable: failure === undefined,
      ...(failure === undefined ? {} : { failure }),
    };
  }

  /**
   * Quote a limit order: a one-sided deposit into the nearest bin at or beyond
   * `price` on the order's side. Sells go at or above the current price, buys
   * at or below it; anything else would fill now, so it is refused with a hint.
   */
  async quoteLimitOrder(req: LimitOrderRequest): Promise<DepositQuoteView> {
    const { e, state } = await this.resolve(req.pair);
    const c = state.config;
    let index: number;
    if (req.side === "sell") {
      index = c.minIndex;
      while (index < c.maxIndex && ladderPrice(c.basePriceNum, c.stepBps, index) < req.price) index++;
    } else {
      index = c.maxIndex;
      while (index > c.minIndex && ladderPrice(c.basePriceNum, c.stepBps, index) > req.price) index--;
    }
    const bins = await e.pool.bins(c);
    if (req.side === "sell" && index < state.activeIndex) {
      return { ...this.depositView(e, state, bins, state.activeIndex, req.amount, 0n), fillable: false, failure: "the price is below the current price: a swap fills it now" };
    }
    if (req.side === "buy" && index > state.activeIndex) {
      return { ...this.depositView(e, state, bins, state.activeIndex, 0n, req.amount), fillable: false, failure: "the price is above the current price: a swap fills it now" };
    }
    return req.side === "sell"
      ? this.depositView(e, state, bins, index, req.amount, 0n)
      : this.depositView(e, state, bins, index, 0n, req.amount);
  }

  // ------------------------------------------------------------ 3. build

  /**
   * Build a swap from a quote, against the exact state it was quoted on. Throws
   * StaleQuoteError when one of those UTxOs is spent (executeSwap then
   * rebuilds). A quote without its plan (one that came over JSON) is quoted
   * again and must still meet its minReceived and maxPaid.
   */
  async buildSwap(
    quote: SwapQuoteView,
    payer?: Payer,
    recipient?: { address: string; value: Record<string, bigint> },
    extra?: { parts: unknown[]; validFrom: number; maxWindowMs: number },
  ): Promise<BuiltTx> {
    if (!quote.fillable) throw new Error(quote.failure ?? "the quote cannot be filled");
    const { e } = await this.resolve(quote.poolId);
    const st = this.statsOf(quote.poolId);
    const plan = plans.get(quote);
    if (!plan) {
      const fresh = await this.quoteSwap(quote.request);
      const moved = quote.dependsOn.some((r, i) => !fresh.dependsOn[i] || !same(r, fresh.dependsOn[i]!));
      try {
        this.checkAgainst(quote, fresh);
      } catch (err) {
        st.failed += 1;
        throw err;
      }
      if (moved) st.rebuilt += 1;
      return this.buildSwap(fresh, payer, recipient, extra);
    }
    const spent = await this.spentOf(e, quote.dependsOn);
    if (spent.length) {
      st.stale += 1;
      throw new StaleQuoteError(spent);
    }
    st.built += 1;
    return e.pool.buildSwap(plan.state, plan.swap, payer, quote.validUntil, recipient, extra);
  }

  /** Swap outcomes this SDK instance has seen (item 9): how often state moved under a quote. */
  private readonly stats = new Map<string, SwapStats>();
  private readonly statsSince = Date.now();
  private statsOf(poolId: string): SwapStats {
    let st = this.stats.get(poolId);
    if (!st) this.stats.set(poolId, (st = { built: 0, stale: 0, rebuilt: 0, failed: 0 }));
    return st;
  }

  /**
   * How often swaps built here found their bins spent (stale), were rebuilt
   * against current UTxOs, or could no longer be filled within their limits.
   * Counted by this SDK instance (an API server: since it started), not read
   * from the chain.
   */
  swapStats(poolId: string): SwapStats & { since: number; staleRate: number | null } {
    const st = { ...this.statsOf(poolId) };
    const tries = st.built + st.stale;
    return { ...st, since: this.statsSince, staleRate: tries > 0 ? st.stale / tries : null };
  }

  /** A failure caused by state that moved: a stale quote, or a rejected submission whose inputs are now spent. */
  private async isStale(err: unknown, quote: SwapQuoteView): Promise<boolean> {
    if (err instanceof StaleQuoteError) return true;
    if ((err as { code?: string })?.code !== "REJECTED") return false;
    const { e } = await this.resolve(quote.poolId);
    return (await this.spentOf(e, quote.dependsOn)).length > 0;
  }

  /** The quote's input UTxOs that are no longer at the pool address. */
  private async spentOf(e: Entry, refs: OutRef[]): Promise<OutRef[]> {
    // The pool state and, for a staked pool, the bins at their own address (D-40).
    const addresses = e.pool.binAddress === e.pool.address ? [e.pool.address] : [e.pool.address, e.pool.binAddress];
    const live = (await Promise.all(addresses.map((a) => this.options.provider.fetchAddressUTxOs(a)))).flat().map(refOf);
    return refs.filter((r) => !live.some((l) => same(l, r)));
  }

  private checkAgainst(original: SwapQuoteView, fresh: SwapQuoteView) {
    if (!fresh.fillable) throw new Error(`the swap can no longer be filled: ${fresh.failure}`);
    if (fresh.amountOut < original.minReceived) {
      throw new Error(`the price moved: ${fresh.amountOut} out is below the minimum ${original.minReceived}`);
    }
    if (fresh.amountIn > original.maxPaid) {
      throw new Error(`the price moved: ${fresh.amountIn} in is above the maximum ${original.maxPaid}`);
    }
  }

  async buildDeposit(quote: DepositQuoteView, payer?: Payer): Promise<BuiltTx> {
    if (!quote.fillable) throw new Error(quote.failure ?? "the deposit cannot be made");
    const { e } = await this.resolve(quote.poolId);
    if (!quote.binExists) throw new Error(`bin ${quote.index} does not exist yet: build it with buildAddBin first`);
    return e.pool.deposit(quote.index, quote.base, quote.quote, payer);
  }

  /** Create the bin at `index` (permissionless; the payer pays its rent, which stays in the bin). */
  async buildAddBin(poolId: string, index: number, payer?: Payer): Promise<BuiltTx> {
    const { e } = await this.resolve(poolId);
    return e.pool.addBin(index, payer);
  }

  /**
   * Build a limit order. When its bin does not exist yet the order takes two
   * transactions: this returns the bin's creation with `step: "addBin"`; once
   * it is on chain, quote and build again for the deposit.
   */
  async buildLimitOrder(quote: DepositQuoteView, payer?: Payer): Promise<{ step: "addBin" | "deposit"; built: BuiltTx }> {
    if (!quote.fillable) throw new Error(quote.failure ?? "the order cannot be placed");
    if (!quote.binExists) return { step: "addBin", built: await this.buildAddBin(quote.poolId, quote.index, payer) };
    return { step: "deposit", built: await this.buildDeposit(quote, payer) };
  }

  /** Burn `shares` of one bin and take the proportional reserves. Works while the protocol is paused. */
  async buildWithdraw(poolId: string, index: number, shares: bigint, payer?: Payer): Promise<BuiltTx> {
    const { e } = await this.resolve(poolId);
    return e.pool.withdraw(index, shares, payer);
  }

  // ------------------------------------------------ stale state recovery

  /**
   * Build, sign and submit a swap, recovering from stale state: when another
   * swap spent a UTxO the quote depends on, quote again and rebuild, as long
   * as the new quote still meets the original's minReceived and maxPaid. With
   * `allowPartial`, a rebuild may fill less than the full amount, but never
   * below minReceived. Returns once the swap is submitted.
   */
  async executeSwap(
    quote: SwapQuoteView,
    wallet: TxWallet,
    options: { maxAttempts?: number; allowPartial?: boolean } = {},
  ): Promise<ExecuteResult> {
    const maxAttempts = options.maxAttempts ?? 3;
    let current = quote;
    let rebuilt = false;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const built = await this.buildSwap(current, wallet);
        await built.sign({ signers: wallet as never });
        // Recheck just before submission: a swap may have landed since the build.
        const { e } = await this.resolve(current.poolId);
        const spent = await this.spentOf(e, current.dependsOn);
        if (spent.length) throw new StaleQuoteError(spent);
        await built.submit();
        return { txHash: built.txHash, quote: current, attempts: attempt, rebuilt, partial: current.amountOut < quote.amountOut };
      } catch (err) {
        lastError = err;
        if (attempt === maxAttempts || !(await this.isStale(err, current))) break;
        const fresh = await this.quoteSwap(quote.request);
        if (!fresh.fillable && options.allowPartial && fresh.binsUsed > 0 && fresh.amountOut >= quote.minReceived) {
          current = { ...fresh, fillable: true };
          plans.set(current, plans.get(fresh)!);
        } else {
          this.checkAgainst(quote, fresh);
          current = fresh;
        }
        rebuilt = true;
        this.statsOf(quote.poolId).rebuilt += 1;
      }
    }
    if (await this.isStale(lastError, current).catch(() => false)) this.statsOf(quote.poolId).failed += 1;
    throw lastError;
  }

  // --------------------------------------------------------- 4. positions

  /** Every position `owner` holds, one per pool. */
  async getPositions(owner: string): Promise<PositionView[]> {
    const utxos = await this.options.provider.fetchAddressUTxOs(owner);
    const out: PositionView[] = [];
    for (const e of this.entries) {
      const prefix = e.pool.poolId + "02";
      const holds = utxos.some((u) => u.output.amount.some((a) => a.unit.startsWith(prefix)));
      // Shares locked in a cover policy are still the owner's position.
      const covered = !holds && e.cover ? (await e.cover.policies(deserializeAddress(owner).pubKeyHash)).length > 0 : false;
      if (!holds && !covered) continue;
      out.push(await this.position(e, owner, utxos));
    }
    return out;
  }

  /** One position by id, `<pool id>:<owner address>`. With `entry`, compares against holding it. */
  async getPosition(positionId: string, entry?: PositionEntry): Promise<PositionView> {
    const [poolId, owner] = splitPositionId(positionId);
    const { e } = await this.resolve(poolId);
    return this.position(e, owner, await this.options.provider.fetchAddressUTxOs(owner), entry);
  }

  private async position(e: Entry, owner: string, utxos: UTxO[], entry?: PositionEntry): Promise<PositionView> {
    const state = await e.pool.poolState();
    const c = state.config;
    const bins = await e.pool.bins(c);
    const held: PositionBin[] = [];
    for (const b of bins) {
      const shares = utxos.reduce((s, u) => s + amountOf(u, e.pool.poolId + shareName(b.index)), 0n);
      if (shares === 0n) continue;
      const { dx, dy } = withdrawAmounts(b.x, b.y, shares, b.totalShares);
      held.push({ index: b.index, price: b.priceNum, shares, totalShares: b.totalShares, base: dx, quote: dy });
    }
    const activePrice = ladderPrice(c.basePriceNum, c.stepBps, state.activeIndex);
    const redeem = { base: held.reduce((s, b) => s + b.base, 0n), quote: held.reduce((s, b) => s + b.quote, 0n) };
    const valueInQuote = (redeem.base * activePrice) / PRICE_SCALE + redeem.quote;
    const above = held.some((b) => b.index > state.activeIndex);
    const below = held.some((b) => b.index < state.activeIndex);
    const inRange = held.some((b) => b.index === state.activeIndex) || (above && below);
    const view: PositionView = {
      positionId: `${e.pool.poolId}:${owner}`,
      poolId: e.pool.poolId,
      pair: { base: c.base, quote: c.quote },
      owner,
      bins: held,
      redeem,
      valueInQuote,
      activeIndex: state.activeIndex,
      activePrice,
      inRange,
      warnings: [],
    };
    if (held.length && !inRange) view.warnings.push("position out of range: no bin held at the current price, so it earns no fees until the price returns");
    if (held.length === 0) view.warnings.push("no shares of this pool are held at this address");
    if (entry) {
      view.holdValueInQuote = (entry.base * activePrice) / PRICE_SCALE + entry.quote;
      view.vsHold = valueInQuote - view.holdValueInQuote;
    } else {
      view.warnings.push("no entry given: fees earned and hold value need the amounts deposited");
    }
    if (e.cover) {
      try {
        const pkh = deserializeAddress(owner).pubKeyHash;
        const now = BigInt(await chainTime(this.options.provider));
        view.cover = (await e.cover.policies(pkh)).map((p) => coverStatus(p.name, p.datum, now));
        for (const c of view.cover) {
          if (c.state === "held") view.warnings.push(`cover ${c.policyName.slice(0, 10)}… is held: the external price and the pool disagree, or depth is low`);
          if (c.expired) view.warnings.push(`cover ${c.policyName.slice(0, 10)}… has passed its term: anyone may settle it now`);
        }
        const cp = await e.cover.poolView();
        if (cp.utilisationBps >= 8_000n) view.warnings.push(`cover pool near capacity: ${Number(cp.utilisationBps) / 100}% of capital reserved`);
      } catch {
        view.warnings.push("this pool's cover pool was not found on chain");
      }
    }
    if (e.observation) {
      try {
        const { datum } = await e.observation.fetch();
        const ageMs = (await chainTime(this.options.provider)) - Number(datum.lastUpdate);
        view.observation = { ageMs, stale: ageMs > this.staleAfterMs };
        if (ageMs > this.staleAfterMs) view.warnings.push(`price observation stale: last updated ${Math.round(ageMs / 60_000)} min ago`);
      } catch {
        view.warnings.push("this pool has no price observation on chain");
      }
    }
    return view;
  }

  /**
   * The position's value if the price moved to each scenario price (scaled
   * 10^12). A MODEL: each bin converts fully at its own fixed price when the
   * price crosses it; future fees and other providers are ignored.
   */
  async simulatePosition(positionId: string, scenarios: bigint[], entry?: PositionEntry): Promise<ScenarioResult[]> {
    const p = await this.getPosition(positionId, entry);
    return scenarios.map((price) => {
      let base = 0n;
      let quote = 0n;
      for (const b of p.bins) {
        if (price > b.price) quote += b.quote + (b.base * b.price) / PRICE_SCALE; // base sold at the bin price
        else if (price < b.price) base += b.base + (b.quote * PRICE_SCALE) / b.price; // quote spent at the bin price
        else {
          base += b.base;
          quote += b.quote;
        }
      }
      const r: ScenarioResult = { price, base, quote, valueInQuote: (base * price) / PRICE_SCALE + quote };
      if (entry) r.holdValueInQuote = (entry.base * price) / PRICE_SCALE + entry.quote;
      return r;
    });
  }

  // ------------------------------------------------------- live state

  /**
   * What the event watcher compares between polls: each bin's reserves and the
   * transaction that last touched it, the price observation's last update, and
   * each Range Cover policy's state.
   */
  async snapshot(poolId: string): Promise<PoolSnapshot> {
    const { e, state } = await this.resolve(poolId);
    const bins = await e.pool.bins(state.config);
    const snap: PoolSnapshot = {
      poolId,
      activeIndex: state.activeIndex,
      bins: bins.map((b) => ({ index: b.index, base: b.x, quote: b.y, txHash: b.utxo.input.txHash })),
      policies: [],
    };
    if (e.observation) {
      try {
        const o = await e.observation.fetch();
        snap.observation = { lastUpdate: o.datum.lastUpdate, txHash: o.utxo.input.txHash };
      } catch {
        // none on chain
      }
    }
    if (e.cover) {
      try {
        snap.policies = (await e.cover.policies()).map((p) => ({ name: p.name, state: p.datum.state.kind, owner: p.datum.owner, cap: p.datum.cap }));
      } catch {
        // no cover pool on chain
      }
    }
    return snap;
  }

  // ------------------------------------------------- risk and execution

  /** Alerts for every position the owner holds: one per condition, never a score. */
  async getAlerts(owner: string, limits: AlertLimits = {}): Promise<Alert[]> {
    const now = BigInt(await chainTime(this.options.provider));
    return (await this.getPositions(owner)).flatMap((p) => alertsFor(p, now, limits));
  }

  /**
   * Preview moving a position into `targets` before signing anything: what is
   * withdrawn, the swap needed (quoted, with its fee) and what goes in each bin.
   * The swap fee is exact; network fees appear as each transaction is built.
   */
  async previewRebalance(positionId: string, targets: number[]): Promise<RebalancePlan & { swapQuote?: SwapQuoteView; costInQuote: bigint }> {
    const p = await this.getPosition(positionId);
    if (p.bins.length === 0) throw new Error("the position holds no shares");
    const plan = planRebalance(p, p.activeIndex, targets);
    let swapQuote: SwapQuoteView | undefined;
    let costInQuote = 0n;
    if (plan.swap) {
      swapQuote = await this.quoteSwap({ pair: p.pair, side: plan.swap.side, amount: plan.swap.amountOut, exact: "out" });
      // The fee is paid in the input asset: quote for a buy, base for a sell.
      costInQuote = plan.swap.side === "buy" ? swapQuote.fee : (swapQuote.fee * p.activePrice) / PRICE_SCALE;
    }
    return { ...plan, swapQuote, costInQuote };
  }

  /**
   * The same swap on this pool and on a flat (constant-product, full-range)
   * pool holding the same total value at the same fee: the output of each and
   * its loss to price impact. A MODEL of the flat pool; the BinTide side is the
   * executable quote.
   */
  async compareFlatPool(pair: Pair, side: "buy" | "sell", amountIn: bigint) {
    const { e, state } = await this.resolve(pair);
    const bins = await e.pool.bins(state.config);
    const spot = ladderPrice(state.config.basePriceNum, state.config.stepBps, state.activeIndex);
    const flat = flatPoolLike(bins.map((b) => ({ base: b.x, quote: b.y })), spot);
    const fee = state.config.feeBps;
    const buyBase = side === "buy";
    const flatOut = buyBase ? flatOutput(amountIn, flat.quote, flat.base, fee) : flatOutput(amountIn, flat.base, flat.quote, fee);
    const quote = await this.quoteSwap({ pair, side, amount: amountIn, exact: "in" });
    return {
      amountIn,
      side,
      spotPrice: spot,
      liquidityInQuote: flat.valueInQuote,
      bintide: { amountOut: quote.fillable ? quote.amountOut : 0n, impactBps: quote.fillable ? impactBps(amountIn, quote.amountOut, spot, buyBase, fee) : null, binsUsed: quote.binsUsed, fillable: quote.fillable, failure: quote.failure },
      flat: { amountOut: flatOut, impactBps: impactBps(amountIn, flatOut, spot, buyBase, fee), reserves: { base: flat.base, quote: flat.quote } },
    };
  }

  /**
   * Checkout: pay `recipient` exactly `amount` of the asset bought, swapping
   * from the payer's other asset in one transaction (an exact-output swap whose
   * output goes to the recipient). `maxIn` refuses a quote that costs more.
   */
  async quoteCheckout(pair: Pair, buy: "base" | "quote", amount: bigint, maxIn?: bigint, depthFloor?: bigint): Promise<SwapQuoteView & { depth?: CheckoutDepth }> {
    const q = await this.quoteSwap({ pair, side: buy === "base" ? "buy" : "sell", amount, exact: "out" });
    if (q.fillable && maxIn !== undefined && q.amountIn > maxIn) {
      return { ...q, fillable: false, failure: `costs ${q.amountIn}, more than the limit ${maxIn}` };
    }
    // Item 8: refuse when the price feed shows the side this payment consumes
    // thinner than the floor (default: twice the amount), or the feed is stale.
    const floor = depthFloor ?? amount * 2n;
    const price = await this.getPrice(pair);
    const o = price.observation;
    if (!o) return { ...q, fillable: false, failure: "the pool has no price observation to check its depth against the floor" };
    const near = buy === "quote" ? o.bidNear : o.askNear;
    const depth: CheckoutDepth = { near, floor, ageMs: o.ageMs, stale: o.stale };
    if (o.stale) return { ...q, depth, fillable: false, failure: `the price observation is stale (${Math.round(o.ageMs / 60_000)} min old): update it first` };
    if (q.fillable && near < floor) {
      return { ...q, depth, fillable: false, failure: `depth near the price is ${near}, below the floor ${floor}: refused so a thin pool cannot give a bad rate` };
    }
    return { ...q, depth };
  }

  /**
   * The checkout transaction. Where the pool has a depth guard (D-51), the
   * floor the quote was checked against is enforced on chain too: the
   * transaction is refused if the price observation then shows less.
   */
  async buildCheckout(quote: SwapQuoteView & { depth?: CheckoutDepth }, payer: Payer, recipient: string): Promise<BuiltTx> {
    const p = quote.request.pair;
    const out = quote.request.side === "buy" ? p.base : p.quote;
    const unit = out.policy === "" ? "lovelace" : out.policy + out.name;
    const to = { address: recipient, value: { [unit]: quote.amountOut } };
    const { e } = await this.resolve(quote.poolId);
    if (!e.record.depthGuard || !e.observation) return this.buildSwap(quote, payer, to);
    const floor = quote.depth?.floor ?? quote.amountOut * 2n;
    const [observation, now] = await Promise.all([e.observation.fetch(), chainTime(this.options.provider)]);
    const parts = depthGuardParts({
      observationHash: e.observation.script.hash,
      observation: observation.utxo,
      poolId: e.pool.poolId,
      minAskNear: quote.request.side === "buy" ? floor : 0n,
      minBidNear: quote.request.side === "buy" ? 0n : floor,
      maxAgeMs: this.staleAfterMs,
    });
    return this.buildSwap(quote, payer, to, { parts, validFrom: now, maxWindowMs: GUARD_WINDOW_MS });
  }

  // ------------------------------------------------- token unlocks (D-53)

  private vestingBuilder() {
    return new TxBuilder({ network: this.options.network, provider: this.options.provider });
  }

  /** The pool's base token; ADA is not offered (it is not a launch token). */
  private async baseToken(pair: Pair | string) {
    const { e, state } = await this.resolve(pair);
    const base = state.config.base;
    if (base.policy === "") throw new Error("token unlocks are for a pool whose base is a token, not ADA");
    return { e, state, base, unit: base.policy + base.name };
  }

  /**
   * Lock `amount` of the pool's base token in the contracts library's linear
   * vesting, released to `beneficiary` (default: the payer) from `startTime`
   * to `endTime` (UNSIGNED).
   */
  async buildTokenLock(args: { pair: Pair | string; amount: bigint; startTime: number; endTime: number; beneficiary?: string }, payer: string): Promise<BuiltTx> {
    const { e, base } = await this.baseToken(args.pair);
    if (args.endTime <= args.startTime) throw new Error("the lock must end after it starts");
    if (args.amount <= 0n) throw new Error("lock a positive amount");
    const who = args.beneficiary ?? deserializeAddress(payer).pubKeyHash;
    const datum: VestingDatum = {
      beneficiary: { kind: "key", hash: who },
      locker: { kind: "key", hash: who },
      vesting: [{ policyId: base.policy, assetName: base.name, total: args.amount }],
      startTime: args.startTime,
      endTime: args.endTime,
      recoveryTime: args.endTime + 1,
    };
    const networkId = e.pool.address.startsWith("addr_test") ? 0 : 1;
    return this.vestingBuilder().build(lockParts({ datum, networkId, minUtxoLovelace: 2_000_000n }), { payer });
  }

  /**
   * Every vesting schedule holding the pool's base token, with what unlocks in
   * 7 and 30 days, beside what the bids could buy now.
   */
  async tokenUnlocks(pair: Pair | string, now?: number) {
    const { e, state, base, unit } = await this.baseToken(pair);
    const t = now ?? (await chainTime(this.options.provider));
    const address = this.vestingBuilder().scriptAddress(vestingScript());
    const schedules: UnlockSchedule[] = [];
    for (const u of await this.options.provider.fetchAddressUTxOs(address, unit)) {
      if (!u.output.plutusData) continue;
      try {
        const d = decodeVesting(u.output.plutusData);
        const n = scheduleOf(d, base, amountOf(u, unit), t);
        if (n.total > 0n) schedules.push({ utxo: refOf(u), beneficiary: d.beneficiary.hash, startTime: d.startTime, endTime: d.endTime, ...n });
      } catch {
        continue; // not a vesting datum this library wrote
      }
    }
    const sum = (k: "claimable" | "stillLocked" | "unlocksIn7d" | "unlocksIn30d") => schedules.reduce((s, x) => s + x[k], 0n);
    const depth = buySideDepth(await e.pool.bins(state.config), state.activeIndex);
    const coming = sum("claimable") + sum("unlocksIn30d");
    return {
      asOf: t,
      schedules,
      claimable: sum("claimable"),
      stillLocked: sum("stillLocked"),
      unlocksIn7d: sum("unlocksIn7d"),
      unlocksIn30d: sum("unlocksIn30d"),
      buySideDepth: depth,
      /** Bids against everything sellable within 30 days; null when nothing is coming. */
      depthCoverBps: coming > 0n ? (depth * 10_000n) / coming : null,
    };
  }

  /** Claim what a schedule has released to the payer (UNSIGNED). */
  async buildUnlockClaim(pair: Pair | string, utxo: { txHash: string; outputIndex: number }, payer: string): Promise<BuiltTx> {
    await this.baseToken(pair);
    const [u] = await this.options.provider.fetchUTxOs(utxo.txHash, utxo.outputIndex);
    if (!u?.output.plutusData) throw new Error("that vesting output is not on chain");
    const validFrom = await chainTime(this.options.provider);
    return this.vestingBuilder().build(claimParts({ vestingUtxo: u, datum: decodeVesting(u.output.plutusData), validFrom, minUtxoLovelace: 2_000_000n }), { payer });
  }

  /** A ladder of sell limit orders for released tokens; place each with quoteDeposit and buildLimitOrder. */
  async planSellLadder(pair: Pair | string, amount: bigint, rungs: number) {
    const { state } = await this.baseToken(pair);
    return sellLadder(state.config, state.activeIndex, amount, rungs);
  }

  // ------------------------------------------------- share locks (D-41)

  /**
   * Lock share tokens of `pair`'s bins in the contracts library's linear
   * vesting: they release to `beneficiary` (default: the payer's key) from
   * `startTime` to `endTime` (POSIX ms), so the liquidity behind them cannot
   * be withdrawn early; a launch's team uses it to show it cannot pull its
   * liquidity at once. The locker is the beneficiary too, so nobody else can
   * ever take the shares; whatever is unclaimed can be recovered by them only
   * after `endTime`.
   */
  async buildShareLock(
    args: { pair: Pair; shares: { index: number; shares: bigint }[]; startTime: number; endTime: number; beneficiary?: string },
    payer: string,
  ): Promise<BuiltTx> {
    const { e } = await this.resolve(args.pair);
    if (args.endTime <= args.startTime) throw new Error("the lock must end after it starts");
    if (!args.shares.length || args.shares.some((s) => s.shares <= 0n)) throw new Error("lock at least one share of each bin named");
    const who = args.beneficiary ?? deserializeAddress(payer).pubKeyHash;
    const datum: VestingDatum = {
      beneficiary: { kind: "key", hash: who },
      locker: { kind: "key", hash: who },
      vesting: [...args.shares]
        .sort((a, b) => (shareName(a.index) < shareName(b.index) ? -1 : 1))
        .map((s) => ({ policyId: e.pool.poolId, assetName: shareName(s.index), total: s.shares })),
      startTime: args.startTime,
      endTime: args.endTime,
      recoveryTime: args.endTime + 1,
    };
    const networkId = e.pool.address.startsWith("addr_test") ? 0 : 1;
    const builder = new TxBuilder({ network: this.options.network, provider: this.options.provider });
    return builder.build(lockParts({ datum, networkId, minUtxoLovelace: 2_000_000n }), { payer });
  }

  /** Every share lock holding `pair`'s share tokens, with what is still locked now. */
  async shareLocks(pair: Pair | string, now?: number): Promise<ShareLock[]> {
    const { e } = await this.resolve(pair);
    const address = new TxBuilder({ network: this.options.network, provider: this.options.provider }).scriptAddress(vestingScript());
    const t = now ?? (await chainTime(this.options.provider));
    const out: ShareLock[] = [];
    for (const u of await this.options.provider.fetchAddressUTxOs(address)) {
      if (!u.output.plutusData || !u.output.amount.some((a) => a.unit.startsWith(e.pool.poolId))) continue;
      let d: VestingDatum;
      try {
        d = decodeVesting(u.output.plutusData);
      } catch {
        continue;
      }
      if (!d.vesting.every((v) => v.policyId === e.pool.poolId)) continue;
      const left = requiredRemainder(d, t);
      out.push({
        utxo: refOf(u),
        beneficiary: d.beneficiary.hash,
        bins: d.vesting.map((v) => ({
          index: shareIndex(v.assetName),
          total: v.total,
          stillLocked: left.find((l) => l.assetName === v.assetName)?.total ?? 0n,
        })),
        startTime: d.startTime,
        endTime: d.endTime,
        recoveryTime: d.recoveryTime,
      });
    }
    return out;
  }

  // ---------------------------------------------------------- 5. cover

  private coverOf(e: Entry): BinTideCover {
    if (!e.cover) throw new Error(`pool ${e.pool.poolId} has no Range Cover deployed`);
    return e.cover;
  }

  /**
   * Quote on-chain parametric cover for a position: every bin the owner holds,
   * or `bins` only. The premium is the contract's MODEL, not an actuarial rate.
   */
  async quoteCover(
    positionId: string,
    termMs: number | bigint,
    cap: bigint,
    options: { coverBps?: bigint; deductible?: bigint; bins?: number[] } = {},
  ): Promise<CoverQuote> {
    const p = await this.getPosition(positionId);
    const { e } = await this.resolve(p.poolId);
    const held = p.bins.filter((b) => !options.bins || options.bins.includes(b.index));
    if (held.length === 0) throw new Error("the position holds no shares to cover");
    return this.coverOf(e).quoteCover({
      ownerAddress: p.owner,
      positions: held.map((b) => ({ index: b.index, shares: b.shares })),
      cap,
      termMs: BigInt(termMs),
      coverBps: options.coverBps,
      deductible: options.deductible,
    });
  }

  /** Build the purchase from a cover quote: the shares are locked with the new policy (UNSIGNED). */
  async buildCoveredPosition(quote: CoverQuote, payer?: Payer): Promise<BuiltTx> {
    const { e } = await this.resolve(quote.poolId);
    return (await this.coverOf(e).buy(quote, payer)).built;
  }

  /** The cover pool's solvency: capital, liabilities, utilisation, what can be withdrawn. */
  async getCoverPool(target: Pair | string): Promise<CoverPoolView & { poolId: string; feedAddress: string }> {
    const { e } = await this.resolve(target);
    const cover = this.coverOf(e);
    return { poolId: e.pool.poolId, feedAddress: e.record.cover!.feedAddress, ...(await cover.poolView()) };
  }

  /**
   * Build a policy's settlement (UNSIGNED) at the latest TESTNET FIXTURE price:
   * the payout and shares go to the owner. `payer` pays the fee; before the
   * term it must be the owner's wallet, which signs.
   */
  async buildSettle(poolId: string, policyName: string, payer: string): Promise<{ built: BuiltTx; payout: bigint; hold: bigint; redeem: bigint }> {
    const { e } = await this.resolve(poolId);
    const cover = this.coverOf(e);
    const policy = (await cover.policies()).find((p) => p.name === policyName);
    if (!policy) throw new Error(`policy ${policyName} not found`);
    const { feed: price, utxo: feed, update } = await cover.currentPrice(e.record.cover!.feedAddress);
    const pkh = policy.datum.owner;
    const ownerAddress =
      deserializeAddress(payer).pubKeyHash === pkh ? payer : serializeAddressObj(pubKeyAddress(pkh), payer.startsWith("addr_test") ? 0 : 1);
    const q = await cover.quoteSettlement(policy.datum, price);
    if (q.blocked) throw new Error(`settlement is held by the divergence rule: ${q.reason}; build a hold instead`);
    const { built, quote } = await cover.settle({ policy: policy.utxo, feed, update, ownerAddress, payer });
    return { built, payout: quote.payout, hold: quote.hold, redeem: quote.redeem };
  }

  /** Build a hold (UNSIGNED): moves a policy to Held while the divergence rule blocks its payout. */
  async buildHold(poolId: string, policyName: string, payer: string): Promise<BuiltTx> {
    const { e } = await this.resolve(poolId);
    const cover = this.coverOf(e);
    const policy = (await cover.policies()).find((p) => p.name === policyName);
    if (!policy) throw new Error(`policy ${policyName} not found`);
    const { utxo: feed, update } = await cover.currentPrice(e.record.cover!.feedAddress);
    return cover.hold({ policy: policy.utxo, feed, update, payer });
  }

  /**
   * Add a browser wallet's witness set (CIP-30 `signTx(tx, true)`) to an
   * unsigned transaction and submit it. The SDK never sees a key.
   */
  async submitSigned(tx: string, witnessSets: string[]): Promise<string> {
    const signed = await addWitnesses(tx, ...witnessSets);
    return this.options.provider.submitTx(signed);
  }

  /** The pool's Range Cover object, for the settle and hold builds. */
  cover(poolId: string): BinTideCover {
    const e = this.entries.find((x) => x.pool.poolId === poolId);
    if (!e) throw new Error(`unknown pool ${poolId}`);
    return this.coverOf(e);
  }

  /** The registry entry of a pool, as given. */
  record(poolId: string): PoolRecord | undefined {
    return this.entries.find((e) => e.pool.poolId === poolId)?.record;
  }
}

function coverStatus(name: string, d: PolicyDatum, now: bigint): CoverStatus {
  return {
    policyName: name,
    state: d.state.kind,
    ...(d.state.kind === "held" ? { heldSince: d.state.since } : {}),
    cap: d.cap,
    coverBps: d.coverBps,
    deductible: d.deductible,
    termEnd: d.termEnd,
    premium: d.premium,
    bins: d.positions.map((p) => p.index),
    expired: now >= d.termEnd,
  };
}

export function splitPositionId(id: string): [string, string] {
  const i = id.indexOf(":");
  if (i !== 56) throw new Error(`a position id is "<56-hex pool id>:<owner address>", got "${id}"`);
  return [id.slice(0, i), id.slice(i + 1)];
}

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A vesting datum read back: Constr 0 [beneficiary, locker, [Constr 0 [policy, name, total]], start, end, recovery]. */
function decodeVesting(cbor: string): VestingDatum {
  const j: J = deserializeDatum(cbor);
  const cred = (c: J) => ({ kind: Number(c.constructor) === 0 ? ("key" as const) : ("script" as const), hash: c.fields[0].bytes as string });
  return {
    beneficiary: cred(j.fields[0]),
    locker: cred(j.fields[1]),
    vesting: j.fields[2].list.map((a: J) => ({ policyId: a.fields[0].bytes, assetName: a.fields[1].bytes, total: BigInt(a.fields[2].int) })),
    startTime: Number(j.fields[3].int),
    endTime: Number(j.fields[4].int),
    recoveryTime: Number(j.fields[5].int),
  };
}

/** The bin index in a share token's name ("02" ++ be16(index + 32768)). */
function shareIndex(name: string): number {
  return parseInt(name.slice(2), 16) - 32768;
}
