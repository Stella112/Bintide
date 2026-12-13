// Pyth Pro as Range Cover's price source (D-54): fetch a signed update, read
// it the way the contract does, and attach Pyth's verification to a
// transaction. The layout follows pyth-network/pyth-lazer-cardano.

import { deserializeDatum, referenceInput, withdrawal, type IFetcher, type UTxO } from "@meshsdk/core";

import { PRICE_SCALE } from "./math.js";

/** Pyth's Cardano preprod deployment (contract_manager/src/store in pyth-crosschain, read 13 Dec 2026). */
export const PYTH_PREPROD_POLICY = "c7d51d897fdfceb7682f4a1a9ef428a027ec0582cadee158429f7e45";
/** ADA/USD in Pyth Pro's symbol list (read 13 Dec 2026). */
export const PYTH_ADA_USD = 16;

const STATE_NFT = Buffer.from("Pyth State").toString("hex");

export type PythParams = { statePolicy: string; baseFeedId: number };

/** Returns one signed "solana" format update for a feed, as hex. */
export type PythUpdateSource = (feedId: number) => Promise<string>;

/** Ask Pyth Pro's REST API, with a token that must stay on a server. */
export function pythRest(token: string, url = "https://pyth-lazer.dourolabs.app/v1/latest_price"): PythUpdateSource {
  return async (feedId) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        priceFeedIds: [feedId],
        properties: ["price", "exponent"],
        formats: ["solana"],
        channel: "fixed_rate@1000ms",
        jsonBinaryEncoding: "hex",
      }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Pyth answered ${res.status}: ${text.split(token).join("[token]").slice(0, 300)}`);
    const data = (JSON.parse(text) as { solana?: { data?: string } }).solana?.data;
    if (!data) throw new Error("Pyth returned no signed update");
    return data;
  };
}

/**
 * An ADA/USD update in the fixture feed's units, as the contract reads it:
 * lovelace per unit of ADA and of the dollar quote asset, scaled by 10^12.
 */
export function parsePythUpdate(hex: string, feedId: number): { basePrice: bigint; quotePrice: bigint; timestamp: bigint } {
  const m = Buffer.from(hex, "hex");
  if (m.subarray(0, 4).toString("hex") !== "b9011a82") throw new Error("not a Pyth solana-format update");
  const p = m.subarray(102);
  if (p.length !== m.readUInt16LE(100) || p.length !== 31) throw new Error("a Pyth update with other contents than one price and exponent");
  if (p.subarray(0, 4).toString("hex") !== "75d3c793") throw new Error("not a Pyth price payload");
  if (p[13] !== 1 || p.readUInt32LE(14) !== feedId || p[18] !== 2 || p[19] !== 0 || p[28] !== 4) throw new Error("the Pyth update is for another feed");
  const price = p.readBigInt64LE(20);
  const exponent = p.readInt16LE(29);
  if (price <= 0n || exponent > 0 || exponent < -12) throw new Error("the Pyth price is out of range");
  const usdPerAda = (price * PRICE_SCALE) / 10n ** BigInt(-exponent);
  return { basePrice: PRICE_SCALE, quotePrice: (PRICE_SCALE * PRICE_SCALE) / usdPerAda, timestamp: p.readBigUInt64LE(4) / 1000n };
}

/** The Pyth state UTxO: it carries the verification script as its reference script. */
export async function pythState(fetcher: IFetcher, statePolicy: string): Promise<{ utxo: UTxO; withdrawScript: string }> {
  const unit = statePolicy + STATE_NFT;
  const [holder] = await fetcher.fetchAssetAddresses(unit);
  const [utxo] = holder ? await fetcher.fetchAddressUTxOs(holder.address, unit) : [];
  if (!utxo?.output.plutusData) throw new Error("Pyth's state is not on this network");
  const fields = deserializeDatum<{ fields: { bytes?: string }[] }>(utxo.output.plutusData).fields;
  return { utxo, withdrawScript: fields[3]!.bytes! };
}

/** The parts that make Pyth's script verify `update` in this transaction. */
export function pythParts(state: { utxo: UTxO }, update: string) {
  return [
    referenceInput({ utxo: state.utxo, label: "pythState" }),
    withdrawal.plutus({ amount: 0n, script: { reference: state.utxo.input }, redeemer: { data: [update] } }),
  ];
}
