// BinTide off-chain: scripts, datums and transaction builders for the bin
// pool (docs/DESIGN.md). Framework-agnostic: no Node-only imports, so a
// browser frontend can use it. Every amount is a bigint.

import {
  applyParamsToScript,
  builtinByteString,
  certificate,
  conStr0,
  conStr1,
  deserializeAddress,
  deserializeDatum,
  guard,
  mConStr,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeRewardAddress,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  mint,
  NetworkInput,
  output,
  outputReference,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  TxWallet,
  validity,
  integer,
  type PartEntry,
  type Payer,
  UTxO,
  withdrawal,
  type BuiltTx,
  type Data,
} from "@meshsdk/core";

import { bundledBlueprint } from "../blueprint.generated.js";
import { findSettingsUtxo, findValidator, LANGUAGE_VERSION, type ChainAccess, type SettingsRef } from "../contract.js";
import { chainTime, decodeSettings, type FeeCredential } from "../settings.js";
import {
  beaconName,
  bitIsSet,
  emptyBitmap,
  ladderPrice,
  maxOutFor,
  minInFor,
  depositShares,
  nameIndex,
  POOL_NFT_NAME,
  setBit,
  shareName,
  withdrawAmounts,
} from "./math.js";

// ------------------------------------------------------------------- types

/** An asset by policy id and hex name; ADA is `{ policy: "", name: "" }`. */
export type AssetId = { policy: string; name: string };
export const ADA: AssetId = { policy: "", name: "" };
export const unitOf = (a: AssetId) => (a.policy === "" ? "lovelace" : a.policy + a.name);

/** The on-chain `PoolConfig`, field for field. */
export type PoolConfig = {
  base: AssetId;
  quote: AssetId;
  basePriceNum: bigint;
  stepBps: bigint;
  feeBps: bigint;
  minIndex: number;
  maxIndex: number;
  minFirstDeposit: bigint;
  lockedShares: bigint;
  maxBinsPerSwap: number;
  binRent: bigint;
};

export type OutRef = { txHash: string; outputIndex: number };

/** What identifies a deployed pool. All of it is derived from `seed` and the Settings instance, plus where its reference scripts sit. */
export type PoolDeployment = {
  seed: OutRef;
  settings: SettingsRef;
  /** Outputs holding the scripts as reference scripts (`stake` for a staked pool). */
  refScripts: { policy: OutRef; spend: OutRef; swap: OutRef; stake?: OutRef };
  /**
   * D-40: a staked pool's bins carry the pool's `stake` script as stake
   * credential; `operator` (a key hash) may choose the stake pool. Leave out
   * for an unstaked pool (bins with no stake credential, as before).
   */
  stake?: { operator: string };
  /**
   * D-46: the chain's epochs, for a staked pool: the start of one epoch and
   * the length, in POSIX ms, read from the chain at deployment (Blockfrost
   * `epochs/latest` and `genesis`). Script parameters.
   */
  epoch?: EpochClock;
};

/** D-46: epoch `n` starts at `originMs + n * lengthMs`. */
export type EpochClock = { originMs: number; lengthMs: number };

/** Unstaked pools ignore the epoch rule; their parameters are fixed. */
const NO_EPOCH: EpochClock = { originMs: 0, lengthMs: 1 };

export const epochOf = (clock: EpochClock, ms: number): bigint => BigInt(Math.floor((ms - clock.originMs) / clock.lengthMs));

/** The chain's epoch clock from a Blockfrost-style provider. */
export async function readEpochClock(fetcher: { get(url: string): Promise<any> }): Promise<EpochClock> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const [e, g] = await Promise.all([fetcher.get("epochs/latest"), fetcher.get("genesis")]);
  const lengthMs = Number(g.epoch_length) * Number(g.slot_length) * 1000;
  const startMs = Number(e.start_time) * 1000;
  if (!(lengthMs > 0) || !(startMs > 0)) throw new Error("the provider gave no epoch start or length");
  return { originMs: startMs - Number(e.epoch) * lengthMs, lengthMs };
}

export type PoolScripts = {
  policyCode: string;
  poolId: string;
  spendCode: string;
  spendHash: string;
  swapCode: string;
  swapHash: string;
  /** D-40: the pool's stake script, for a staked pool. */
  stakeCode?: string;
  stakeHash?: string;
};

export type PoolState = { utxo: UTxO; config: PoolConfig; activeIndex: number; bins: string };
export type BinState = {
  utxo: UTxO;
  index: number;
  priceNum: bigint;
  totalShares: bigint;
  /** D-46: the epoch of the bin's last reward sweep. */
  sweptEpoch: bigint;
  /** Reserves: base (ADA minus the bin rent) and quote. */
  x: bigint;
  y: bigint;
};

// ---------------------------------------------------------------- scripts

function blueprint() {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled: run the on-chain build, then the off-chain build.");
  }
  return bundledBlueprint;
}

