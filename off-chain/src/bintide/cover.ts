// Range Cover (docs/DESIGN.md §13): on-chain parametric cover for BinTide
// positions. Not insurance, not audited. This module mirrors the contract's
// arithmetic (on-chain lib/bintide/cover_math.ak), derives the cover script,
// encodes its datums and builds its transactions (UNSIGNED).
//
// The price source is a TESTNET FIXTURE signed feed (decision D-28): a price
// datum signed with an Ed25519 key. Signing lives in ../fixture-feed.ts
// (Node only); this module only reads and publishes signed prices.

import {
  applyParamsToScript,
  byteString,
  conStr0,
  conStr1,
  core,
  deserializeAddress,
  deserializeDatum,
  guard,
  integer,
  mConStr,
  pubKeyAddress,
  serializeAddressObj,
  mConStr0,
  mConStr1,
  mint,
  output,
  outputReference,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  validity,
  certificate,
  scriptAddress,
  serializeRewardAddress,
  withdrawal,
  type BuiltTx,
  type Data,
  type Payer,
  type UTxO,
} from "@meshsdk/core";

import { vestingDatumToData, vestingScript } from "@contracts-library/meshjs";
import { parsePythUpdate, pythParts, pythState, type PythParams } from "./pyth.js";
import { chainTime, decodeSettings, type CoverTerms } from "../settings.js";
import { findSettingsUtxo, findValidator, LANGUAGE_VERSION } from "../contract.js";
import { bundledBlueprint } from "../blueprint.generated.js";
import { PRICE_SCALE, shareName, withdrawAmounts } from "./math.js";
import { BinTideObservation, OBSERVATION_NFT_NAME, type Observation } from "./observation.js";
import { amountOf, valueOf, type BinState, type BinTideInput, type BinTidePool, type OutRef } from "./pool.js";

/** The cover pool's NFT, "C". */
export const COVER_POOL_NFT = "43";
/** Underwriter shares, "U". */
export const UNDERWRITER_NAME = "55";
/** Lovelace the cover pool keeps as rent; its capital is the rest. */
export const COVER_POOL_RENT = 2_000_000n;
/** Underwriter shares the first deposit locks. */
export const COVER_LOCKED_SHARES = 1_000n;
/** The pricing rule this module implements (policy datum `rule_version`). */
export const RULE_VERSION = 1n;
export const BPS = 10_000n;
export const DAY_MS = 86_400_000n;

/** The cover contract's parameters (decisions D-28 to D-33). Times in ms. */
export type CoverParams = {
  poolId: string;
  /** The pool's observation script hash (its NFT's policy). */
  observationHash: string;
  /** TESTNET FIXTURE: the feed's Ed25519 public key, 32 bytes hex. */
  feedKey: string;
  maxPriceAgeMs: bigint;
  maxWindowMs: bigint;
  divergenceBps: bigint;
  depthFloor: bigint;
  graceMs: bigint;
  /** Per-term cap: at most Settings' `maxCoverPerPeriod` sold in each `periodMs` (0: none). */
  periodMs: bigint;
  /** The share of capital held back: it backs no cover and cannot be withdrawn past the liabilities. */
  reserveBps: bigint;
  /** The longest a policy may run. */
  maxTermMs: bigint;
  /** Streamed payouts (D-38): a payout of at least `vestMin` vests over `vestMs` (0: paid directly). */
  vestMs: bigint;
  vestMin: bigint;
  /** The contracts library's linear vesting script hash; defaults to the installed one. */
  vestingHash?: string;
  /** D-54: take prices from Pyth; unset, the TESTNET FIXTURE signed feed. */
  pyth?: PythParams;
  /**
   * D-45: not a script parameter. When set, the cover pool lives at an address
   * whose stake credential is `cover_stake(cover hash, operator)`, so the
   * underwriters' ADA is delegated and its rewards are swept into the capital.
   */
  stakeOperator?: string;
};

/** Lovelace a streamed-payout output holds at least (its minimum ADA, with margin). */
export const VESTING_MIN_LOVELACE = 2_000_000n;

/** The contracts library's linear vesting script hash (it takes no parameters). */
export const VESTING_HASH: string = resolveScriptHash(vestingScript().code, vestingScript().version);

/** The demo values (DESIGN §13, decisions D-31 to D-33); grace is 1 h for tests. */
export const DEMO_COVER = {
  maxPriceAgeMs: 600_000n,
  maxWindowMs: 300_000n,
  divergenceBps: 500n,
  depthFloor: 10_000_000n,
  graceMs: 3_600_000n,
  periodMs: 7n * 86_400_000n,
  reserveBps: 1_000n,
  maxTermMs: 30n * 86_400_000n,
  // Every payout streams to its owner over 30 days.
  vestMs: 30n * 86_400_000n,
  vestMin: 1n,
} as const;

// ------------------------------------------------------------------ math
// Mirrors cover_math.ak exactly (INVARIANTS C-1, C-2).

/** `min(cap, coverBps * max(0, hold - redeem - deductible) / 10000)`, rounded down. */
export function payout(hold: bigint, redeem: bigint, deductible: bigint, coverBps: bigint, cap: bigint): bigint {
  const shortfall = hold - redeem - deductible;
  if (shortfall <= 0n) return 0n;
  const p = (coverBps * shortfall) / BPS;
  return p < cap ? p : cap;
}

export type PremiumModel = { r0: bigint; kt: bigint; ku: bigint; kw: bigint; kd: bigint; kv: bigint };

