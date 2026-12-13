// `just demo-run`: run the BinTide demo on the deployment in pools.json, with
// the wallet in MNEMONIC (the deployer, which holds the demo liquidity and the
// TESTNET FIXTURE tokens), and record every transaction hash in demo-run.json
// for docs/DEMO.md. Each step goes through the SDK's public actions or, for
// the prediction market, the demo client.
//
//   1. swap tUSD for ADA across several bins
//   2. update the pool's price observation
//   3. place a limit order (a one-sided deposit in a new bin)
//   4. publish a TESTNET FIXTURE price, buy Range Cover on part of the
//      position, and settle it (the position closes, the formula pays)
//   5. buy Range Cover on the rest, left active for the frontend to show
//   6. buy YES on the prediction market (tYES/tUSD) through the demo client
//
// Never mainnet. Range Cover is on-chain parametric cover, not insurance.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { type BuiltTx } from "@meshsdk/core";

import { pythRest } from "./bintide/pyth.js";
import { publishPrice } from "./deploy-demo.js";
import { BinTide, type PoolRecord } from "./bintide/sdk.js";
import { SweepNeeded } from "./bintide/pool.js";
import { ladderPrice } from "./bintide/math.js";
import { feedKeyFromPem } from "./fixture-feed.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, waitForTx } from "./node.js";

type Step = { step: string; txHash: string; detail: string };