/** The three parameterised BinTide scripts for a pool seeded by `seed`. Pure. */
export function poolScripts(seed: OutRef, settings: SettingsRef, stake?: { operator: string }, epoch?: EpochClock): PoolScripts {
  if (stake && !epoch) throw new Error("a staked pool needs the chain's epoch clock (D-46)");
  const clock = stake ? epoch! : NO_EPOCH;
  const bp = blueprint();
  const policyCode = applyParamsToScript(
    findValidator(bp, "pool_policy.mint"),
    [outputReference(seed.txHash, seed.outputIndex)],
    "JSON",
  );
  const poolId = resolveScriptHash(policyCode, LANGUAGE_VERSION);
  const swapCode = applyParamsToScript(
    findValidator(bp, "swap.withdraw"),
    [builtinByteString(poolId), builtinByteString(settings.policyId), builtinByteString(settings.tokenName)],
    "JSON",
  );
  const swapHash = resolveScriptHash(swapCode, LANGUAGE_VERSION);
  const stakeCode = stake
    ? applyParamsToScript(findValidator(bp, "stake.withdraw"), [builtinByteString(poolId), builtinByteString(stake.operator)], "JSON")
    : undefined;
  const stakeHash = stakeCode ? resolveScriptHash(stakeCode, LANGUAGE_VERSION) : undefined;
  const spendCode = applyParamsToScript(
    findValidator(bp, "pool_spend.spend"),
    [
      builtinByteString(poolId),
      builtinByteString(swapHash),
      builtinByteString(settings.policyId),
      builtinByteString(settings.tokenName),
      stakeHash ? conStr0([builtinByteString(stakeHash)]) : conStr1([]),
      integer(clock.originMs),
      integer(clock.lengthMs),
    ],
    "JSON",
  );
  const spendHash = resolveScriptHash(spendCode, LANGUAGE_VERSION);
  return { policyCode, poolId, spendCode, spendHash, swapCode, swapHash, stakeCode, stakeHash };
}

// ------------------------------------------------------------------ datums

const assetData = (a: AssetId) => mConStr0([a.policy, a.name]);
const someRef = (r: OutRef) => mConStr0([mConStr0([r.txHash, BigInt(r.outputIndex)])]);
const none = () => mConStr1([]);

export function configData(c: PoolConfig): Data {
  return mConStr0([
    assetData(c.base),
    assetData(c.quote),
    c.basePriceNum,
    c.stepBps,
    c.feeBps,
    BigInt(c.minIndex),
    BigInt(c.maxIndex),
    c.minFirstDeposit,
    c.lockedShares,
    BigInt(c.maxBinsPerSwap),
    c.binRent,
  ]);
}

export function poolStateData(c: PoolConfig, activeIndex: number, bins: string, prev: OutRef | null): Data {
  return mConStr0([configData(c), BigInt(activeIndex), bins, prev ? someRef(prev) : none()]);
}

export function binData(index: number, priceNum: bigint, totalShares: bigint, prev: OutRef | null, sweptEpoch = 0n): Data {
  return mConStr1([BigInt(index), priceNum, totalShares, prev ? someRef(prev) : none(), sweptEpoch]);
}

// Decoding: deserializeDatum gives `{ constructor, fields }` with bigint ints.
type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const int = (j: J): bigint => BigInt(j.int);
const bytes = (j: J): string => j.bytes as string;
const asset = (j: J): AssetId => ({ policy: bytes(j.fields[0]), name: bytes(j.fields[1]) });

function decodeConfig(j: J): PoolConfig {
  const f = j.fields;
  return {
    base: asset(f[0]),
    quote: asset(f[1]),
    basePriceNum: int(f[2]),
    stepBps: int(f[3]),
    feeBps: int(f[4]),
    minIndex: Number(int(f[5])),
    maxIndex: Number(int(f[6])),
    minFirstDeposit: int(f[7]),
    lockedShares: int(f[8]),
    maxBinsPerSwap: Number(int(f[9])),
    binRent: int(f[10]),
  };
}

function datumOf(u: UTxO): J {
  if (!u.output.plutusData) throw new Error(`${u.input.txHash}#${u.input.outputIndex} has no inline datum`);
  return deserializeDatum(u.output.plutusData);
}

export function amountOf(u: UTxO, unit: string): bigint {
  return u.output.amount.filter((a) => a.unit === unit).reduce((s, a) => s + BigInt(a.quantity), 0n);
}

/** The value of a UTxO as a `{ unit: quantity }` record. */
export function valueOf(u: UTxO): Record<string, bigint> {
  const v: Record<string, bigint> = {};
  for (const a of u.output.amount) v[a.unit] = (v[a.unit] ?? 0n) + BigInt(a.quantity);
  return v;
}

const refOf = (u: UTxO): OutRef => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });

// -------------------------------------------------------------- redeemers

const R = {
  createPool: (poolOut: number) => mConStr0([BigInt(poolOut)]),
  createBin: (index: number) => mConStr1([BigInt(index)]),
  shares: () => mConStr2([]),
  swap: () => mConStr0([]),
  addBin: (index: number, poolOut: number, binOut: number) =>
    mConStr1([BigInt(index), BigInt(poolOut), BigInt(binOut)]),
  deposit: (out: number) => mConStr2([BigInt(out)]),
  withdraw: (out: number) => mConStr3([BigInt(out)]),
  sweep: (out: number) => mConStr(4, [BigInt(out)]),
  swapRun: (buyBase: boolean, poolOut: number, binOuts: number[]) =>
    mConStr0([buyBase ? mConStr0([]) : mConStr1([]), BigInt(poolOut), binOuts.map(BigInt)]),
};

// ------------------------------------------------------------------ quotes

export type SwapLeg = { bin: BinState; dIn: bigint; dOut: bigint };
export type SwapQuote = {
  buyBase: boolean;
  /** Total paid in and received, over every leg. */
  amountIn: bigint;
  amountOut: bigint;
  fee: bigint;
  legs: SwapLeg[];
  newActive: number;
  /** Set when the swap cannot be filled in full; the quote then covers what can be. */
  shortfall?: string;
};

