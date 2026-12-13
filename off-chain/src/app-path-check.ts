// Sends one small swap through a running BinTide app the way its browser page
// does: POST /build/swap, sign the returned transaction as a CIP-30 wallet
// would (a witness set), POST /submit. Uses the test wallet in .env.local,
// which this script reads itself and never prints. Preprod or devnet only.
//
//   npx tsx src/app-path-check.ts [base URL]

import { readFileSync, writeFileSync } from "node:fs";

import { createWalletFromEnv, loadEnv, waitForTx } from "./node.js";

const base = process.argv[2] ?? "https://bintide-app.vercel.app";

async function post(path: string, body: unknown) {
  const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json()) as Record<string, string>;
  if (!res.ok) throw new Error(`${path}: ${data.error}`);
  return data;
}

async function main() {
  const loaded = loadEnv();
  if (!loaded.ok) throw new Error(`Missing configuration: ${loaded.missing.join(", ")}`);
  if (loaded.env.network === "mainnet") throw new Error("preprod or devnet only");
  const { wallet, provider } = await createWalletFromEnv(loaded.env);
  const address = await wallet.getChangeAddress();
  const pools = JSON.parse(readFileSync("pools.json", "utf8")) as { name: string; pairKey?: string }[];
  const listed = (await (await fetch(base + "/pools")).json()) as { name: string; pairKey: string }[];
  const ada = listed.find((p) => p.name === "ADA/tUSD") ?? pools[0];
  const built = await post("/build/swap", { pair: ada.pairKey, side: "buy", amount: "1000000", address });
  const witness = await wallet.signTx(built.tx, true, false);
  const { txHash } = await post("/submit", { tx: built.tx, witness });
  console.log(`Submitted through ${base}: ${txHash}`);
  await waitForTx(provider, txHash, address, 600_000);
  console.log("Confirmed on chain.");
  writeFileSync("app-path-check.json", JSON.stringify({ base, network: loaded.env.network, step: "swap 1 tUSD for ADA via /build/swap and /submit", txHash, at: new Date().toISOString() }, null, 2) + "\n");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