/** The premium MODEL (not an actuarial rate): `ceil(cap * rate / 10000)`, term rounded up to days. */
export function premium(
  m: PremiumModel,
  cap: bigint,
  widthBins: bigint,
  termMs: bigint,
  distanceBins: bigint,
  utilisationBps: bigint,
  volBps = 0n,
): bigint {
  if (widthBins < 1n || termMs <= 0n || distanceBins < 0n || cap <= 0n || volBps < 0n) throw new Error("premium: bad inputs");
  const termDays = (termMs + DAY_MS - 1n) / DAY_MS;
  const rate =
    m.r0 + m.kt * termDays + (m.ku * utilisationBps) / 100n + (m.kw * 100n) / widthBins + (m.kd * 100n) / (1n + distanceBins) + (m.kv * volBps) / 100n;
  return (cap * rate + BPS - 1n) / BPS;
}

/** The value in lovelace of base and quote amounts at feed prices (lovelace per unit, scaled 10^12). */
export function coverValue(base: bigint, quote: bigint, basePrice: bigint, quotePrice: bigint): bigint {
  return (base * basePrice + quote * quotePrice) / PRICE_SCALE;
}

export function diverged(external: bigint, observed: bigint, divergenceBps: bigint): boolean {
  const d = external > observed ? external - observed : observed - external;
  return d * BPS > divergenceBps * observed;
}

// ------------------------------------------------------------ price feed

/** TESTNET FIXTURE: a signed price. Prices are lovelace per unit, scaled 10^12. */
export type PriceFeed = { pairId: string; basePrice: bigint; quotePrice: bigint; timestamp: bigint; signature: string };

const be = (n: bigint, size: number) => {
  if (n < 0n) throw new Error("negative");
  const h = n.toString(16).padStart(size * 2, "0");
  if (h.length > size * 2) throw new Error(`${n} does not fit in ${size} bytes`);
  return h;
};

/** The bytes the feed key signs (price_source.message), hex. */
export function feedMessage(pairId: string, basePrice: bigint, quotePrice: bigint, timestamp: bigint): string {
  return pairId + be(basePrice, 16) + be(quotePrice, 16) + be(timestamp, 8);
}

export function feedData(f: PriceFeed): Data {
  return mConStr0([f.pairId, f.basePrice, f.quotePrice, f.timestamp, f.signature]);
}

export function decodeFeed(u: UTxO): PriceFeed {
  const j = deserializeDatum(u.output.plutusData!) as { fields: { int?: bigint; bytes?: string }[] };
  return {
    pairId: j.fields[0]!.bytes!,
    basePrice: BigInt(j.fields[1]!.int!),
    quotePrice: BigInt(j.fields[2]!.int!),
    timestamp: BigInt(j.fields[3]!.int!),
    signature: j.fields[4]!.bytes!,
  };
}

/**
 * TESTNET FIXTURE: where signed prices are published, the enterprise address
 * of the feed key itself. Only the feed key could spend there, so no wallet's
 * coin selection ever consumes a published price.
 */
export function feedAddress(feedKeyHex: string, networkId: 0 | 1 = 0): string {
  return serializeAddressObj(pubKeyAddress(core.blake2b.hash(feedKeyHex, 28)), networkId);
}

// ----------------------------------------------------------------- script

/** The cover script: one validator for the cover pool and every policy. Pure. */
export function coverScript(seed: OutRef, p: CoverParams, settings: { policyId: string; tokenName: string }): { code: string; hash: string } {
  if (bundledBlueprint === null) throw new Error("No blueprint bundled: run the on-chain build, then the off-chain build.");
  const code = applyParamsToScript(
    findValidator(bundledBlueprint, "cover.mint"),
    [
      outputReference(seed.txHash, seed.outputIndex),
      conStr0([
        byteString(p.poolId),
        byteString(p.observationHash),
        byteString(p.feedKey),
        integer(p.maxPriceAgeMs),
        integer(p.maxWindowMs),
        byteString(settings.policyId),
        byteString(settings.tokenName),
        integer(p.reserveBps),
        integer(p.maxTermMs),
        integer(p.divergenceBps),
        integer(p.depthFloor),
        integer(p.graceMs),
        integer(p.periodMs),
        byteString(p.vestingHash ?? VESTING_HASH),
        integer(p.vestMs),
        integer(p.vestMin),
        p.pyth ? conStr0([conStr0([byteString(p.pyth.statePolicy), integer(p.pyth.baseFeedId)])]) : conStr1([]),
      ]),
    ],
    "JSON",
  );
  return { code, hash: resolveScriptHash(code, LANGUAGE_VERSION) };
}

/** D-45: the cover pool's stake script, `cover_stake(cover hash, operator)`. Pure. */
export function coverStakeScript(coverHash: string, operator: string): { code: string; hash: string } {
  if (bundledBlueprint === null) throw new Error("No blueprint bundled: run the on-chain build, then the off-chain build.");
  const code = applyParamsToScript(findValidator(bundledBlueprint, "cover_stake.withdraw"), [byteString(coverHash), byteString(operator)], "JSON");
  return { code, hash: resolveScriptHash(code, LANGUAGE_VERSION) };
}

/** A policy NFT's name: "P" ++ blake2b_224(tx id ++ be16(index)) of the cover-pool UTxO spent to buy it. */
export function policyName(poolRef: OutRef): string {
  return "50" + core.blake2b.hash(poolRef.txHash + be(BigInt(poolRef.outputIndex), 2), 28);
}

// ----------------------------------------------------------------- datums