/**
 * Quote an exact-input swap. BuyBase pays quote for base, SellBase pays base
 * for quote. It walks the bins in the order the validator demands: from the
 * first existing bin at or beyond the active index, through every existing
 * bin, draining each before moving on (INVARIANTS S-2, S-3, S-4).
 */
export function quoteSwap(pool: PoolState, bins: BinState[], buyBase: boolean, amountIn: bigint): SwapQuote {
  const c = pool.config;
  const byIndex = new Map(bins.map((b) => [b.index, b]));
  const step = buyBase ? 1 : -1;
  const legs: SwapLeg[] = [];
  let remaining = amountIn;
  let fee = 0n;
  let shortfall: string | undefined;
  for (let i = pool.activeIndex; i >= c.minIndex && i <= c.maxIndex; i += step) {
    if (!bitIsSet(pool.bins, i - c.minIndex)) continue;
    const bin = byIndex.get(i);
    if (!bin) throw new Error(`bin ${i} is in the pool bitmap but was not found on chain`);
    if (legs.length === c.maxBinsPerSwap) {
      shortfall = `the swap needs more than ${c.maxBinsPerSwap} bins`;
      break;
    }
    const reserve = buyBase ? bin.x : bin.y;
    const drainCost = minInFor(reserve, bin.priceNum, c.feeBps, buyBase);
    if (remaining > drainCost) {
      legs.push({ bin, dIn: drainCost, dOut: reserve });
      remaining -= drainCost;
      fee += drainCost === 0n ? 0n : feeOf(drainCost, c.feeBps);
      continue;
    }
    const out = maxOutFor(remaining, bin.priceNum, c.feeBps, buyBase);
    const dOut = out < reserve ? out : reserve;
    const dIn = minInFor(dOut, bin.priceNum, c.feeBps, buyBase);
    legs.push({ bin, dIn, dOut });
    fee += dIn === 0n ? 0n : feeOf(dIn, c.feeBps);
    remaining -= dIn;
    break;
  }
  // Bins at the end that trade nothing only move the price: drop them.
  while (legs.length > 0 && legs.at(-1)!.dIn === 0n && legs.at(-1)!.dOut === 0n) legs.pop();
  if (legs.length === 0) shortfall ??= "no liquidity on this side of the price";
  else if (!shortfall && remaining > 0n && legs.at(-1)!.dOut === (buyBase ? legs.at(-1)!.bin.x : legs.at(-1)!.bin.y)) {
    shortfall = "not enough liquidity for the whole amount";
  }
  const amountOut = legs.reduce((s, l) => s + l.dOut, 0n);
  return {
    buyBase,
    amountIn: legs.reduce((s, l) => s + l.dIn, 0n),
    amountOut,
    fee,
    legs,
    newActive: legs.length ? legs.at(-1)!.bin.index : pool.activeIndex,
    shortfall,
  };
}

/**
 * Quote an exact-output swap: the least input that buys `amountOut`, walking
 * the bins in the same order as `quoteSwap`. Each bin is drained before the
 * next is used, so only the last leg is partial.
 */
export function quoteSwapExactOut(pool: PoolState, bins: BinState[], buyBase: boolean, amountOut: bigint): SwapQuote {
  const c = pool.config;
  const byIndex = new Map(bins.map((b) => [b.index, b]));
  const step = buyBase ? 1 : -1;
  const legs: SwapLeg[] = [];
  let remaining = amountOut;
  let fee = 0n;
  let shortfall: string | undefined;
  for (let i = pool.activeIndex; remaining > 0n && i >= c.minIndex && i <= c.maxIndex; i += step) {
    if (!bitIsSet(pool.bins, i - c.minIndex)) continue;
    const bin = byIndex.get(i);
    if (!bin) throw new Error(`bin ${i} is in the pool bitmap but was not found on chain`);
    if (legs.length === c.maxBinsPerSwap) {
      shortfall = `the swap needs more than ${c.maxBinsPerSwap} bins`;
      break;
    }
    const reserve = buyBase ? bin.x : bin.y;
    const dOut = remaining < reserve ? remaining : reserve;
    const dIn = minInFor(dOut, bin.priceNum, c.feeBps, buyBase);
    legs.push({ bin, dIn, dOut });
    fee += dIn === 0n ? 0n : feeOf(dIn, c.feeBps);
    remaining -= dOut;
  }
  while (legs.length > 0 && legs.at(-1)!.dIn === 0n && legs.at(-1)!.dOut === 0n) legs.pop();
  if (legs.length === 0) shortfall ??= "no liquidity on this side of the price";
  else if (!shortfall && remaining > 0n) shortfall = "not enough liquidity for the whole amount";
  return {
    buyBase,
    amountIn: legs.reduce((s, l) => s + l.dIn, 0n),
    amountOut: legs.reduce((s, l) => s + l.dOut, 0n),
    fee,
    legs,
    newActive: legs.length ? legs.at(-1)!.bin.index : pool.activeIndex,
    shortfall,
  };
}

function feeOf(dIn: bigint, feeBps: bigint) {
  return (dIn * feeBps + 9_999n) / 10_000n;
}

// ------------------------------------------------------------------ client

export type BinTideProvider = ChainAccess;

export type BinTideInput = {
  /** D-54: where signed Pyth updates come from, for cover that takes Pyth prices. */
  pythUpdate?: (feedId: number) => Promise<string>;
  provider: BinTideProvider;
  network: NetworkInput;
  /** The default payer of every build; a build may name another (a wallet or an address). */
  wallet?: TxWallet;
};

