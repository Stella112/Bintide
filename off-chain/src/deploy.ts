// `just deploy`: deploy the BinTide demo (see ./deploy-demo.ts) and write
// pools.json (the API's pool registry), deployment.json (every address,
// policy id and transaction hash, for the README) and settings.json.
//
//   just deploy           preprod (or the CARDANO_NETWORK in ../.env), with the
//                         wallet in MNEMONIC (off-chain/.env.local, untracked)
//   just deploy --devnet  a local devnet (INDEXER_URL set), with a throwaway
//                         wallet kept in memory and funded by the faucet
//
// Never mainnet. The TESTNET FIXTURE feed key is read from FEED_KEY_FILE
// (default feed-key.pem, untracked); if the file does not exist a new key is
// generated and written there (mode 600). The key is never printed.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { MeshWallet, YaciProvider, type BuiltTx } from "@meshsdk/core";

import { deployDemo } from "./deploy-demo.js";
import { feedKeyFromPem, generateFeedKey } from "./fixture-feed.js";
import { parsePythUpdate, pythRest, PYTH_ADA_USD, PYTH_PREPROD_POLICY } from "./bintide/pyth.js";
import { createProvider, createWalletFromEnv, loadEnv, resolveNetwork, saveDeployment, waitForTx } from "./node.js";

const args = process.argv.slice(2);
const devnet = args.includes("--devnet");
const force = args.includes("--force");

/** D-54: Pyth for the ADA/tUSD cover, when PYTH_TOKEN is entitled to ADA/USD on preprod; else the TESTNET FIXTURE feed. */
async function pythSetup(network: string, devnet: boolean) {
  const token = process.env.PYTH_TOKEN?.trim();
  if (devnet || network !== "preprod" || !token) return undefined;
  try {
    const { basePrice, quotePrice } = parsePythUpdate(await pythRest(token)(PYTH_ADA_USD), PYTH_ADA_USD);
    console.log("Pyth answered: the ADA/tUSD cover takes Pyth prices.");
    return { statePolicy: PYTH_PREPROD_POLICY, baseFeedId: PYTH_ADA_USD, price: (basePrice * basePrice) / quotePrice };
  } catch (e) {
    console.log(`Pyth not used (${e instanceof Error ? e.message : e}): the cover takes the TESTNET FIXTURE feed.`);
    return undefined;
  }
}

async function main() {
  const loaded = loadEnv(undefined, !devnet);
  if (!loaded.ok) {
    console.error(`Missing configuration: ${loaded.missing.join(", ")}`);
    process.exit(1);
  }
  const env = loaded.env;
  if (env.network === "mainnet") {
    console.error("Refusing to deploy: BinTide deploys to test networks only (CARDANO_NETWORK=mainnet).");
    process.exit(1);
  }
  if (devnet && env.provider.kind !== "yaci") {
    console.error("--devnet needs a local devnet: INDEXER_URL is not set.");
    process.exit(1);
  }
  for (const f of ["pools.json", "deployment.json"]) {
    if (existsSync(f) && !force) {
      console.error(`${f} exists: a deployment is already recorded. Pass --force to replace it.`);
      process.exit(1);
    }
  }

  let wallet: MeshWallet;
  let provider;
  if (devnet) {
    provider = createProvider(env.provider) as YaciProvider;
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await wallet.init();
    const a = await wallet.getChangeAddress();
    for (const ada of ["10", "10000", "10000"]) await provider.addressTopup(a, ada);
    for (let i = 0; i < 60 && (await provider.fetchAddressUTxOs(a)).length < 3; i++) await new Promise((r) => setTimeout(r, 1000));
  } else {
    ({ wallet, provider } = await createWalletFromEnv(env));
  }
  const network = await resolveNetwork(env, provider);
  const address = await wallet.getChangeAddress();

  const keyFile = process.env.FEED_KEY_FILE ?? "feed-key.pem";
  let feedKey;
  if (existsSync(keyFile)) {
    feedKey = feedKeyFromPem(readFileSync(keyFile, "utf8"));
  } else {
    feedKey = generateFeedKey();
    writeFileSync(keyFile, feedKey.privateKey.export({ format: "pem", type: "pkcs8" }) as string, { mode: 0o600 });
    console.log(`Generated a TESTNET FIXTURE feed key in ${keyFile} (untracked; public key ${feedKey.publicKeyHex}).`);
  }

  const submit = async (b: BuiltTx) => {
    await b.sign();
    await b.submit();
    await waitForTx(provider, b.txHash, address, 600_000);
    return b.txHash;
  };
  // A local devnet (INDEXER_URL set in ../.env) wins over Demeter: say which,
  // and record it as "devnet" so its output is never mistaken for preprod.
  const local = env.provider.kind === "yaci";
  const target = local ? "devnet" : env.network;
  console.log(
    `Deploying the BinTide demo to ${local ? `a local devnet (INDEXER_URL is set in ../.env)` : `${env.network} through Demeter`} from ${address} ...`,
  );
  // D-40: STAKE_POOL_ID (bech32 or key hash) delegates the ADA/tUSD bins and
  // the cover capital; `--stake-pool=auto` takes the first pool the indexer lists.
  let stakePool = process.env.STAKE_POOL_ID || undefined;
  if (process.argv.includes("--stake-pool=auto")) {
    const listed = await (provider as unknown as { get(url: string): Promise<string[]> }).get("pools?count=1");
    stakePool = listed[0];
    if (!stakePool) throw new Error("the indexer lists no stake pool");
    console.log(`Delegating to stake pool ${stakePool}.`);
  }
  const { pools, deployment } = await deployDemo(
    { provider, network, wallet, address, submit, feedKey, graceMs: local ? 3_600_000n : 86_400_000n,
      // D-40: STAKE_POOL_ID (bech32 or key hash) delegates the ADA/tUSD bins.
      stakePool,
      pyth: await pythSetup(env.network, devnet),
      // Fees, premiums and limits change only after this delay (10 minutes on preprod).
      settingsDelayMs: local ? 0 : 600_000,
      log: (l) => console.log("  " + l) },
    target,
  );
  writeFileSync("pools.json", JSON.stringify(pools, null, 2) + "\n");
  writeFileSync("deployment.json", JSON.stringify(deployment, null, 2) + "\n");
  saveDeployment(deployment.settings.deployment);
  console.log("Wrote pools.json, deployment.json and settings.json. Start the frontend with `just frontend`.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