export type CoveredBin = { index: number; shares: bigint };
export type PolicyState = { kind: "active" } | { kind: "held"; since: bigint };
export type CoverPoolDatum = { totalShares: bigint; reserved: bigint; period: bigint; sold: bigint };
export type PolicyDatum = {
  owner: string;
  positions: CoveredBin[];
  entryBase: bigint;
  entryQuote: bigint;
  cap: bigint;
  coverBps: bigint;
  deductible: bigint;
  termEnd: bigint;
  premium: bigint;
  ruleVersion: bigint;
  state: PolicyState;
};

export function coverPoolData(d: CoverPoolDatum): Data {
  return mConStr0([d.totalShares, d.reserved, d.period, d.sold]);
}

export function policyData(d: PolicyDatum): Data {
  return mConStr1([
    d.owner,
    d.positions.map((p) => mConStr0([BigInt(p.index), p.shares])),
    d.entryBase,
    d.entryQuote,
    d.cap,
    d.coverBps,
    d.deductible,
    d.termEnd,
    d.premium,
    d.ruleVersion,
    d.state.kind === "active" ? mConStr0([]) : mConStr1([d.state.since]),
  ]);
}

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export function decodeCoverDatum(u: UTxO): ({ kind: "pool" } & CoverPoolDatum) | ({ kind: "policy" } & PolicyDatum) {
  const j: J = deserializeDatum(u.output.plutusData!);
  const f = j.fields;
  const n = (x: J) => BigInt(x.int);
  if (Number(j.constructor) === 0) return { kind: "pool", totalShares: n(f[0]), reserved: n(f[1]), period: n(f[2]), sold: n(f[3]) };
  const st = f[10];
  return {
    kind: "policy",
    owner: f[0].bytes,
    positions: f[1].list.map((p: J) => ({ index: Number(n(p.fields[0])), shares: n(p.fields[1]) })),
    entryBase: n(f[2]),
    entryQuote: n(f[3]),
    cap: n(f[4]),
    coverBps: n(f[5]),
    deductible: n(f[6]),
    termEnd: n(f[7]),
    premium: n(f[8]),
    ruleVersion: n(f[9]),
    state: Number(st.constructor) === 0 ? { kind: "active" } : { kind: "held", since: n(st.fields[0]) },
  };
}

// --------------------------------------------------------------- redeemers

const R = {
  create: (out: number) => mConStr0([BigInt(out)]),
  delegated: () => mConStr1([]),
  deposit: (poolOut: number) => mConStr0([BigInt(poolOut)]),
  withdraw: (poolOut: number) => mConStr1([BigInt(poolOut)]),
  underwrite: (poolOut: number, policyOut: number) => mConStr(2, [BigInt(poolOut), BigInt(policyOut)]),
  sweepRewards: (poolOut: number) => mConStr(5, [BigInt(poolOut)]),
  settle: (poolOut: number, ownerOut: number, feedIx: number) => mConStr(3, [BigInt(poolOut), BigInt(ownerOut), BigInt(feedIx)]),
  hold: (policyOut: number, feedIx: number) => mConStr(4, [BigInt(policyOut), BigInt(feedIx)]),
};

// ----------------------------------------------------------------- quotes

/** What `positions` redeem from `bins` now, rounded down as a withdrawal is (cover.ak `redeem`). */
export function redeemOf(bins: BinState[], positions: CoveredBin[]): { base: bigint; quote: bigint } {
  let base = 0n, quote = 0n;
  for (const p of positions) {
    const b = bins.find((x) => x.index === p.index);
    if (!b) throw new Error(`bin ${p.index} not found`);
    const { dx, dy } = withdrawAmounts(b.x, b.y, p.shares, b.totalShares);
    base += dx;
    quote += dy;
  }
  return { base, quote };
}

export type CoverQuote = {
  kind: "cover";
  poolId: string;
  owner: string;
  positions: CoveredBin[];
  entry: { base: bigint; quote: bigint };
  cap: bigint;
  coverBps: bigint;
  deductible: bigint;
  termEnd: bigint;
  /** The premium the contract requires at `validFrom`, in lovelace. A MODEL, not an actuarial rate. */
  premium: bigint;
  rateBps: bigint;
  utilisationBps: bigint;
  widthBins: number;
  distanceBins: number;
  /** D-44: the observation's measured volatility the premium used, in bps. */
  volBps: bigint;
  /** POSIX ms: the purchase must land with this as its validity lower bound. */
  validFrom: number;
  validUntil: number;
  /** The cover-pool UTxO the quote is computed from; its reference names the policy NFT. */
  dependsOn: OutRef[];
  fillable: boolean;
  failure?: string;
};

export type CoverPoolView = {
  capital: bigint;
  reserved: bigint;
  available: bigint;
  utilisationBps: bigint;
  totalShares: bigint;
  maxTotalCover: bigint;
  /** Lovelace an underwriter could withdraw now. */
  withdrawable: bigint;
  /** Per-term cap: cover left for sale in the current period (null: no per-term cap). */
  periodLeft: bigint | null;
  maxCoverPerPeriod: bigint;
  periodMs: bigint;
  /** Payouts of at least `vestMin` vest over `vestMs` (0: paid directly). */
  vestMs: bigint;
  vestMin: bigint;
};

export type SettlementQuote = {
  hold: bigint;
  redeem: bigint;
  payout: bigint;
  redeemAmounts: { base: bigint; quote: bigint };
  feed: PriceFeed;
  blocked: boolean;
  reason?: string;
};

const refOf = (u: UTxO): OutRef => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });

// ----------------------------------------------------------------- builds

/** A pool's Range Cover: the cover pool, its policies, and their transactions (UNSIGNED). */
export class BinTideCover {
  readonly script: { code: string; hash: string };
  readonly address: string;
  private readonly builder: TxBuilder;