/** Reads a pool and builds its transactions. Every build returns an UNSIGNED BuiltTx. */
export class BinTidePool {
  readonly scripts: PoolScripts;
  /** The pool state's address (no stake credential). */
  readonly address: string;
  /** Where the bins live: the same, plus the stake script for a staked pool (D-40). */
  readonly binAddress: string;
  private readonly builder: TxBuilder;

  constructor(
    private readonly input: BinTideInput,
    readonly deployment: Pick<PoolDeployment, "seed" | "settings"> & Partial<Pick<PoolDeployment, "refScripts" | "stake" | "epoch">>,
  ) {
    this.scripts = poolScripts(deployment.seed, deployment.settings, deployment.stake, deployment.epoch);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    // DESIGN §4.6: script payment credential, no stake credential.
    this.address = this.builder.scriptAddress({ code: this.scripts.spendCode, version: LANGUAGE_VERSION });
    const networkId = this.address.startsWith("addr_test") ? 0 : 1;
    this.binAddress = this.scripts.stakeHash
      ? serializeAddressObj(scriptAddress(this.scripts.spendHash, this.scripts.stakeHash, true), networkId)
      : this.address;
    this.rewardAddress = this.scripts.stakeHash ? serializeRewardAddress(this.scripts.stakeHash, true, networkId) : undefined;
  }

  /** The stake script's reward address, for a staked pool (D-40). */
  readonly rewardAddress: string | undefined;

  private payer(p?: Payer): Payer {
    const chosen = p ?? this.input.wallet;
    if (!chosen) throw new Error("no payer: pass a wallet or an address");
    return chosen;
  }

  get poolId() {
    return this.scripts.poolId;
  }

  // ------------------------------------------------------------- reads

  async poolState(): Promise<PoolState> {
    const [utxo] = await this.input.provider.fetchAddressUTxOs(this.address, this.poolId + POOL_NFT_NAME);
    if (!utxo) throw new Error("pool state not found on chain");
    const d = datumOf(utxo);
    return { utxo, config: decodeConfig(d.fields[0]), activeIndex: Number(int(d.fields[1])), bins: bytes(d.fields[2]) };
  }

  /** Every bin of the pool, found by its beacon. */
  async bins(config?: PoolConfig): Promise<BinState[]> {
    const c = config ?? (await this.poolState()).config;
    const utxos = await this.input.provider.fetchAddressUTxOs(this.binAddress);
    const out: BinState[] = [];
    for (const u of utxos) {
      const beacon = u.output.amount.find((a) => a.unit.startsWith(this.poolId) && a.unit.length === 56 + 6);
      if (!beacon) continue;
      const index = nameIndex(beacon.unit.slice(56), "01");
      if (index === null) continue;
      const d = datumOf(u);
      const rent = c.base.policy === "" ? c.binRent : 0n;
      const rentQ = c.quote.policy === "" ? c.binRent : 0n;
      out.push({
        utxo: u,
        index,
        priceNum: int(d.fields[1]),
        totalShares: int(d.fields[2]),
        sweptEpoch: int(d.fields[4]),
        x: amountOf(u, unitOf(c.base)) - rent,
        y: amountOf(u, unitOf(c.quote)) - rentQ,
      });
    }
    return out.sort((a, b) => a.index - b.index);
  }

  private async refUtxo(ref: OutRef): Promise<UTxO> {
    const [u] = await this.input.provider.fetchUTxOs(ref.txHash, ref.outputIndex);
    if (!u) throw new Error(`reference script ${ref.txHash}#${ref.outputIndex} not found`);
    return u;
  }

  private async refs() {
    const r = this.deployment.refScripts;
    if (!r) throw new Error("this pool has no reference scripts recorded");
    const [policy, spendRef, swap, stake] = await Promise.all([
      this.refUtxo(r.policy),
      this.refUtxo(r.spend),
      this.refUtxo(r.swap),
      r.stake ? this.refUtxo(r.stake) : Promise.resolve(undefined),
    ]);
    return { policy, spend: spendRef, swap, stake };
  }

  /** Where the pool's Settings live (cover reads its terms there). */
  get settingsRef(): SettingsRef {
    return this.deployment.settings;
  }

  private async settingsUtxo(): Promise<UTxO> {
    const u = await findSettingsUtxo(this.input.provider, this.deployment.settings);
    if (!u) throw new Error(`Settings UTxO not found at ${this.deployment.settings.address}`);
    return u;
  }

  // ------------------------------------------------------------ builds

  /**
   * Put the three scripts on chain as reference scripts, in outputs at the
   * pool address with no datum: the pool validator cannot be run without a
   * datum, so they stay there for good. Never spends the seed.
   */
  deployScripts = async (): Promise<BuiltTx> => {
    const s = this.scripts;
    const seed = this.deployment.seed;
    return this.builder.build(
      [
        output({ address: this.address, value: {}, scriptRef: { code: s.policyCode, version: LANGUAGE_VERSION }, label: "policy" }),
        output({ address: this.address, value: {}, scriptRef: { code: s.spendCode, version: LANGUAGE_VERSION }, label: "spend" }),
        output({ address: this.address, value: {}, scriptRef: { code: s.swapCode, version: LANGUAGE_VERSION }, label: "swap" }),
      ],
      {
        payer: this.payer(),
        canSelect: (u) => !(u.txHash === seed.txHash && u.outputIndex === seed.outputIndex),
      },
    );
  };