async function main() {
  const loaded = loadEnv();
  if (!loaded.ok) {
    console.error(`Missing configuration: ${loaded.missing.join(", ")}`);
    process.exit(1);
  }
  if (loaded.env.network === "mainnet") {
    console.error("Refusing to run: BinTide runs on test networks only.");
    process.exit(1);
  }
  const keyFile = process.env.FEED_KEY_FILE ?? "feed-key.pem";
  if (!existsSync("pools.json") || !existsSync(keyFile)) {
    console.error(`Needs pools.json and ${keyFile}: run \`just deploy\` first.`);
    process.exit(1);
  }
  const { wallet, provider } = await createWalletFromEnv(loaded.env);
  const network = await resolveNetwork(loaded.env, provider);
  const address = await wallet.getChangeAddress();
  const records = JSON.parse(readFileSync("pools.json", "utf8")) as PoolRecord[];
  const token = process.env.PYTH_TOKEN?.trim();
  const sdk = new BinTide({ provider, network, pools: records, wallet, pythUpdate: token ? pythRest(token) : undefined });
  const feedKey = feedKeyFromPem(readFileSync(keyFile, "utf8"));

  // DEMO_RESUME=market: keep the steps already recorded in demo-run.json and
  // run only the prediction-market step (a run that stopped there).
  const resume = process.env.DEMO_RESUME === "market";
  // DEMO_RESUME=continue: keep what is recorded and do not swap twice.
  const keep = resume || process.env.DEMO_RESUME === "continue";
  const steps: Step[] = keep ? (JSON.parse(readFileSync("demo-run.json", "utf8")) as { steps: Step[] }).steps : [];
  const save = () =>
    writeFileSync("demo-run.json", JSON.stringify({ network: target, address, steps }, null, 2) + "\n");
  const send = async (step: string, built: BuiltTx, detail: string) => {
    await built.sign({ signers: wallet as never });
    await built.submit();
    await waitForTx(provider, built.txHash, address, 600_000);
    // The indexer can list spent wallet UTxOs for a little longer.
    if (loaded.env.provider.kind !== "yaci") await new Promise((r) => setTimeout(r, 45_000));
    steps.push({ step, txHash: built.txHash, detail });
    save();
    console.log(`  ${step}: ${built.txHash}\n    ${detail}`);
    return built.txHash;
  };
  const fmt = (n: bigint) => (Number(n) / 1e6).toString();
  const px = (n: bigint) => (Number(n) / 1e12).toString();

  const pools = await sdk.discoverPools();
  const ada = pools.find((p) => p.name === "ADA/tUSD");
  const yes = pools.find((p) => p.name === "tYES/tUSD");
  if (!ada || !yes) throw new Error("pools.json must hold the ADA/tUSD and tYES/tUSD demo pools");
  const target = loaded.env.provider.kind === "yaci" ? "devnet" : loaded.env.network;
  console.log(`Running the BinTide demo on ${target === "devnet" ? "a local devnet (INDEXER_URL is set in ../.env)" : `${target} through Demeter`} from ${address} ...`);

  if (!resume) {
  // 1. Swap: 20 tUSD for ADA, through several bins.
  if (!steps.some((x) => x.step === "swap")) {
  const swap = await sdk.quoteSwap({ pair: ada.pair, side: "buy", amount: 20_000_000n });
  if (!swap.fillable) throw new Error(`swap quote: ${swap.failure}`);
  await send(
    "swap",
    await sdk.buildSwap(swap, address),
    `paid 20 tUSD (TESTNET FIXTURE), received ${fmt(swap.amountOut)} ADA across ${swap.binsUsed} bins, fee ${fmt(swap.fee)} tUSD`,
  );
  }

  // 2. The pool's price observation, updated after the swap.
  const cover = sdk.cover(ada.poolId);
  const upd = await cover.observation.update(undefined, address);
  await send("observation update", upd.built, `time-weighted price observation, last price ${px(upd.datum.lastPrice)} tUSD per ADA`);

  // 3. Limit order: sell 5 ADA at 0.43 tUSD or more (a bin above the range).
  // D-46: ADA deposited into a staked pool counts from the next reward sweep,
  // so the pool asks for this epoch's sweep first (it moves nothing when no
  // rewards were earned yet; it only stamps the epoch).
  // A bin created now has no stamp, and a second zero-reward sweep in the same
  // epoch is refused for bins already stamped (K-8), so the demo offers its 5
  // ADA in the lowest bin above the price that this epoch's sweep already
  // stamped. A preprod epoch lasts 5 days (docs/DESIGN.md, known limit).
  const { pool: adaPool } = await sdk.contracts(ada.pair);
  const adaState = await adaPool.poolState();
  const stamped = (await adaPool.bins())
    .filter((b) => b.index >= adaState.activeIndex && b.sweptEpoch > 0n)
    .sort((x, y) => x.index - y.index)[0];
  const limitPrice = stamped ? ladderPrice(adaState.config.basePriceNum, adaState.config.stepBps, stamped.index) : (adaState.config.basePriceNum * 1075n) / 1000n;
  const limitOrder = async () => {
    const q = await sdk.quoteLimitOrder({ pair: ada.pair, side: "sell", price: limitPrice, amount: 5_000_000n });
    if (!q.fillable) throw new Error(`limit order quote: ${q.failure}`);
    try {
      return await sdk.buildLimitOrder(q, address);
    } catch (e) {
      if (!(e instanceof SweepNeeded)) throw e;
      const sweep = await (await sdk.contracts(ada.pair)).pool.sweep(address);
      await send("reward sweep", sweep.built, `epoch stamp, reward ${fmt(sweep.reward)} ADA`);
      return await sdk.buildLimitOrder(q, address);
    }
  };
  const limit = await sdk.quoteLimitOrder({ pair: ada.pair, side: "sell", price: limitPrice, amount: 5_000_000n });
  if (!limit.fillable) throw new Error(`limit order quote: ${limit.failure}`);
  let order = await limitOrder();
  if (order.step === "addBin") {
    await send("limit order: create bin", order.built, `new bin ${limit.index} on the price ladder`);
    order = await limitOrder();
  }
  await send("limit order", order.built, `5 ADA offered in bin ${limit.index} (price ${px(limit.price)} tUSD per ADA)`);

  // 4. A fresh TESTNET FIXTURE price, cover on bins 0 to 2, then settle it.
  const positionId = `${ada.poolId}:${address}`;
  const observed = (await cover.observation.fetch()).datum.lastPrice;
  const publish = (b: BuiltTx) => send("publish fixture price", b, `TESTNET FIXTURE signed price ${px(observed)} tUSD per ADA (the pool's observed price)`);
  // D-54: Pyth-priced cover needs no published price; settlement carries Pyth's update.
  if (!cover.params.pyth) await publishPrice({ provider, submit: publish, address, feedKey }, cover, observed);
  const week = 7n * 86_400_000n;
  const q1 = await sdk.quoteCover(positionId, week, 5_000_000n, { bins: [0, 1, 2], coverBps: 8_000n });
  if (!q1.fillable) throw new Error(`cover quote: ${q1.failure}`);
  await send("buy cover", await sdk.buildCoveredPosition(q1, address), `cap 5 ADA, 80% of the shortfall, 7 days, premium ${fmt(q1.premium)} ADA, bins 0 to 2`);
  const policies = (await sdk.getPosition(positionId)).cover ?? [];
  const p1 = policies.find((p) => p.state === "active");
  if (!p1) throw new Error("the policy just bought is not visible");
  const settled = await sdk.buildSettle(ada.poolId, p1.policyName, address);
  await send(
    "settle cover",
    settled.built,
    `hold value ${fmt(settled.hold)} ADA, redemption ${fmt(settled.redeem)} ADA, payout ${fmt(settled.payout)} ADA (the formula's result)`,
  );

  // 5. Cover on the bins above, left active.
  const q2 = await sdk.quoteCover(positionId, week, 5_000_000n, { bins: [3, 4, 5], coverBps: 8_000n });
  if (!q2.fillable) throw new Error(`cover quote: ${q2.failure}`);
  await send("buy cover (left active)", await sdk.buildCoveredPosition(q2, address), `cap 5 ADA, 7 days, premium ${fmt(q2.premium)} ADA, bins 3 to 5`);

  }

  // 6. The prediction market, through the demo client only.
  // The demo client lives outside this package's sources (it may import only
  // the SDK's public entry), so it is loaded at run time.
  type Market = {
    probabilityBps(): Promise<number>;
    quoteBuyYes(dollars: bigint): Promise<Awaited<ReturnType<BinTide["quoteSwap"]>>>;
    buildTrade(q: Awaited<ReturnType<BinTide["quoteSwap"]>>, address: string): Promise<BuiltTx>;
  };
  const { PredictionMarket } = (await import(new URL("../demo-client/market.ts", import.meta.url).href)) as {
    PredictionMarket: { open(sdk: BinTide, pair: unknown, question: string): Promise<Market> };
  };
  const market = await PredictionMarket.open(sdk, yes.pair, "TESTNET FIXTURE: will the demo market resolve YES?");
  const before = await market.probabilityBps();
  const buy = await market.quoteBuyYes(6_000_000n);
  if (!buy.fillable) throw new Error(`market quote: ${buy.failure}`);
  await send("prediction market: buy YES", await market.buildTrade(buy, address), `6 tUSD for ${fmt(buy.amountOut)} tYES (TESTNET FIXTUREs)`);
  // D-53: lock 5 tYES for 30 days, so the dashboard has an unlock schedule to show.
  const lockFrom = Date.now();
  await send("token unlock schedule", await sdk.buildTokenLock({ pair: yes.pair, amount: 5_000_000n, startTime: lockFrom, endTime: lockFrom + 30 * 86_400_000 }, address), "5 tYES (TESTNET FIXTURE) in the library's vesting");
  const after = await market.probabilityBps();
  steps[steps.length - 1]!.detail += `; probability ${before / 100}% -> ${after / 100}%`;
  save();

  console.log("Wrote demo-run.json.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
