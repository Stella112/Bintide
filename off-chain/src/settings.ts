import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import { findSettingsUtxo, type ChainAccess, type SettingsRef } from "./contract.js";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// The protocol's Settings instance, driven through @contracts-library/meshjs
// (beta). It holds one value, `ProtocolSettings { params: { pause_protocol,
// protocol_fee_bps, fee_to } }` (D-39), that BinTide's `pool_spend` and `swap`
// validators read. Changing it takes two transactions: `propose` writes
// the new value as pending, and `apply` makes it current once `applyDelay` ms
// have passed since the proposal's validity window closed. The library gives
// each transaction as Mesh `TxBuilder` parts; this module builds them, the same
// way ./bintide/pool.ts builds the pool transactions.
//
// Like ./contract.ts, this module has no Node-only dependencies.

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay. Persist it
 * (see `saveDeployment` in ./node.ts); BinTide pools are bound to it.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/** A payment credential: a key hash or a script hash. */
export type FeeCredential = { kind: "key" | "script"; hash: string };

/** The protocol's settings (D-39). */
export type ProtocolValues = {
  paused: boolean;
  /** Protocol fee on each swap's input, in bps (the validators cap it at 100). */
  protocolFeeBps: bigint;
  /** Who receives the protocol fee: the treasury. */
  feeTo: FeeCredential;
  /** Range Cover's premium weights and limits (delayed like the rest). */
  cover: CoverTerms;
};

/** The premium formula's weights (DESIGN §13) and the cover limits (lovelace). */
export type CoverTerms = {
  r0: bigint;
  kt: bigint;
  ku: bigint;
  kw: bigint;
  kd: bigint;
  kv: bigint;
  maxTotalCover: bigint;
  maxCoverPerPeriod: bigint;
};

export const DEMO_COVER_TERMS: CoverTerms = {
  r0: 100n,
  kt: 5n,
  ku: 1n,
  kw: 2n,
  kd: 1n,
  kv: 10n,
  maxTotalCover: 1_000_000_000n,
  maxCoverPerPeriod: 500_000_000n,
};

/** No protocol fee; `feeTo` is then never paid, so it is a zero key hash. */
export const NO_FEE: Omit<ProtocolValues, "paused" | "cover"> = { protocolFeeBps: 0n, feeTo: { kind: "key", hash: "00".repeat(28) } };

/** The current value and any pending proposal. */
export type SettingsState = ProtocolValues & {
  pending: (ProtocolValues & { applyAfter: number }) | null;
};

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `ProtocolSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address the BinTide validators read. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/**
 * `ProtocolSettings { params: Params { pause_protocol, protocol_fee_bps,
 * fee_to } }` as Plutus data: `Constr 0 [Constr 0 [Bool, Int, Credential]]`,
 * where `False` is `Constr 0 []`, `True` is `Constr 1 []`, a key credential
 * `Constr 0 [hash]` and a script credential `Constr 1 [hash]`. A bare boolean
 * means that pause flag with no protocol fee.
 */
export function protocolSettingsData(v: boolean | ProtocolValues): Data {
  const p: ProtocolValues = typeof v === "boolean" ? { paused: v, ...NO_FEE, cover: DEMO_COVER_TERMS } : v;
  const cred = p.feeTo.kind === "key" ? mConStr0([p.feeTo.hash]) : mConStr1([p.feeTo.hash]);
  const c = p.cover;
  const cover = mConStr0([c.r0, c.kt, c.ku, c.kw, c.kd, c.kv, c.maxTotalCover, c.maxCoverPerPeriod]);
  return mConStr0([mConStr0([p.paused ? mConStr1([]) : mConStr0([]), p.protocolFeeBps, cred, cover])]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function decodeValues(value: PlutusJson | undefined): ProtocolValues {
  const params = value?.fields?.[0];
  const [flagData, fee, cred, terms] = params?.fields ?? [];
  const t = (terms?.fields ?? []).map((f) => (f.int === undefined ? null : BigInt(f.int)));
  const flag = constrIndex(flagData);
  const credKind = constrIndex(cred);
  if (
    constrIndex(value) !== 0 ||
    constrIndex(params) !== 0 ||
    (flag !== 0 && flag !== 1) ||
    fee?.int === undefined ||
    (credKind !== 0 && credKind !== 1) ||
    typeof cred?.fields?.[0]?.bytes !== "string" ||
    t.length !== 8 ||
    t.some((x) => x === null)
  ) {
    throw new Error("Settings value is not a ProtocolSettings record");
  }
  return {
    paused: flag === 1,
    protocolFeeBps: BigInt(fee.int),
    feeTo: { kind: credKind === 0 ? "key" : "script", hash: cred.fields[0].bytes },
    cover: { r0: t[0]!, kt: t[1]!, ku: t[2]!, kw: t[3]!, kd: t[4]!, kv: t[5]!, maxTotalCover: t[6]!, maxCoverPerPeriod: t[7]! },
  };
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(datumCbor: string): {
  state: SettingsState;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const values = decodeValues(current);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? { ...decodeValues(nextValue), applyAfter: Number(nextApplyValue.int) }
      : null;
  const { applyAfter: _a, ...pendingValues } = pending ?? { applyAfter: 0 };
  return {
    state: { ...values, pending },
    datum: {
      current: protocolSettingsData(values),
      next: pending ? protocolSettingsData(pendingValues as ProtocolValues) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The payment key hash behind a change address. */
function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give the wallet the same provider object (see `ChainAccess`).
   */
  provider: ChainAccess;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts). Its slot clock turns the propose/apply
   * validity ranges into slots, and the local evaluator runs the scripts on it.
   */
  network: NetworkInput;
};

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the settings
 * NFT and locks it with `{ pause_protocol: paused }`. Returns the built, UNSIGNED
 * transaction (`await built.sign()` then `await built.submit()`) and the
 * deployment to persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & { applyDelay?: number; paused?: boolean; protocolFeeBps?: bigint; feeTo?: FeeCredential; cover?: CoverTerms },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: {
      current: protocolSettingsData({
        paused: input.paused ?? false,
        protocolFeeBps: input.protocolFeeBps ?? 0n,
        feeTo: input.feeTo ?? (input.protocolFeeBps ? { kind: "key", hash: authKeyHash } : NO_FEE.feeTo),
        cover: input.cover ?? DEMO_COVER_TERMS,
      }),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
    // A propose keeps this output's value while its datum grows to hold the
    // current and the proposed values (with a fee credential, 1_560_220
    // lovelace measured on the devnet, gate20); the library's default is
    // 1.5 ADA.
    minUtxoLovelace: 3_000_000n,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. ` +
          "Launch it first (`just settings-init`).",
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!) };
  }

  /** The current value and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes `{ pause_protocol: paused }`, valid
   * from `now` (default: the chain's). Returns the built, UNSIGNED transaction
   * and the earliest time (POSIX ms) it can be applied.
   */
  async proposePaused(
    paused: boolean,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const { pending: _p, ...current } = await this.read();
    return this.propose({ ...current, paused }, now);
  }

  /**
   * Build the transaction that proposes new settings (the pause flag, the
   * protocol fee and its treasury), valid from `now` (default: the chain's).
   * Returns the built, UNSIGNED transaction and the earliest apply time.
   */
  async propose(
    values: ProtocolValues,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs: PROPOSE_TTL_MS,
    };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: protocolSettingsData(values),
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