  /**
   * A staked pool's stake script as a reference script, in its own
   * transaction: with the other three it is over the 16,384-byte limit
   * (16,863 bytes, measured on devnet). Never spends the seed.
   */
  deployStakeScript = async (): Promise<BuiltTx> => {
    const s = this.scripts;
    if (!s.stakeCode) throw new Error("this pool does not stake");
    const seed = this.deployment.seed;
    return this.builder.build(
      [output({ address: this.address, value: {}, scriptRef: { code: s.stakeCode, version: LANGUAGE_VERSION }, label: "stake" })],
      {
        payer: this.payer(),
        canSelect: (u) => !(u.txHash === seed.txHash && u.outputIndex === seed.outputIndex),
      },
    );
  };

  /**
   * Create the pool: spend the seed, mint the pool NFT, lock the pool state
   * with an empty bin bitmap, and register the swap script's stake credential
   * (withdraw-0 needs it registered).
   */
  createPool = async (config: PoolConfig, activeIndex: number, lovelace = 5_000_000n, payer?: Payer): Promise<BuiltTx> => {
    const refs = await this.refs();
    const seedUtxo = (await this.input.provider.fetchUTxOs(this.deployment.seed.txHash, this.deployment.seed.outputIndex))[0];
    if (!seedUtxo) throw new Error("the seed UTxO is already spent");
    const bins = emptyBitmap(config.maxIndex - config.minIndex + 1);
    return this.builder.build(
      [
        spend.pubKey({ utxo: seedUtxo, label: "seed" }),
        mint.plutus({
          script: { reference: refs.policy },
          redeemer: { data: (tx) => R.createPool(tx.output("pool")) },
          assets: { [POOL_NFT_NAME]: 1n },
        }),
        output({
          address: this.address,
          value: { lovelace, [this.poolId + POOL_NFT_NAME]: 1n },
          datum: { type: "inline", data: poolStateData(config, activeIndex, bins, null) },
          label: "pool",
        }),
        certificate.stakeRegistration({
          stake: { type: "SCRIPT", value: this.scripts.swapHash },
          witness: { plutus: { reference: refs.swap }, redeemer: { data: mConStr0([]) } },
        }),
        // D-40: a staked pool registers its stake script too (anyone may).
        ...(this.scripts.stakeHash
          ? [
              certificate.stakeRegistration({
                stake: { type: "SCRIPT", value: this.scripts.stakeHash },
                witness: { plutus: { reference: refs.stake! }, redeemer: { data: mConStr0([]) } },
              }),
            ]
          : []),
      ],
      { payer: this.payer(payer) },
    );
  };

  /** Add the bin at `index`: its price comes from the ladder, its rent from the config. */
  addBin = async (index: number, payer?: Payer): Promise<BuiltTx> => {
    const [refs, pool, settings] = await Promise.all([this.refs(), this.poolState(), this.settingsUtxo()]);
    const c = pool.config;
    const priceNum = ladderPrice(c.basePriceNum, c.stepBps, index);
    const binValue: Record<string, bigint> = { lovelace: c.binRent, [this.poolId + beaconName(index)]: 1n };
    return this.builder.build(
      [
        spend.plutus({
          utxo: pool.utxo,
          script: { reference: refs.spend },
          redeemer: { data: (tx) => R.addBin(index, tx.output("pool"), tx.output("bin")) },
          label: "pool",
        }),
        mint.plutus({
          script: { reference: refs.policy },
          redeemer: { data: R.createBin(index) },
          assets: { [beaconName(index)]: 1n },
        }),
        referenceInput({ utxo: settings, label: "settings" }),
        output({
          address: this.address,
          value: valueOf(pool.utxo),
          datum: {
            type: "inline",
            data: poolStateData(c, pool.activeIndex, setBit(pool.bins, index - c.minIndex), refOf(pool.utxo)),
          },
          label: "pool",
        }),
        output({
          address: this.binAddress,
          value: binValue,
          datum: { type: "inline", data: binData(index, priceNum, 0n, null) },
          label: "bin",
        }),
      ],
      { payer: this.payer(payer) },
    );
  };

  /** Bin value after changing its reserves by (dx, dy). */
  private binValueAfter(bin: BinState, c: PoolConfig, dx: bigint, dy: bigint): Record<string, bigint> {
    const v = valueOf(bin.utxo);
    v[unitOf(c.base)] = (v[unitOf(c.base)] ?? 0n) + dx;
    v[unitOf(c.quote)] = (v[unitOf(c.quote)] ?? 0n) + dy;
    for (const k of Object.keys(v)) if (v[k] === 0n && k !== "lovelace") delete v[k];
    return v;
  }

  /**
   * Deposit into one bin. A one-sided deposit away from the active bin is a
   * limit order (base above the price, quote below; INVARIANTS H-5).
   */
  deposit = async (index: number, dx: bigint, dy: bigint, payer?: Payer): Promise<BuiltTx> => {
    const [refs, pool, settings] = await Promise.all([this.refs(), this.poolState(), this.settingsUtxo()]);
    const c = pool.config;
    const bin = (await this.bins(c)).find((b) => b.index === index);
    if (!bin) throw new Error(`bin ${index} does not exist; add it first`);
    const q = depositShares({
      totalShares: bin.totalShares,
      x0: bin.x,
      y0: bin.y,
      dx,
      dy,
      priceNum: bin.priceNum,
      minFirstDeposit: c.minFirstDeposit,
      lockedShares: c.lockedShares,
    });
    if (!q) throw new Error("the deposit would mint no shares (or is below the first-deposit minimum)");
    const window = await this.depositWindow(c, bin, dx);
    return this.builder.build(
      [
        ...(window ? [validity(window) as never] : []),
        spend.plutus({
          utxo: bin.utxo,
          script: { reference: refs.spend },
          redeemer: { data: (tx) => R.deposit(tx.output("bin")) },
          label: "bin",
        }),
        mint.plutus({
          script: { reference: refs.policy },
          redeemer: { data: R.shares() },
          assets: { [shareName(index)]: q.minted },
        }),
        referenceInput({ utxo: pool.utxo, label: "pool" }),
        referenceInput({ utxo: settings, label: "settings" }),
        output({
          address: this.binAddress,
          value: this.binValueAfter(bin, c, dx, dy),
          datum: { type: "inline", data: binData(index, bin.priceNum, q.newTotal, refOf(bin.utxo), bin.sweptEpoch) },
          label: "bin",
        }),
      ],
      { payer: this.payer(payer) },
    );
  };

