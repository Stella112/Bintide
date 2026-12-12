// TESTNET FIXTURE price feed signer (decision D-28). Node only: it signs with
// node:crypto's Ed25519. The key is a test key: never a wallet key, and never
// committed. Pyth would replace this module and the PriceSource read, nothing else.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";

import { feedMessage, type PriceFeed } from "./bintide/cover.js";

export type FeedKey = { privateKey: KeyObject; publicKeyHex: string };

/** A fresh throwaway feed key (tests and devnet). */
export function generateFeedKey(): FeedKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicKeyHex: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
}

/** A feed key from a PEM (PKCS#8) private key, e.g. read from a file named in the untracked .env. */
export function feedKeyFromPem(pem: string): FeedKey {
  const privateKey = createPrivateKey(pem);
  const publicKeyHex = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { privateKey, publicKeyHex };
}

/** TESTNET FIXTURE: sign a price for `pairId` (the pool id). Prices are lovelace per unit, scaled 10^12. */
export function signFeed(key: FeedKey, pairId: string, basePrice: bigint, quotePrice: bigint, timestamp: bigint): PriceFeed {
  const msg = Buffer.from(feedMessage(pairId, basePrice, quotePrice, timestamp), "hex");
  return { pairId, basePrice, quotePrice, timestamp, signature: sign(null, msg, key.privateKey).toString("hex") };
}