  constructor(
    private readonly input: BinTideInput,
    readonly pool: BinTidePool,
    readonly observation: BinTideObservation,
    readonly seed: OutRef,
    readonly params: CoverParams,
  ) {
    this.script = coverScript(seed, params, pool.settingsRef);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.stakeScript = params.stakeOperator ? coverStakeScript(this.script.hash, params.stakeOperator) : undefined;
    const plain = this.builder.scriptAddress({ code: this.script.code, version: LANGUAGE_VERSION });
    const networkId = plain.startsWith("addr_test") ? 0 : 1;
    // D-45: the cover pool and policies sit at the cover script with the
    // cover_stake script as stake credential, when the deployment stakes.
    this.address = this.stakeScript
      ? serializeAddressObj(scriptAddress(this.script.hash, this.stakeScript.hash, true), networkId)
      : plain;
    this.rewardAddress = this.stakeScript ? serializeRewardAddress(this.stakeScript.hash, true, networkId) : undefined;
  }

  /** D-45: the cover_stake script and its reward address, when the cover pool stakes. */
  readonly stakeScript: { code: string; hash: string } | undefined;
  readonly rewardAddress: string | undefined;

  private payerOf(p?: Payer): Payer {
    const chosen = p ?? this.input.wallet;
    if (!chosen) throw new Error("no payer: pass a wallet or an address");
    return chosen;
  }

  private get plutus() {
    return { code: this.script.code, version: LANGUAGE_VERSION };
  }

  get poolUnit() {
    return this.script.hash + COVER_POOL_NFT;
  }

  get underwriterUnit() {
    return this.script.hash + UNDERWRITER_NAME;
  }

  // -------------------------------------------------------------- reads

  async fetchPool(): Promise<{ utxo: UTxO; datum: CoverPoolDatum; capital: bigint }> {
    const [utxo] = await this.input.provider.fetchAddressUTxOs(this.address, this.poolUnit);
    if (!utxo) throw new Error("cover pool not found on chain");
    const d = decodeCoverDatum(utxo);
    if (d.kind !== "pool") throw new Error("cover pool datum is not a CoverPool");
    return { utxo, datum: { totalShares: d.totalShares, reserved: d.reserved, period: d.period, sold: d.sold }, capital: amountOf(utxo, "lovelace") - COVER_POOL_RENT };
  }