  /**
   * The parts of deposits into several bins, for a transaction that adds
   * more (a DAO's treasury ladder, D-47): each bin spent with its own
   * `Deposit`, one mint of all the shares, the bins' continuing outputs. The
   * minted shares are returned for the caller to pay out. No staked ADA:
   * deposits of ADA into a staked bin go through `deposit`.
   */
  ladderParts = async (deposits: { index: number; dx: bigint; dy: bigint }[]): Promise<{ parts: PartEntry[]; minted: Record<string, bigint> }> => {
    const [refs, pool, settings] = await Promise.all([this.refs(), this.poolState(), this.settingsUtxo()]);
    const c = pool.config;
    const all = await this.bins(c);
    const minted: Record<string, bigint> = {};
    const parts: PartEntry[] = [referenceInput({ utxo: pool.utxo, label: "pool" }), referenceInput({ utxo: settings, label: "settings" })];
    for (const d of deposits) {
      const bin = all.find((b) => b.index === d.index);
      if (!bin) throw new Error(`bin ${d.index} does not exist; add it first`);
      if (this.scripts.stakeHash && c.base.policy === "" && d.dx > 0n) throw new Error("a ladder of ADA into a staked pool is not supported; ladder the quote asset");
      const q = depositShares({ totalShares: bin.totalShares, x0: bin.x, y0: bin.y, dx: d.dx, dy: d.dy, priceNum: bin.priceNum, minFirstDeposit: c.minFirstDeposit, lockedShares: c.lockedShares });
      if (!q) throw new Error(`the deposit into bin ${d.index} would mint no shares (or is below the first-deposit minimum)`);
      const label = `ladder${d.index}`;
      minted[shareName(d.index)] = q.minted;
      parts.push(
        spend.plutus({ utxo: bin.utxo, script: { reference: refs.spend }, redeemer: { data: (tx) => R.deposit(tx.output(label)) }, label: `${label}In` }),
        output({
          address: this.binAddress,
          value: this.binValueAfter(bin, c, d.dx, d.dy),
          datum: { type: "inline", data: binData(d.index, bin.priceNum, q.newTotal, refOf(bin.utxo), bin.sweptEpoch) },
          label,
        }),
      );
    }
    parts.push(mint.plutus({ script: { reference: refs.policy }, redeemer: { data: R.shares() }, assets: minted }));
    const units: Record<string, bigint> = {};
    for (const [name, q] of Object.entries(minted)) units[this.poolId + name] = q;
    return { parts, minted: units };
  };

  /** Burn `shares` of a bin and take the proportional reserves, rounded down. Works while paused. */
  withdraw = async (index: number, shares: bigint, payer?: Payer): Promise<BuiltTx> => {
    const [refs, pool] = await Promise.all([this.refs(), this.poolState()]);
    const c = pool.config;
    const bin = (await this.bins(c)).find((b) => b.index === index);
    if (!bin) throw new Error(`bin ${index} not found`);
    const { dx, dy } = withdrawAmounts(bin.x, bin.y, shares, bin.totalShares);
    return this.builder.build(
      [
        spend.plutus({
          utxo: bin.utxo,
          script: { reference: refs.spend },
          redeemer: { data: (tx) => R.withdraw(tx.output("bin")) },
          label: "bin",
        }),
        mint.plutus({
          script: { reference: refs.policy },
          redeemer: { data: R.shares() },
          assets: { [shareName(index)]: -shares },
        }),
        referenceInput({ utxo: pool.utxo, label: "pool" }),
        output({
          address: this.binAddress,
          value: this.binValueAfter(bin, c, -dx, -dy),
          datum: { type: "inline", data: binData(index, bin.priceNum, bin.totalShares - shares, refOf(bin.utxo), bin.sweptEpoch) },
          label: "bin",
        }),
      ],
      { payer: this.payer(payer) },
    );
  };

  /** Quote an exact-input swap against the pool as it is on chain now. */
  quote = async (buyBase: boolean, amountIn: bigint) => {
    const pool = await this.poolState();
    return { pool, quote: quoteSwap(pool, await this.bins(pool.config), buyBase, amountIn) };
  };

