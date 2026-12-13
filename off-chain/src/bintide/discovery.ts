// Discovery without a registry (D-50): every pool announces itself with one
// beacon token named by its pair, held at the `discovery` script. A reader
// asks the chain who holds that token, then re-derives each pool's scripts
// from the announced seed and the Settings instance it trusts. An
// announcement that does not match what is on chain is dropped, so anyone may
// announce and nobody has to be trusted.

import {
  applyParamsToScript, core, deserializeDatum, mConStr0, mint, resolveScriptHash, serializeData, serializePlutusScript,
  output, referenceInput, TxBuilder, type BuiltTx, type NetworkInput, type Payer, type UTxO,
} from "@meshsdk/core";

import { findValidator, LANGUAGE_VERSION, bundledBlueprint, type ChainAccess } from "../contract.js";
import { type AssetId, type OutRef } from "./pool.js";

export type Announcement = { base: AssetId; quote: AssetId; poolId: string; seed: OutRef; operator: string; refs: OutRef[] };

export function beaconScript(): { code: string; hash: string } {
  if (bundledBlueprint === null) throw new Error("No blueprint bundled: run the on-chain build, then the off-chain build.");
  const code = applyParamsToScript(findValidator(bundledBlueprint, "discovery.mint"), [], "JSON");
  return { code, hash: resolveScriptHash(code, LANGUAGE_VERSION) };
}

const asset = (a: AssetId) => mConStr0([a.policy, a.name]);

/** `blake2b_256(serialise((base, quote)))`, as the validator computes it. */
export function pairName(base: AssetId, quote: AssetId): string {
  return core.blake2b.hash(serializeData([asset(base), asset(quote)], "Mesh"), 32);
}

export function beaconAddress(networkId: 0 | 1): string {
  return serializePlutusScript({ code: beaconScript().code, version: LANGUAGE_VERSION }, undefined, networkId).address;
}

/** Announce a pool that exists on chain: its pool-state UTxO is referenced. */
export async function announcePool(
  input: { provider: ChainAccess; network: NetworkInput },
  a: Announcement,
  poolState: UTxO,
  payer: Payer,
): Promise<BuiltTx> {
  const script = beaconScript();
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const name = pairName(a.base, a.quote);
  const datum = mConStr0([asset(a.base), asset(a.quote), a.poolId, outputReferenceData(a.seed), a.operator, a.refs.map(outputReferenceData)]);
  const address = builder.scriptAddress({ code: script.code, version: LANGUAGE_VERSION });
  return builder.build(
    [
      referenceInput({ utxo: poolState, label: "pool" }),
      mint.plutus({ script: { code: script.code, version: LANGUAGE_VERSION }, redeemer: { data: mConStr0([]) }, assets: { [name]: 1n } }),
      output({ address, value: { [script.hash + name]: 1n }, datum: { type: "inline", data: datum }, label: "beacon" }),
    ],
    { payer },
  );
}

const outputReferenceData = (r: OutRef) => mConStr0([r.txHash, BigInt(r.outputIndex)]);

type Json = { constructor?: number | bigint; fields?: Json[]; list?: Json[]; bytes?: string; int?: number | bigint };

/** Every announcement for the pair, unverified; malformed ones are skipped. */
export async function announcements(provider: ChainAccess, address: string, base: AssetId, quote: AssetId): Promise<Announcement[]> {
  const unit = beaconScript().hash + pairName(base, quote);
  const utxos = await provider.fetchAddressUTxOs(address, unit);
  const out: Announcement[] = [];
  for (const u of utxos) {
    if (!u.output.plutusData) continue;
    const f = deserializeDatum<Json>(u.output.plutusData).fields ?? [];
    const [b, q, id, seed, op, refs] = f;
    const outRefs = (refs?.list ?? []).map((r) => ({ txHash: r.fields?.[0]?.bytes ?? "", outputIndex: Number(r.fields?.[1]?.int ?? -1) }));
    const txHash = seed?.fields?.[0]?.bytes, ix = seed?.fields?.[1]?.int;
    const bp = b?.fields?.[0]?.bytes, bn = b?.fields?.[1]?.bytes, qp = q?.fields?.[0]?.bytes, qn = q?.fields?.[1]?.bytes;
    if (bp === undefined || bn === undefined || qp === undefined || qn === undefined) continue;
    if (!id?.bytes || !txHash || ix === undefined || op?.bytes === undefined) continue;
    out.push({
      base: { policy: bp, name: bn },
      quote: { policy: qp, name: qn },
      poolId: id.bytes,
      seed: { txHash, outputIndex: Number(ix) },
      operator: op.bytes,
      refs: outRefs.filter((r) => r.txHash && r.outputIndex >= 0),
    });
  }
  return out;
}
