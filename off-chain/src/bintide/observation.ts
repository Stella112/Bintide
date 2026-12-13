// BinTide price observation (docs/DESIGN.md §11): script derivation, the
// datum, the reading an update must record, and the create / update builds.
// Framework-agnostic, like ./pool.ts. Every amount is a bigint.
//
// The observation is a pool-health signal for one pool. It is not a universal
// oracle, and nothing in this repository uses it as the sole price for a payout.

import {
  applyParamsToScript,
  builtinByteString,
  deserializeDatum,
  integer,
  mConStr0,
  mint,
  output,
  outputReference,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  validity,
  type BuiltTx,
  type PartEntry,
  type Payer,
  type Data,
  type UTxO,
} from "@meshsdk/core";

import { chainTime } from "../settings.js";
import { findValidator, LANGUAGE_VERSION } from "../contract.js";
import { bundledBlueprint } from "../blueprint.generated.js";
import { ladderPrice } from "./math.js";
import { type BinState, type BinTideInput, type BinTidePool, type OutRef, type PoolState } from "./pool.js";

/** The observation NFT's name, "O" (on-chain `observe.nft_name`). */
export const OBSERVATION_NFT_NAME = "4f";

/** The demo parameters (decisions D-20, D-21). */
export const DEMO_OBSERVATION = { kNear: 2, kFar: 10, maxWindowMs: 300_000 } as const;

export type ObservationParams = {
  /** The one-shot seed spent to create the observation. */
  seed: OutRef;
  kNear: number;
  kFar: number;
  maxWindowMs: number;
};

/** The observation datum (DESIGN §11.1). Times in POSIX ms; prices scaled by 10^12. */
export type Observation = {
  poolId: string;
  lastUpdate: bigint;
  lastPrice: bigint;
  cumulative: bigint;
  askNear: bigint;
  askFar: bigint;
  bidNear: bigint;
  bidFar: bigint;
  /** D-44: measured volatility, a moving average of the price's move per update, in bps. */
  volBps: bigint;
};

/** D-44, as `observe.vol_next` on chain: about an 8-update average of the move, in bps, rounded down. */
export function volNext(oldVol: bigint, oldPrice: bigint, newPrice: bigint): bigint {
  const diff = newPrice >= oldPrice ? newPrice - oldPrice : oldPrice - newPrice;
  const move = oldPrice > 0n ? (diff * 10_000n) / oldPrice : 0n;
  return (oldVol * 7n + move) / 8n;
}

// ---------------------------------------------------------------- script

/** The observation script for one pool. Pure. */
export function observationScript(poolId: string, p: ObservationParams): { code: string; hash: string } {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled: run the on-chain build, then the off-chain build.");
  }
  const code = applyParamsToScript(
    findValidator(bundledBlueprint, "observation.mint"),
    [
      builtinByteString(poolId),
      outputReference(p.seed.txHash, p.seed.outputIndex),
      integer(p.kNear),
      integer(p.kFar),
      integer(p.maxWindowMs),
    ],
    "JSON",
  );
  return { code, hash: resolveScriptHash(code, LANGUAGE_VERSION) };
}

// ----------------------------------------------------------------- datum

export function observationData(o: Observation): Data {
  return mConStr0([o.poolId, o.lastUpdate, o.lastPrice, o.cumulative, o.askNear, o.askFar, o.bidNear, o.bidFar, o.volBps]);
}

export function decodeObservation(u: UTxO): Observation {
  if (!u.output.plutusData) throw new Error("observation UTxO has no inline datum");
  const j = deserializeDatum(u.output.plutusData) as { fields: { int?: bigint | number; bytes?: string }[] };
  const n = (i: number) => BigInt(j.fields[i]!.int as bigint);
  return {
    poolId: j.fields[0]!.bytes as string,
    lastUpdate: n(1),
    lastPrice: n(2),
    cumulative: n(3),
    askNear: n(4),
    askFar: n(5),
    bidNear: n(6),
    bidFar: n(7),
    volBps: n(8),
  };
}

// --------------------------------------------------------------- reading

/**
 * What an observation must record at time `now` (the validity interval's lower
 * bound), given the pool state and its bins: the same rules the validator
 * applies (INVARIANTS O-1, O-3, O-4). `previous` is the observation being
 * updated, or null when creating one. Pure.
 */
export function observe(
  pool: PoolState,
  bins: BinState[],
  now: bigint,
  kNear: number,
  kFar: number,
  previous: Observation | null,
  poolId: string,
): Observation {
  const c = pool.config;
  const active = pool.activeIndex;
  let askNear = 0n, askFar = 0n, bidNear = 0n, bidFar = 0n;
  for (const b of bins) {
    const d = b.index - active;
    if (d < -kFar || d > kFar) continue;
    if (d >= 0) askFar += b.x;
    if (d >= 0 && d <= kNear) askNear += b.x;
    if (d <= 0) bidFar += b.y;
    if (d <= 0 && d >= -kNear) bidNear += b.y;
  }
  if (previous && now <= previous.lastUpdate) {
    throw new Error(`no time has passed since the last update (${previous.lastUpdate} ms)`);
  }
  const lastPrice = ladderPrice(c.basePriceNum, c.stepBps, active);
  return {
    poolId,
    lastUpdate: now,
    lastPrice,
    cumulative: previous ? previous.cumulative + previous.lastPrice * (now - previous.lastUpdate) : 0n,
    askNear,
    askFar,
    bidNear,
    bidFar,
    volBps: previous ? volNext(previous.volBps, previous.lastPrice, lastPrice) : 0n,
  };
}