  /** The Settings UTxO and the cover terms it holds now. */
  private async terms(): Promise<{ utxo: UTxO; terms: CoverTerms }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.pool.settingsRef);
    if (!utxo) throw new Error("Settings UTxO not found");
    return { utxo, terms: decodeSettings(utxo.output.plutusData!).state.cover };
  }

  /** The capital that may back cover: all but the held-back share. */
  private backing(capital: bigint): bigint {
    return (capital * (BPS - this.params.reserveBps)) / BPS;
  }

  async poolView(): Promise<CoverPoolView> {
    const [{ datum, capital }, now, { terms }] = await Promise.all([this.fetchPool(), chainTime(this.input.provider), this.terms()]);
    const backed = this.backing(capital) - datum.reserved;
    const free = backed > 0n ? backed : 0n;
    // Withdrawing w needs backing(capital - w) >= reserved.
    const left = BPS - this.params.reserveBps;
    const keep = (datum.reserved * BPS + left - 1n) / left;
    return {
      capital,
      reserved: datum.reserved,
      available: free,
      utilisationBps: capital > 0n ? (datum.reserved * BPS) / capital : 0n,
      totalShares: datum.totalShares,
      maxTotalCover: terms.maxTotalCover,
      withdrawable: capital > keep ? capital - keep : 0n,
      periodLeft: this.periodLeft(datum, now, terms),
      maxCoverPerPeriod: terms.maxCoverPerPeriod,
      periodMs: this.params.periodMs,
      vestMs: this.params.vestMs,
      vestMin: this.params.vestMin,
    };
  }

  /** Every policy at the cover address, optionally only `ownerKeyHash`'s. */
  async policies(ownerKeyHash?: string): Promise<{ utxo: UTxO; name: string; datum: PolicyDatum }[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this.address);
    const out: { utxo: UTxO; name: string; datum: PolicyDatum }[] = [];
    for (const u of utxos) {
      const nft = u.output.amount.find((a) => a.unit.startsWith(this.script.hash + "50"));
      if (!nft || !u.output.plutusData) continue;
      const d = decodeCoverDatum(u);
      if (d.kind !== "policy" || (ownerKeyHash && d.owner !== ownerKeyHash)) continue;
      const { kind: _k, ...datum } = d;
      out.push({ utxo: u, name: nft.unit.slice(56), datum });
    }
    return out;
  }

  /** The latest feed UTxO for this pair at `feedAddress` (TESTNET FIXTURE). */
  async latestFeed(feedAddress: string): Promise<{ utxo: UTxO; feed: PriceFeed }> {
    const utxos = await this.input.provider.fetchAddressUTxOs(feedAddress);
    let best: { utxo: UTxO; feed: PriceFeed } | null = null;
    for (const u of utxos) {
      if (!u.output.plutusData) continue;
      try {
        const feed = decodeFeed(u);
        if (feed.pairId !== this.params.poolId) continue;
        if (!best || feed.timestamp > best.feed.timestamp) best = { utxo: u, feed };
      } catch {
        // not a feed datum
      }
    }
    if (!best) throw new Error(`no price feed for this pair at ${feedAddress}`);
    return best;
  }

  // ------------------------------------------------------------ quotes

  /**
   * Quote cover for `positions` held by `ownerAddress`: the entry value the
   * contract will check (V-11) and the premium it requires (V-8).
   */
  async quoteCover(args: {
    ownerAddress: string;
    positions: CoveredBin[];
    cap: bigint;
    termMs: bigint;
    coverBps?: bigint;
    deductible?: bigint;
    now?: number;
  }): Promise<CoverQuote> {
    const from = args.now ?? (await chainTime(this.input.provider));
    const until = from + Number(this.params.maxWindowMs) - 1_000;
    const positions = [...args.positions].sort((a, b) => a.index - b.index);
    const [state, cp, obs, { terms }] = await Promise.all([this.pool.poolState(), this.fetchPool(), this.observation.fetch(), this.terms()]);
    const bins = await this.pool.bins(state.config);
    const entry = redeemOf(bins, positions);
    const volBps = obs.datum.volBps;
    const first = positions[0]!.index, last = positions[positions.length - 1]!.index;
    const active = state.activeIndex;
    const distance = active < first ? first - active : active > last ? active - last : 0;
    const width = last - first + 1;
    const newReserved = cp.datum.reserved + args.cap;
    const utilisationBps = cp.capital > 0n ? (newReserved * BPS) / cp.capital : 0n;
    const termEnd = BigInt(from) + args.termMs;
    const q: CoverQuote = {
      kind: "cover",
      poolId: this.pool.poolId,
      owner: deserializeAddress(args.ownerAddress).pubKeyHash,
      positions,
      entry,
      cap: args.cap,
      coverBps: args.coverBps ?? 8_000n,
      deductible: args.deductible ?? 0n,
      termEnd,
      premium: 0n,
      rateBps: 0n,
      utilisationBps,
      widthBins: width,
      distanceBins: distance,
      volBps,
      validFrom: from,
      validUntil: until,
      dependsOn: [refOf(cp.utxo), refOf(state.utxo), ...positions.map((p) => refOf(bins.find((b) => b.index === p.index)!.utxo))],
      fillable: true,
    };
    const failures: string[] = [];
    if (cp.capital <= 0n) failures.push("the cover pool has no capital");
    else {
      q.premium = premium(terms, args.cap, BigInt(width), args.termMs, BigInt(distance), utilisationBps, volBps);
      q.rateBps = (q.premium * BPS) / args.cap;
    }
    if (newReserved > this.backing(cp.capital + q.premium)) failures.push("the cover pool does not have the capacity for this cap");
    if (args.termMs > this.params.maxTermMs) failures.push("the term is longer than 30 days: cover is bought per month");
    if (newReserved > terms.maxTotalCover) failures.push("the cover pool's total cover cap would be exceeded");
    const left = this.periodLeft(cp.datum, from, terms);
    if (left !== null && args.cap > left) failures.push(`only ${left} lovelace of cover is left for sale this period`);
    if (failures.length) {
      q.fillable = false;
      q.failure = failures.join("; ");
    }
    return q;
  }

  /** What settling `policy` would pay now at `feed`, and whether the divergence rule blocks it (V-5). */
  async quoteSettlement(policy: PolicyDatum, feed: PriceFeed, obs?: Observation): Promise<SettlementQuote> {
    const state = await this.pool.poolState();
    const bins = await this.pool.bins(state.config);
    const r = redeemOf(bins, policy.positions);
    const hold = coverValue(policy.entryBase, policy.entryQuote, feed.basePrice, feed.quotePrice);
    const redeem = coverValue(r.base, r.quote, feed.basePrice, feed.quotePrice);
    const o = obs ?? (await this.observation.fetch()).datum;
    const external = (feed.basePrice * PRICE_SCALE) / feed.quotePrice;
    const reasons: string[] = [];
    if (diverged(external, o.lastPrice, this.params.divergenceBps)) reasons.push("external price and the pool's observed price diverge beyond tolerance");
    if (coverValue(o.askFar, o.bidFar, feed.basePrice, feed.quotePrice) < this.params.depthFloor) reasons.push("pool depth is below the floor");
    const q: SettlementQuote = {
      hold,
      redeem,
      payout: payout(hold, redeem, policy.deductible, policy.coverBps, policy.cap),
      redeemAmounts: r,
      feed,
      blocked: reasons.length > 0,
    };
    if (reasons.length) q.reason = reasons.join("; ");
    return q;
  }

  // ------------------------------------------------------------ builds

  /** Create the cover pool: spend the seed, mint its NFT. */
  create = async (payer?: Payer): Promise<BuiltTx> => {
    const [seedUtxo] = await this.input.provider.fetchUTxOs(this.seed.txHash, this.seed.outputIndex);
    if (!seedUtxo) throw new Error("the cover seed UTxO is already spent");
    return this.builder.build(
      [
        spend.pubKey({ utxo: seedUtxo, label: "seed" }),
        mint.plutus({ script: this.plutus, redeemer: { data: (tx) => R.create(tx.output("coverPool")) }, assets: { [COVER_POOL_NFT]: 1n } }),
        output({
          address: this.address,
          value: { lovelace: COVER_POOL_RENT, [this.poolUnit]: 1n },
          datum: { type: "inline", data: coverPoolData({ totalShares: 0n, reserved: 0n, period: 0n, sold: 0n }) },
          label: "coverPool",
        }),
        // D-45: register the cover_stake credential (anyone may).
        ...(this.stakeScript
          ? [
              certificate.stakeRegistration({
                stake: { type: "SCRIPT", value: this.stakeScript.hash },
                witness: { plutus: { code: this.stakeScript.code, version: LANGUAGE_VERSION }, redeemer: { data: mConStr0([]) } },
              }),
            ]
          : []),
      ],
      { payer: this.payerOf(payer) },
    );
  };

  private poolSpend(utxo: UTxO, redeemer: (tx: { output: (l: string) => number; referenceInput: (r: OutRef) => number }) => Data) {
    return spend.plutus({ utxo, script: this.plutus, redeemer: { data: redeemer as never }, label: "coverPoolIn" });
  }

  /** The vesting script's address (no stake credential), as the contract requires. */
  get vestingAddress(): string {
    return this.builder.scriptAddress(vestingScript());
  }

  /** A streamed payout: `pay` lovelace at the vesting script, releasing to the owner from `now` over vestMs. */
  private vestingOut(owner: string, pay: bigint, now: number) {
    const end = now + Number(this.params.vestMs);
    const datum = vestingDatumToData({
      beneficiary: { kind: "key", hash: owner },
      locker: { kind: "key", hash: owner },
      vesting: [{ policyId: "", assetName: "", total: pay }],
      startTime: now,
      endTime: end,
      recoveryTime: end + 1,
    });
    // The contract requires at least `pay`. A small payout is below the
    // output's minimum ADA (about 1.4 ADA with this datum, measured on
    // devnet), so the payer tops it up to VESTING_MIN_LOVELACE; the extra
    // vests to the owner as well.
    const lovelace = pay > VESTING_MIN_LOVELACE ? pay : VESTING_MIN_LOVELACE;
    return output({ address: this.vestingAddress, value: { lovelace }, datum: { type: "inline", data: datum }, label: "vesting" });
  }

  private poolOut(utxo: UTxO, delta: bigint, datum: CoverPoolDatum) {
    const value = valueOf(utxo);
    value.lovelace = (value.lovelace ?? 0n) + delta;
    return output({ address: this.address, value, datum: { type: "inline", data: coverPoolData(datum) }, label: "coverPool" });
  }

  // ---------------------------------------------- staked capital (D-45)

  /** The cover_stake reward balance and delegation, when the cover pool stakes. */
  stakeInfo = async () => {
    if (!this.rewardAddress) return null;
    try {
      const a = await this.input.provider.fetchAccountInfo(this.rewardAddress);
      return { rewardAddress: this.rewardAddress, rewards: BigInt(a.rewards ?? "0"), poolId: a.poolId ?? null, active: a.active };
    } catch {
      return { rewardAddress: this.rewardAddress, rewards: 0n, poolId: null, active: false };
    }
  };

  /** Delegate the underwriters' ADA to `stakePool`. The operator signs. */
  delegate = async (stakePool: string, payer?: Payer): Promise<BuiltTx> => {
    const op = this.params.stakeOperator;
    if (!op || !this.stakeScript) throw new Error("this cover pool does not stake");
    return this.builder.build(
      [
        certificate.stakeDelegation({
          stake: { type: "SCRIPT", value: this.stakeScript.hash },
          pool: stakePool,
          witness: { plutus: { code: this.stakeScript.code, version: LANGUAGE_VERSION }, redeemer: { data: mConStr0([]) } },
        }),
        guard.pubKey({ keyHash: op }),
      ],
      { payer: this.payerOf(payer) },
    );
  };

  /** Sweep the whole reward balance into the cover pool's capital (K-6): every underwriter share gains. */
  sweepRewards = async (payer?: Payer): Promise<{ built: BuiltTx; reward: bigint }> => {
    const info = await this.stakeInfo();
    if (!info || !this.stakeScript) throw new Error("this cover pool does not stake");
    if (info.rewards <= 0n) throw new Error("no rewards to sweep yet");
    const cp = await this.fetchPool();
    const built = await this.builder.build(
      [
        this.poolSpend(cp.utxo, (tx) => R.sweepRewards(tx.output("coverPool"))),
        withdrawal.plutus({ amount: info.rewards, script: { code: this.stakeScript.code, version: LANGUAGE_VERSION }, redeemer: { data: mConStr0([]) } }),
        this.poolOut(cp.utxo, info.rewards, cp.datum),
      ],
      { payer: this.payerOf(payer) },
    );
    return { built, reward: info.rewards };
  };

  /** Deposit `lovelace` of underwriter capital for shares, rounded down (V-10). */
  underwriterDeposit = async (lovelace: bigint, payer?: Payer): Promise<{ built: BuiltTx; minted: bigint }> => {
    const cp = await this.fetchPool();
    const { totalShares, reserved } = cp.datum;
    const minted = totalShares === 0n ? lovelace - COVER_LOCKED_SHARES : (lovelace * totalShares) / cp.capital;
    if (minted <= 0n) throw new Error("deposit too small for one share");
    const built = await this.builder.build(
      [
        this.poolSpend(cp.utxo, (tx) => R.deposit(tx.output("coverPool"))),
        mint.plutus({ script: this.plutus, redeemer: { data: R.delegated() }, assets: { [UNDERWRITER_NAME]: minted } }),
        this.poolOut(cp.utxo, lovelace, { ...cp.datum, totalShares: totalShares === 0n ? lovelace : totalShares + minted }),
      ],
      { payer: this.payerOf(payer) },
    );
    return { built, minted };
  };

  /** Burn `shares` for their capital, rounded down; refused while it would leave less than the reserve (V-7). */
  underwriterWithdraw = async (shares: bigint, payer?: Payer): Promise<{ built: BuiltTx; paid: bigint }> => {
    const cp = await this.fetchPool();
    const { totalShares, reserved } = cp.datum;
    const paid = (shares * cp.capital) / totalShares;
    if (cp.capital - paid < reserved) throw new Error("that withdrawal would take capital that backs active policies");
    const built = await this.builder.build(
      [
        this.poolSpend(cp.utxo, (tx) => R.withdraw(tx.output("coverPool"))),
        mint.plutus({ script: this.plutus, redeemer: { data: R.delegated() }, assets: { [UNDERWRITER_NAME]: -shares } }),
        this.poolOut(cp.utxo, -paid, { ...cp.datum, totalShares: totalShares - shares }),
      ],
      { payer: this.payerOf(payer) },
    );
    return { built, paid };
  };

  /** Buy cover from a quote: lock the shares in a new policy and pay the premium. */
  buy = async (q: CoverQuote, payer?: Payer, policyLovelace?: bigint): Promise<{ built: BuiltTx; name: string; datum: PolicyDatum }> => {
    if (!q.fillable) throw new Error(`cover quote cannot be filled: ${q.failure}`);
    const cp = await this.fetchPool();
    if (refOf(cp.utxo).txHash !== q.dependsOn[0]!.txHash || refOf(cp.utxo).outputIndex !== q.dependsOn[0]!.outputIndex) {
      throw new Error("the cover pool moved since the quote: quote again");
    }
    const [state, obs] = await Promise.all([this.pool.poolState(), this.observation.fetch()]);
    if (obs.datum.volBps !== q.volBps) throw new Error("the pool's measured volatility changed since the quote: quote again");
    const bins = await this.pool.bins(state.config);
    const name = policyName(refOf(cp.utxo));
    const datum: PolicyDatum = {
      owner: q.owner,
      positions: q.positions,
      entryBase: q.entry.base,
      entryQuote: q.entry.quote,
      cap: q.cap,
      coverBps: q.coverBps,
      deductible: q.deductible,
      termEnd: q.termEnd,
      premium: q.premium,
      ruleVersion: RULE_VERSION,
      state: { kind: "active" },
    };
    // Without a lovelace amount the output holds the minimum its datum and
    // assets need (it grows with the number of covered bins); the validator
    // checks only the non-ADA value.
    const locked: Record<string, bigint> = { [this.script.hash + name]: 1n };
    if (policyLovelace !== undefined) locked.lovelace = policyLovelace;
    for (const p of q.positions) locked[this.pool.poolId + shareName(p.index)] = p.shares;
    const { utxo: settingsUtxo } = await this.terms();
    const built = await this.builder.build(
      [
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        this.poolSpend(cp.utxo, (tx) => R.underwrite(tx.output("coverPool"), tx.output("policy"))),
        mint.plutus({ script: this.plutus, redeemer: { data: R.delegated() }, assets: { [name]: 1n } }),
        referenceInput({ utxo: state.utxo, label: "pool" }),
        ...q.positions.map((p) => referenceInput({ utxo: bins.find((b) => b.index === p.index)!.utxo, label: `bin${p.index}` })),
        // D-44: the premium reads the pool's measured volatility.
        referenceInput({ utxo: obs.utxo, label: "observation" }),
        validity({ from: q.validFrom, until: q.validUntil }),
        this.poolOut(cp.utxo, q.premium, { ...cp.datum, reserved: cp.datum.reserved + q.cap, ...this.sale(cp.datum, q.validFrom, q.cap) }),
        output({ address: this.address, value: locked, datum: { type: "inline", data: policyData(datum) }, label: "policy" }),
      ],
      { payer: this.payerOf(payer) },
    );
    return { built, name, datum };
  };

  /** The cover pool's period and sold after selling `cap` at `now` (the per-term cap). */
  sale(d: CoverPoolDatum, now: number, cap: bigint): { period: bigint; sold: bigint } {
    if (this.params.periodMs === 0n) return { period: 0n, sold: d.period === 0n ? d.sold + cap : cap };
    const period = BigInt(now) / this.params.periodMs;
    return { period, sold: period === d.period ? d.sold + cap : cap };
  }

  /** Cover still for sale in the period containing `now`, or null without a per-term cap. */
  periodLeft(d: CoverPoolDatum, now: number, terms: CoverTerms): bigint | null {
    if (this.params.periodMs === 0n) return null;
    const sold = BigInt(now) / this.params.periodMs === d.period ? d.sold : 0n;
    return terms.maxCoverPerPeriod - sold;
  }

  private window(now?: number) {
    return (async () => {
      const from = now ?? (await chainTime(this.input.provider));
      return { from, until: from + Number(this.params.maxWindowMs) - 1_000 };
    })();
  }

  private observationRef = async () => {
    const { utxo, datum } = await this.observation.fetch();
    if (!utxo.output.amount.some((a) => a.unit === this.params.observationHash + OBSERVATION_NFT_NAME)) {
      throw new Error("the observation does not match the cover's parameters");
    }
    return { utxo, datum };
  };

  /**
   * Settle a policy: pay the formula's payout from the cover pool and return
   * the shares, burning the policy NFT. The owner may settle at any time and
   * signs; after the term anyone may (the payout still goes to the owner).
   */
  settle = async (args: {
    policy: UTxO;
    feed?: UTxO;
    update?: string;
    ownerAddress: string;
    payer?: Payer;
    now?: number;
    signedByOwner?: boolean;
  }): Promise<{ built: BuiltTx; quote: SettlementQuote }> => {
    const d = decodeCoverDatum(args.policy);
    if (d.kind !== "policy") throw new Error("not a policy");
    const name = args.policy.output.amount.find((a) => a.unit.startsWith(this.script.hash + "50"))!.unit.slice(56);
    const [cp, state, obs, w] = await Promise.all([this.fetchPool(), this.pool.poolState(), this.observationRef(), this.window(args.now)]);
    const bins = await this.pool.bins(state.config);
    const source = await this.priceParts(args);
    const quote = await this.quoteSettlement(d, source.price, obs.datum);
    // D-38: a payout of at least vestMin vests to the owner over vestMs.
    const vests = this.params.vestMs > 0n && quote.payout >= this.params.vestMin && quote.payout > 0n;
    const toOwner: Record<string, bigint> = { lovelace: amountOf(args.policy, "lovelace") + (vests ? 0n : quote.payout) };
    for (const p of d.positions) toOwner[this.pool.poolId + shareName(p.index)] = p.shares;
    const feedRef = source.ref;
    const redeemer = (tx: { output: (l: string) => number; referenceInput: (r: OutRef) => number }) =>
      R.settle(tx.output("coverPool"), tx.output("owner"), feedRef ? tx.referenceInput(feedRef) : 0);
    const signed = args.signedByOwner ?? BigInt(w.from) < d.termEnd;
    const built = await this.builder.build(
      [
        this.poolSpend(cp.utxo, redeemer),
        spend.plutus({ utxo: args.policy, script: this.plutus, redeemer: { data: redeemer as never }, label: "policyIn" }),
        mint.plutus({ script: this.plutus, redeemer: { data: R.delegated() }, assets: { [name]: -1n } }),
        referenceInput({ utxo: state.utxo, label: "pool" }),
        ...d.positions.map((p) => referenceInput({ utxo: bins.find((b) => b.index === p.index)!.utxo, label: `bin${p.index}` })),
        ...source.parts,
        referenceInput({ utxo: obs.utxo, label: "observation" }),
        validity({ from: w.from, until: w.until }),
        ...(signed ? [guard.pubKey({ keyHash: d.owner })] : []),
        this.poolOut(cp.utxo, -quote.payout, { ...cp.datum, reserved: cp.datum.reserved - d.cap }),
        output({ address: args.ownerAddress, value: toOwner, label: "owner" }),
        ...(vests ? [this.vestingOut(d.owner, quote.payout, w.from)] : []),
      ],
      { payer: this.payerOf(args.payer) },
    );
    return { built, quote };
  };

  /** The price a settlement would use now: Pyth's latest update, or the fixture feed. */
  async currentPrice(feedAddress: string): Promise<{ feed: PriceFeed; utxo?: UTxO; update?: string }> {
    const py = this.params.pyth;
    if (!py) return this.latestFeed(feedAddress);
    if (!this.input.pythUpdate) throw new Error("this cover takes Pyth prices: give the SDK a pythUpdate source (PYTH_TOKEN)");
    const update = await this.input.pythUpdate(py.baseFeedId);
    const price = parsePythUpdate(update, py.baseFeedId);
    return { update, feed: { pairId: this.params.poolId, signature: "", ...price } };
  }

  /** The parts that put the price in front of the contract. */
  private async priceParts(args: { feed?: UTxO; update?: string }) {
    const py = this.params.pyth;
    if (!py) {
      if (!args.feed) throw new Error("this cover needs the fixture feed UTxO");
      return { price: decodeFeed(args.feed), ref: refOf(args.feed), parts: [referenceInput({ utxo: args.feed, label: "feed" })] };
    }
    const update = args.update ?? (await this.currentPrice("")).update!;
    const state = await pythState(this.input.provider, py.statePolicy);
    const price: PriceFeed = { pairId: this.params.poolId, signature: "", ...parsePythUpdate(update, py.baseFeedId) };
    return { price, ref: undefined, parts: pythParts(state, update) };
  }

  /** Move an active policy to Held while the divergence rule blocks its payout (V-5). */
  hold = async (args: { policy: UTxO; feed?: UTxO; update?: string; payer?: Payer; now?: number; signedByOwner?: boolean }): Promise<BuiltTx> => {
    const d = decodeCoverDatum(args.policy);
    if (d.kind !== "policy") throw new Error("not a policy");
    const [obs, w] = await Promise.all([this.observationRef(), this.window(args.now)]);
    const source = await this.priceParts(args);
    const feedRef = source.ref;
    const { kind: _k, ...datum } = d;
    const signed = args.signedByOwner ?? BigInt(w.from) < d.termEnd;
    return this.builder.build(
      [
        spend.plutus({
          utxo: args.policy,
          script: this.plutus,
          redeemer: { data: ((tx: { output: (l: string) => number; referenceInput: (r: OutRef) => number }) => R.hold(tx.output("policy"), feedRef ? tx.referenceInput(feedRef) : 0)) as never },
          label: "policyIn",
        }),
        ...source.parts,
        referenceInput({ utxo: obs.utxo, label: "observation" }),
        validity({ from: w.from, until: w.until }),
        ...(signed ? [guard.pubKey({ keyHash: d.owner })] : []),
        output({
          address: this.address,
          value: valueOf(args.policy),
          datum: { type: "inline", data: policyData({ ...datum, ruleVersion: RULE_VERSION, state: { kind: "held", since: BigInt(w.from) } }) },
          label: "policy",
        }),
      ],
      { payer: this.payerOf(args.payer) },
    );
  };

  /** TESTNET FIXTURE: put a signed price on chain, at the payer's address. */
  publishFeed = async (feed: PriceFeed, address: string, payer?: Payer): Promise<BuiltTx> =>
    this.builder.build(
      [output({ address, value: { lovelace: 2_000_000n }, datum: { type: "inline", data: feedData(feed) }, label: "feed" })],
      { payer: this.payerOf(payer) },
    );
}


