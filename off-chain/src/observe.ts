// `npx tsx src/observe.ts [--every=<minutes>]`: update the price observation
// of each pool in pools.json that has one, so checkouts and the dashboard see
// a fresh reading. Anyone may update an observation; this uses the test wallet
// in .env.local, which it reads itself and never prints. With --every it
// repeats until stopped (Ctrl-C).

import { readFileSync } from "node:fs";

import { BinTide, type PoolRecord } from "./bintide/sdk.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, waitForTx } from "./node.js";

async function main() {
  const loaded = loadEnv();
  if (!loaded.ok) throw new Error(`Missing configuration: ${loaded.missing.join(", ")}`);
  if (loaded.env.network === "mainnet") throw new Error("preprod or devnet only");
  const { wallet, provider } = await createWalletFromEnv(loaded.env);
  const network = await resolveNetwork(loaded.env, provider);
  const address = await wallet.getChangeAddress();
  const records = JSON.parse(readFileSync("pools.json", "utf8")) as PoolRecord[];
  const sdk = new BinTide({ provider, network, pools: records, wallet });
  const every = Number(process.argv.find((a) => a.startsWith("--every="))?.slice(8) ?? 0);
  for (;;) {
    for (const p of await sdk.discoverPools()) {
      let cover;
      try {
        cover = sdk.cover(p.poolId);
      } catch {
        continue; // no observation for this pool
      }
      try {
        const upd = await cover.observation.update(undefined, address);
        await upd.built.sign({ signers: wallet as never });
        await upd.built.submit();
        await waitForTx(provider, upd.built.txHash, address, 600_000);
        console.log(`${new Date().toISOString()} ${p.name}: observation updated (${upd.built.txHash})`);
      } catch (e) {
        console.error(`${p.name}: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (!every) return;
    await new Promise((r) => setTimeout(r, every * 60_000));
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