  /**
   * Build a swap from a quote. The pool state and every bin are spent with
   * `Swap`; the swap script runs once, as a withdrawal of 0, and checks it all.
   */
  /**
   * `recipient`: pay this value to another address in the same transaction
   * (a checkout paying a supplier exactly the swap's output); the payer keeps
   * the rest as change. The pool's validators do not see it.
   */
  buildSwap = async (
    pool: PoolState,
    quote: SwapQuote,
    payer?: Payer,
    validUntil?: number,
    recipient?: { address: string; value: Record<string, bigint> },
    /** Extra parts needing a bounded validity range starting at `validFrom` (the depth guard). */
    extra?: { parts: unknown[]; validFrom: number; maxWindowMs: number },
  ): Promise<BuiltTx> => {
    if (quote.legs.length === 0) throw new Error(quote.shortfall ?? "empty swap");
    const [refs, settings] = await Promise.all([this.refs(), this.settingsUtxo()]);
    const c = pool.config;
    const fee = protocolFeeFor(decodeSettings(settings.output.plutusData!).state, quote, c);
    const parts = [
      spend.plutus({ utxo: pool.utxo, script: { reference: refs.spend }, redeemer: { data: R.swap() }, label: "pool" }),
      ...quote.legs.map((l) =>
        spend.plutus({
          utxo: l.bin.utxo,
          script: { reference: refs.spend },
          redeemer: { data: R.swap() },
          label: `bin${l.bin.index}`,
        }),
      ),
      withdrawal.plutus({
        amount: 0n,
        script: { reference: refs.swap },
        redeemer: {
          data: (tx) =>
            R.swapRun(
              quote.buyBase,
              tx.output("pool"),
              quote.legs.map((l) => tx.output(`bin${l.bin.index}`)),
            ),
        },
      }),
      referenceInput({ utxo: settings, label: "settings" }),
      output({
        address: this.address,
        value: valueOf(pool.utxo),
        datum: { type: "inline", data: poolStateData(c, quote.newActive, pool.bins, refOf(pool.utxo)) },
        label: "pool",
      }),
      ...quote.legs.map((l) =>
        output({
          address: this.binAddress,
          value: quote.buyBase
            ? this.binValueAfter(l.bin, c, -l.dOut, l.dIn)
            : this.binValueAfter(l.bin, c, l.dIn, -l.dOut),
          datum: { type: "inline", data: binData(l.bin.index, l.bin.priceNum, l.bin.totalShares, refOf(l.bin.utxo), l.bin.sweptEpoch) },
          label: `bin${l.bin.index}`,
        }),
      ),
    ];
    // A quote's validity window: a signed swap cannot land after it.
    if (extra) {
      const until = Math.min(validUntil ?? Number.MAX_SAFE_INTEGER, extra.validFrom + extra.maxWindowMs - 1_000);
      parts.push(validity({ from: extra.validFrom, until }) as never, ...(extra.parts as never[]));
    } else if (validUntil !== undefined) parts.push(validity({ until: validUntil }) as never);
    if (recipient) parts.push(output({ address: recipient.address, value: recipient.value, label: "recipient" }) as never);
    // D-39, S-9: the protocol fee to the treasury named in Settings.
    if (fee.amount > 0n) {
      const network = this.address.startsWith("addr_test") ? 0 : 1;
      const value: Record<string, bigint> =
        fee.unit === "lovelace" ? { lovelace: fee.amount > MIN_FEE_OUTPUT ? fee.amount : MIN_FEE_OUTPUT } : { [fee.unit]: fee.amount };
      parts.push(output({ address: feeAddress(fee.to, network), value, label: "protocolFee" }) as never);
    }
    return this.builder.build(parts, { payer: this.payer(payer) });
  };

  /** The protocol fee a swap from `quote` pays, read from Settings now (D-39). */
  protocolFee = async (quote: SwapQuote): Promise<ProtocolFee> => {
    const [pool, settings] = await Promise.all([this.poolState(), this.settingsUtxo()]);
    return protocolFeeFor(decodeSettings(settings.output.plutusData!).state, quote, pool.config);
  };

  // ------------------------------------------------------------ staking (D-40)

  /**
   * D-46, K-7: in a staked pool, ADA goes into a bin only after that bin's
   * sweep for the current epoch, and the transaction expires within the
   * epoch. Returns the validity window to use, or null when the rule does not
   * apply; throws `SweepNeeded` when this epoch's sweep has not run.
   */
  private async depositWindow(c: PoolConfig, bin: BinState, dx: bigint): Promise<{ from: number; until: number } | null> {
    const clock = this.deployment.epoch;
    if (!this.scripts.stakeHash || !clock || c.base.policy !== "" || dx <= 0n) return null;
    const now = await chainTime(this.input.provider);
    const epoch = epochOf(clock, now);
    if (bin.sweptEpoch < epoch) {
      throw new SweepNeeded(`bin ${bin.index} has not been swept in epoch ${epoch} yet: build this epoch's sweep (pool.sweep) first, then deposit (D-46)`);
    }
    const epochEnd = clock.originMs + Number(epoch + 1n) * clock.lengthMs;
    const until = Math.min(now + 300_000, epochEnd - 2_000);
    if (until - now < 20_000) throw new Error("the epoch ends in under 20 s; deposit after this epoch's sweep in the next one");
    return { from: now - 60_000, until };
  }

  /** True when some bin at or above the price has not been swept this epoch (D-46). */
  sweepNeeded = async (): Promise<boolean> => {
    const clock = this.deployment.epoch;
    if (!this.scripts.stakeHash || !clock) return false;
    const pool = await this.poolState();
    if (pool.config.base.policy !== "") return false;
    const epoch = epochOf(clock, await chainTime(this.input.provider));
    return (await this.bins(pool.config)).some((b) => b.index >= pool.activeIndex && b.sweptEpoch < epoch);
  };

