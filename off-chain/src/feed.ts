// `just feed [price]`: publish a TESTNET FIXTURE signed price for the ADA/tUSD
// pool in pools.json, at the feed key's address. `price` is tUSD per ADA
// (e.g. 0.42); without it, the pool's observed price is used. Signs with the
// key in FEED_KEY_FILE (default feed-key.pem); the wallet in MNEMONIC pays.
// Range Cover settles only at a price no older than 10 minutes, so publish one
// just before settling.

import { existsSync, readFileSync } from "node:fs";

import { type BuiltTx } from "@meshsdk/core";

import { publishPrice } from "./deploy-demo.js";
import { BinTide, type PoolRecord } from "./bintide/sdk.js";
import { feedKeyFromPem } from "./fixture-feed.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, waitForTx } from "./node.js";

async function main() {
  const loaded = loadEnv();
  if (!loaded.ok) {
    console.error(`Missing configuration: ${loaded.missing.join(", ")}`);
    process.exit(1);
  }
  const keyFile = process.env.FEED_KEY_FILE ?? "feed-key.pem";
  if (!existsSync(keyFile) || !existsSync("pools.json")) {
    console.error(`Needs ${keyFile} and pools.json: run \`just deploy\` first.`);
    process.exit(1);
  }
  const { wallet, provider } = await createWalletFromEnv(loaded.env);
  const network = await resolveNetwork(loaded.env, provider);
  const address = await wallet.getChangeAddress();
  const pools = JSON.parse(readFileSync("pools.json", "utf8")) as PoolRecord[];
  const sdk = new BinTide({ provider, network, pools, wallet });
  const record = pools.find((p) => p.cover);
  if (!record) throw new Error("no pool with Range Cover in pools.json");
  const [info] = await sdk.discoverPools();
  const cover = sdk.cover(info!.poolId);

  const arg = process.argv[2];
  let price: bigint;
  if (arg) {
    if (!/^\d+(\.\d{1,12})?$/.test(arg)) throw new Error(`price must be a decimal like 0.42, got "${arg}"`);
    const [w, f = ""] = arg.split(".");
    price = BigInt(w!) * 10n ** 12n + BigInt((f + "0".repeat(12)).slice(0, 12));
  } else {
    price = (await cover.observation.fetch()).datum.lastPrice;
  }
  const submit = async (b: BuiltTx) => {
    await b.sign();
    await b.submit();
    await waitForTx(provider, b.txHash, undefined, 600_000);
    return b.txHash;
  };
  const tx = await publishPrice({ provider, submit, address, feedKey: feedKeyFromPem(readFileSync(keyFile, "utf8")) }, cover, price);
  console.log(`TESTNET FIXTURE price ${Number(price) / 1e12} tUSD per ADA published: ${tx}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