/** The bins an update must reference: every existing bin within `kFar` of the active index. */
export function binsInRange(pool: PoolState, bins: BinState[], kFar: number): BinState[] {
  return bins.filter((b) => Math.abs(b.index - pool.activeIndex) <= kFar);
}

/**
 * The time-weighted average price between two observations of the same pool,
 * scaled by 10^12, rounded down. Throws when no time separates them.
 */
export function twap(a: Observation, b: Observation): bigint {
  const [early, late] = a.lastUpdate <= b.lastUpdate ? [a, b] : [b, a];
  const dt = late.lastUpdate - early.lastUpdate;
  if (dt <= 0n) throw new Error("the two observations are at the same time");
  return (late.cumulative - early.cumulative) / dt;
}

// ----------------------------------------------------------------- builds

/** A pool's price observation: reads it and builds its create and update transactions (UNSIGNED). */
export class BinTideObservation {
  readonly script: { code: string; hash: string };
  readonly address: string;
  private readonly builder: TxBuilder;

  constructor(
    private readonly input: BinTideInput,
    readonly pool: BinTidePool,
    readonly params: ObservationParams,
  ) {
    this.script = observationScript(pool.poolId, params);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    // DESIGN §11.2: script payment credential, no stake credential.
    this.address = this.builder.scriptAddress({ code: this.script.code, version: LANGUAGE_VERSION });
  }

  private payerOf(p?: Payer): Payer {
    const chosen = p ?? this.input.wallet;
    if (!chosen) throw new Error("no payer: pass a wallet or an address");
    return chosen;
  }

  get unit() {
    return this.script.hash + OBSERVATION_NFT_NAME;
  }

  async fetch(): Promise<{ utxo: UTxO; datum: Observation }> {
    const [utxo] = await this.input.provider.fetchAddressUTxOs(this.address, this.unit);
    if (!utxo) throw new Error("observation not found on chain");
    return { utxo, datum: decodeObservation(utxo) };
  }

  /** The window and the pool data a create or update reads. `now` defaults to the chain's time. */
  private async reading(now?: number) {
    const from = now ?? (await chainTime(this.input.provider));
    const pool = await this.pool.poolState();
    const bins = binsInRange(pool, await this.pool.bins(pool.config), this.params.kFar);
    // The script's upper bound is at most `until` (Mesh's `validity`), so the
    // window stays within maxWindowMs (INVARIANTS O-2).
    const until = from + this.params.maxWindowMs;
    return { from, until, pool, bins };
  }

  private refs(pool: PoolState, bins: BinState[]) {
    return [
      referenceInput({ utxo: pool.utxo, label: "pool" }),
      ...bins.map((b) => referenceInput({ utxo: b.utxo, label: `bin${b.index}` })),
    ];
  }

  /** Create the observation: spend the seed, mint the NFT, record the first reading. */
  create = async (lovelace = 3_000_000n, now?: number, payer?: Payer): Promise<{ built: BuiltTx; datum: Observation }> => {
    const seed = this.params.seed;
    const [seedUtxo] = await this.input.provider.fetchUTxOs(seed.txHash, seed.outputIndex);
    if (!seedUtxo) throw new Error("the observation seed UTxO is already spent");
    const { from, until, pool, bins } = await this.reading(now);
    const datum = observe(pool, bins, BigInt(from), this.params.kNear, this.params.kFar, null, this.pool.poolId);
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seedUtxo, label: "seed" }),
        mint.plutus({
          script: { code: this.script.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => mConStr0([BigInt(tx.output("observation"))]) },
          assets: { [OBSERVATION_NFT_NAME]: 1n },
        }),
        ...this.refs(pool, bins),
        validity({ from, until }),
        output({
          address: this.address,
          value: { lovelace, [this.unit]: 1n },
          datum: { type: "inline", data: observationData(datum) },
          label: "observation",
        }),
      ],
      { payer: this.payerOf(payer) },
    );
    return { built, datum };
  };

  /** Update the observation with the pool's current price and depth. Anyone may build it. */
  update = async (now?: number, payer?: Payer): Promise<{ built: BuiltTx; datum: Observation }> => {
    const { parts, datum } = await this.updateParts(now);
    const built = await this.builder.build(parts, { payer: this.payerOf(payer) });
    return { built, datum };
  };

  /** The parts of an update, for a transaction that adds more (the feed rebate, D-43). */
  updateParts = async (now?: number): Promise<{ parts: PartEntry[]; datum: Observation; previous: Observation }> => {
    const current = await this.fetch();
    const { from, until, pool, bins } = await this.reading(now);
    const datum = observe(pool, bins, BigInt(from), this.params.kNear, this.params.kFar, current.datum, this.pool.poolId);
    const value: Record<string, bigint> = {};
    for (const a of current.utxo.output.amount) value[a.unit] = BigInt(a.quantity);
    const parts = (
      [
        spend.plutus({
          utxo: current.utxo,
          script: { code: this.script.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => mConStr0([BigInt(tx.output("observation"))]) },
          label: "observation",
        }),
        ...this.refs(pool, bins),
        validity({ from, until }),
        output({
          address: this.address,
          value,
          datum: { type: "inline", data: observationData(datum) },
          label: "observation",
        }),
      ] as PartEntry[]
    );
    return { parts, datum, previous: current.datum };
  };
}