  /** The stake script's reward balance and delegation, for a staked pool. */
  stakeInfo = async () => {
    if (!this.rewardAddress) return null;
    try {
      const a = await this.input.provider.fetchAccountInfo(this.rewardAddress);
      return { rewardAddress: this.rewardAddress, rewards: BigInt(a.rewards ?? "0"), poolId: a.poolId ?? null, active: a.active };
    } catch {
      return { rewardAddress: this.rewardAddress, rewards: 0n, poolId: null, active: false };
    }
  };

  /** Delegate the bins' stake to `stakePool` (bech32 pool id or key hash). The operator signs. */
  delegate = async (stakePool: string, payer?: Payer): Promise<BuiltTx> => {
    const op = this.deployment.stake?.operator;
    if (!op || !this.scripts.stakeHash) throw new Error("this pool does not stake");
    const refs = await this.refs();
    return this.builder.build(
      [
        certificate.stakeDelegation({
          stake: { type: "SCRIPT", value: this.scripts.stakeHash },
          pool: stakePool,
          witness: { plutus: { reference: refs.stake! }, redeemer: { data: mConStr0([]) } },
        }),
        guard.pubKey({ keyHash: op }),
      ],
      { payer: this.payer(payer) },
    );
  };

  /**
   * Sweep the stake script's whole reward balance into the bins at or above
   * the active bin, each at least its ADA share (K-1 to K-4); the rounding
   * remainder goes to the bin with the most ADA. Anyone may build it.
   */
  sweep = async (payer?: Payer): Promise<{ built: BuiltTx; reward: bigint; gains: Record<number, bigint> }> => {
    const info = await this.stakeInfo();
    if (!info) throw new Error("this pool does not stake");
    const clock = this.deployment.epoch;
    if (!clock) throw new Error("this pool's epoch clock is not recorded (D-46)");
    const [refs, pool, now] = await Promise.all([this.refs(), this.poolState(), chainTime(this.input.provider)]);
    const c = pool.config;
    if (c.base.policy !== "") throw new Error("only a pool whose base asset is ADA sweeps rewards");
    const bins = (await this.bins(c)).filter((b) => b.index >= pool.activeIndex);
    if (bins.length === 0) throw new Error("no bins at or above the price to sweep into");
    // K-8: the stamp is the epoch of the lower bound, which is the chain's time.
    const epoch = epochOf(clock, now);
    const reward = info.rewards;
    if (reward <= 0n && !bins.some((b) => b.sweptEpoch < epoch)) throw new Error("nothing to sweep: no rewards, and every bin is already swept this epoch");
    const ada = bins.reduce((a, b) => a + b.x, 0n);
    if (reward > 0n && ada <= 0n) throw new Error("no ADA in the bins to sweep into");
    const gains: Record<number, bigint> = {};
    for (const b of bins) gains[b.index] = reward > 0n ? (reward * b.x) / ada : 0n;
    const left = reward - Object.values(gains).reduce((a, g) => a + g, 0n);
    const richest = bins.reduce((m, b) => (b.x > m.x ? b : m));
    gains[richest.index]! += left;
    const epochEnd = clock.originMs + Number(epoch + 1n) * clock.lengthMs;
    const built = await this.builder.build(
      [
        validity({ from: now, until: Math.min(now + 120_000, epochEnd - 2_000) }) as never,
        ...bins.map((b) =>
          spend.plutus({
            utxo: b.utxo,
            script: { reference: refs.spend },
            redeemer: { data: (tx) => R.sweep(tx.output(`bin${b.index}`)) },
            label: `bin${b.index}`,
          }),
        ),
        withdrawal.plutus({ amount: reward, script: { reference: refs.stake! }, redeemer: { data: mConStr0([]) } }),
        referenceInput({ utxo: pool.utxo, label: "pool" }),
        ...bins.map((b) =>
          output({
            address: this.binAddress,
            value: this.binValueAfter(b, c, gains[b.index]!, 0n),
            datum: { type: "inline", data: binData(b.index, b.priceNum, b.totalShares, refOf(b.utxo), epoch) },
            label: `bin${b.index}`,
          }),
        ),
      ],
      { payer: this.payer(payer) },
    );
    return { built, reward, gains };
  };
}

/** D-46: a deposit of ADA into a staked bin waits for this epoch's sweep. */
export class SweepNeeded extends Error {
  readonly code = "SWEEP_NEEDED";
}

/** Lovelace a protocol-fee output in ADA holds at least (its minimum ADA). */
export const MIN_FEE_OUTPUT = 1_000_000n;

export type ProtocolFee = { bps: bigint; amount: bigint; unit: string; to: FeeCredential };

/** The protocol fee for a swap (S-9): ceil(paid in * min(rate, 100) / 10000) of the input asset. */
export function protocolFeeFor(
  settings: { protocolFeeBps: bigint; feeTo: FeeCredential },
  quote: Pick<SwapQuote, "buyBase" | "legs">,
  c: PoolConfig,
): ProtocolFee {
  const bps = settings.protocolFeeBps < 0n ? 0n : settings.protocolFeeBps > 100n ? 100n : settings.protocolFeeBps;
  const paidIn = quote.legs.reduce((a, l) => a + l.dIn, 0n);
  const unit = unitOf(quote.buyBase ? c.quote : c.base);
  return { bps, amount: bps === 0n ? 0n : (paidIn * bps + 9_999n) / 10_000n, unit, to: settings.feeTo };
}

/** The enterprise address of a fee credential. */
export function feeAddress(to: FeeCredential, networkId: 0 | 1): string {
  return serializeAddressObj(to.kind === "key" ? pubKeyAddress(to.hash) : scriptAddress(to.hash), networkId);
}
