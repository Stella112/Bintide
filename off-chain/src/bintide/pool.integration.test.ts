import { existsSync, readFileSync } from "node:fs";
import { inspect } from "node:util";

import { config as loadDotenv } from "dotenv";
import {
  deserializeAddress,
  mConStr0,
  mint,
  output,
  pubKeyAddress,
  serializeAddressObj,
  spend,
  MeshWallet,
  resolveNativeScriptHash,
  resolvePaymentKeyHash,
  TxBuilder,
  YaciProvider,
  type BuiltTx,
  type NativeScript,
  type UTxO,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "../node.js";
import { launchSettings, ProtocolSettings } from "../settings.js";
import { ladderPrice, maxOutFor, minInFor, shareName } from "./math.js";
import { ADA, amountOf, BinTidePool, feeAddress, quoteSwap, readEpochClock, type PoolConfig } from "./pool.js";
import { BinTideObservation, DEMO_OBSERVATION, twap } from "./observation.js";
import { BinTide, pairKey, StaleQuoteError, type PoolRecord } from "./sdk.js";
import { createApiServer } from "../api/server.js";
import { type AddressInfo } from "node:net";
import { PredictionMarket } from "../../demo-client/market.js";
import { Lender } from "../../demo-client/lender.js";
import { Launch } from "../../demo-client/launch.js";
import { TreasuryClient } from "../../demo-client/treasury.js";
import { BinTideDao, daoFromRecord } from "./dao.js";
import { EventHub } from "../api/events.js";
import { chainTime } from "../settings.js";
import { BinTideCover, DEMO_COVER } from "./cover.js";
import { generateFeedKey, signFeed } from "../fixture-feed.js";
import { deployDemo, depositSwept } from "../deploy-demo.js";
import { core, deserializeDatum } from "@meshsdk/core";

// Devnet end-to-end test (INVARIANTS E-1): create a pool, add bins, deposit
// (including one-sided limit orders), swap across three bins, and withdraw a
// position that earned fees. Every swap amount is checked against values
// computed independently with Python integers. Gated like the scaffold's
// integration test: runs only with a devnet (INDEXER_URL) and a blueprint.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// Under CARDANO_INIT_REQUIRE_DEVNET (the gate runs), a live devnet without a
// blueprint is a failure, not a skip.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("BinTide pool on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (ok(v)) return v;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

/**
 * Fund an address from the devnet faucet. The Yaci faucet sometimes answers
 * "Topup failed" (HTTP 500) under load, with nothing in its log (it failed the
 * phase 4 and phase 5 gates in setup, before any BinTide transaction), and at
 * the phase 6 gate one top-up never answered at all, hanging a test until its
 * 900 s timeout. So each attempt has a deadline, and a refused or unanswered
 * top-up is retried. Only the funding is retried: no test assertion.
 */
const TOPUP_DEADLINE_MS = 90_000;

/**
 * Seconds to wait for faucet funds to show in the indexer. Yaci Store can log
 * "not at the tip after 60s" at start-up and catch up later; at the phase 7
 * and 8 gates and in this session's reruns, a test's first funding wait (60 s)
 * ran out while it caught up, before any BinTide transaction. Only this wait
 * is longer: no test assertion changes.
 */
const FUNDING_WAIT_S = 300;

async function topup(provider: YaciProvider, address: string, ada: string, tries = 6): Promise<void> {
  for (let i = 1; ; i++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        provider.addressTopup(address, ada),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Topup unanswered")), TOPUP_DEADLINE_MS);
        }),
      ]);
      return;
    } catch (e) {
      if (i >= tries || !/Topup (failed|unanswered)/.test(JSON.stringify(e) + String(e))) throw e;
      await wait(5_000);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A funded wallet, a Settings instance, tUSD and a pool with its reference scripts deployed. */
async function setup(opts: { protocolFeeBps?: bigint; treasuryKey?: string; stake?: boolean } = {}) {
  const provider = new YaciProvider(indexerUrl, adminUrl);
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await topup(provider, address, "10");
  await topup(provider, address, "10000");
  await topup(provider, address, "10000");
  await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3, FUNDING_WAIT_S);

  const network = await resolveNetwork(
    { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
    provider,
  );
  const submit = async (built: BuiltTx) => {
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    return built.txHash;
  };

  // Settings, unpaused.
  const launch = await launchSettings({
    provider,
    wallet,
    network,
    applyDelay: 0,
    ...(opts.protocolFeeBps ? { protocolFeeBps: opts.protocolFeeBps, feeTo: { kind: "key" as const, hash: opts.treasuryKey! } } : {}),
  });
  await submit(launch.built);
  const settings = new ProtocolSettings({ provider, wallet, network, deployment: launch.deployment });

  // tUSD: TESTNET FIXTURE, a token minted by a key-signed native script.
  const tusdScript: NativeScript = { type: "sig", keyHash: resolvePaymentKeyHash(address) };
  const tusdPolicy = resolveNativeScriptHash(tusdScript);
  const tusdName = Buffer.from("tUSD").toString("hex");
  const tusd = tusdPolicy + tusdName;
  const builder = new TxBuilder({ network, provider });
  await submit(
    await builder.build([mint.native({ script: tusdScript, assets: { [tusdName]: 1_000_000_000_000n } })], {
      payer: wallet,
    }),
  );

  // The pool. The seed is any wallet UTxO; the scripts are derived from it.
  const seedUtxo = (await provider.fetchAddressUTxOs(address)).find((u) => amountOf(u, "lovelace") > 1_000_000_000n)!;
  const seed = { txHash: seedUtxo.input.txHash, outputIndex: seedUtxo.input.outputIndex };
  const stake = opts.stake ? { operator: resolvePaymentKeyHash(address) } : undefined;
  // D-46: a staked pool's bins know the chain's epochs.
  const epoch = stake ? await readEpochClock(provider) : undefined;
  const draft = new BinTidePool({ provider, network, wallet }, { seed, settings: settings.ref, stake, epoch });
  const deployHash = await submit(await draft.deployScripts());
  const stakeHashTx = stake ? await submit(await draft.deployStakeScript()) : undefined;
  const deployed = [...(await provider.fetchUTxOs(deployHash)), ...(stakeHashTx ? await provider.fetchUTxOs(stakeHashTx) : [])];
  const byHash = (h: string) => {
    const u = deployed.find((o: UTxO) => o.output.scriptHash === h);
    if (!u) throw new Error(`reference script ${h} not in deploy tx`);
    return { txHash: u.input.txHash, outputIndex: u.input.outputIndex };
  };
  const s = draft.scripts;
  const pool = new BinTidePool(
    { provider, network, wallet },
    {
      seed,
      settings: settings.ref,
      refScripts: {
        policy: byHash(s.poolId),
        spend: byHash(s.spendHash),
        swap: byHash(s.swapHash),
        ...(s.stakeHash ? { stake: byHash(s.stakeHash) } : {}),
      },
      stake,
      epoch,
    },
  );
  return { provider, network, wallet, address, submit, pool, settings, tusd, tusdPolicy, tusdName };

}

/** The bin cap the demo pools use, set from e2e_measure_bin_cap. */
const DEMO_MAX_BINS = 20;

(canRun ? describe : describe.skip)("BinTide pool on a Yaci devnet", () => {
  it("e2e_pool_lifecycle: creates a pool, swaps across three bins and withdraws with fees", async () => {
    const { provider, address, submit, pool, tusd, tusdPolicy, tusdName } = await setup();
    const config: PoolConfig = {
      base: ADA,
      quote: { policy: tusdPolicy, name: tusdName },
      basePriceNum: 400_000_000_000n,
      stepBps: 50n,
      feeBps: 30n,
      minIndex: -200,
      maxIndex: 200,
      minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
      lockedShares: 1_000n,
      maxBinsPerSwap: DEMO_MAX_BINS,
      binRent: 2_000_000n,
    };
    await submit(await pool.createPool(config, 0));
    for (const i of [-1, 0, 1, 2]) await submit(await pool.addBin(i));
    const created = await pool.bins();
    expect(created.map((b) => [b.index, b.priceNum])).toEqual(
      [-1, 0, 1, 2].map((i) => [i, ladderPrice(config.basePriceNum, config.stepBps, i)]),
    );

    // Liquidity: 10 ADA in bins 0, 1, 2 (above or at the price: limit orders
    // to sell ADA), 4 tUSD in bin -1 (below: a limit order to buy ADA).
    for (const i of [0, 1, 2]) await submit(await pool.deposit(i, 10_000_000n, 0n));
    await submit(await pool.deposit(-1, 0n, 4_000_000n));

    // BuyBase paying 10 tUSD: drains bin 0 (4_012_037) and bin 1 (4_032_097),
    // then 1_955_866 tUSD buys base in bin 2.
    const { pool: state, quote } = await pool.quote(true, 10_000_000n);
    expect(quote.legs.map((l) => l.bin.index)).toEqual([0, 1, 2]);
    expect(quote.legs[0]!.dIn).toBe(4_012_037n);
    expect(quote.legs[1]!.dIn).toBe(4_032_097n);
    const p2 = ladderPrice(config.basePriceNum, config.stepBps, 2);
    expect(quote.legs[2]!.dIn).toBe(minInFor(quote.legs[2]!.dOut, p2, config.feeBps, true));
    expect(quote.legs[2]!.dIn <= 1_955_866n).toBe(true);
    expect(quote.newActive).toBe(2);
    const swap = await pool.buildSwap(state, quote);
    console.log(
      `[measure] swap over 3 bins: size=${swap.tx.length / 2} bytes, mem=${swap.exUnits.mem}, steps=${swap.exUnits.steps}, fee=${swap.fee}`,
    );
    await submit(swap);

    const after = await pool.poolState();
    expect(after.activeIndex).toBe(2);
    const bins = new Map((await pool.bins(config)).map((b) => [b.index, b]));
    expect(bins.get(0)!.x).toBe(0n);
    expect(bins.get(0)!.y).toBe(4_012_037n);
    expect(bins.get(1)!.y).toBe(4_032_097n);
    expect(bins.get(2)!.x).toBe(10_000_000n - quote.legs[2]!.dOut);

    // Withdraw everything minted from bin 0: the provider's 10 ADA became
    // 4_012_037 tUSD, fee included. Locked shares stay in the bin.
    const minted = 10_000_000n * 400_000_000_000n / 1_000_000_000_000n - config.lockedShares;
    const held = (await provider.fetchAddressUTxOs(address)).reduce(
      (s, u) => s + amountOf(u, pool.poolId + shareName(0)),
      0n,
    );
    expect(held).toBe(minted);
    const before = (await provider.fetchAddressUTxOs(address)).reduce((s, u) => s + amountOf(u, tusd), 0n);
    await submit(await pool.withdraw(0, minted));
    const gained = (await provider.fetchAddressUTxOs(address)).reduce((s, u) => s + amountOf(u, tusd), 0n) - before;
    // floor(4_012_037 * 3_999_000 / 4_000_000) = 4_011_033
    expect(gained).toBe(4_011_033n);
    // 4_011_033 tUSD for 10 ADA at 0.4 is more than the 4_000_000 the ADA
    // was worth at the bin price: the fee earned, less the locked share.
    expect(gained > 4_000_000n * 3_999_000n / 4_000_000n).toBe(true);
  }, 900_000);

  // INVARIANTS E-3 (e2e_measure_bin_cap): how many bins one swap can cross.
  // Builds (does not submit) swaps over 1..N bins and records size and
  // execution units against the preprod limits read in docs/VERIFIED.md.
  it("e2e_measure_bin_cap: the largest swap that fits the transaction limits", async () => {
    const { provider, submit, pool, tusdPolicy, tusdName } = await setup();
    const N = Number(process.env.BINTIDE_MEASURE_BINS ?? "24");
    const config: PoolConfig = {
      base: ADA,
      quote: { policy: tusdPolicy, name: tusdName },
      basePriceNum: 400_000_000_000n,
      stepBps: 50n,
      feeBps: 30n,
      minIndex: -200,
      maxIndex: 200,
      minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
      lockedShares: 1_000n,
      // Not a cap for this measurement: the real cap is set from its result.
      maxBinsPerSwap: 200,
      binRent: 2_000_000n,
    };
    await submit(await pool.createPool(config, 0));
    for (let i = 0; i < N; i++) {
      await submit(await pool.addBin(i));
      await submit(await pool.deposit(i, 3_000_000n, 0n));
    }
    const pp = await provider.fetchProtocolParameters();
    console.log(
      `[measure] devnet limits: maxTxSize=${pp.maxTxSize} maxTxExMem=${pp.maxTxExMem} maxTxExSteps=${pp.maxTxExSteps}`,
    );
    const state = await pool.poolState();
    const bins = await pool.bins(config);
    // Preprod limits (docs/VERIFIED.md, from Koios): 16384 bytes, 17.5M mem, 10G steps.
    const fits = (size: number, mem: bigint, steps: bigint) =>
      size <= 16_384 && mem <= 17_500_000n && steps <= 10_000_000_000n;
    let largest = 0;
    for (let k = 1; k <= N; k++) {
      // Drain k-1 bins and buy 1 ADA in the k-th.
      let amount = 0n;
      for (const b of bins.slice(0, k - 1)) amount += minInFor(b.x, b.priceNum, config.feeBps, true);
      amount += minInFor(1_000_000n, bins[k - 1]!.priceNum, config.feeBps, true);
      const quote = quoteSwap(state, bins, true, amount);
      expect(quote.legs.length).toBe(k);
      try {
        const built = await pool.buildSwap(state, quote);
        const size = built.tx.length / 2;
        const ok = fits(size, built.exUnits.mem, built.exUnits.steps);
        console.log(
          `[measure] bins=${k} size=${size} mem=${built.exUnits.mem} steps=${built.exUnits.steps} fee=${built.fee} fitsPreprod=${ok}`,
        );
        if (!ok) break;
        largest = k;
      } catch (e) {
        console.log(`[measure] bins=${k} build failed: ${(e as Error).message.split("\n")[0]}`);
        break;
      }
    }
    console.log(`[measure] largest swap that fits the limits: ${largest} bins`);
    // The demo pools use max_bins_per_swap = DEMO_MAX_BINS (docs/DECISIONS.md D-17).
    expect(largest).toBeGreaterThanOrEqual(DEMO_MAX_BINS);

    // DECISIONS D-4: the ladder price is computed only when a bin is created.
    // Its cost at the two ends of the index range:
    for (const i of [config.maxIndex, config.minIndex]) {
      const built = await pool.addBin(i);
      console.log(`[measure] add bin ${i}: size=${built.tx.length / 2} mem=${built.exUnits.mem} steps=${built.exUnits.steps}`);
      expect(fits(built.tx.length / 2, built.exUnits.mem, built.exUnits.steps)).toBe(true);
    }
  }, 1_800_000);

  // INVARIANTS E-4 / DECISIONS D-7: a pause blocks swaps, deposits and new
  // bins; it never blocks a withdrawal.
  it("e2e_pause_semantics: pause blocks swaps and deposits, never withdrawals", async () => {
    const { provider, address, submit, pool, settings, tusdPolicy, tusdName } = await setup();
    const config: PoolConfig = {
      base: ADA,
      quote: { policy: tusdPolicy, name: tusdName },
      basePriceNum: 400_000_000_000n,
      stepBps: 50n,
      feeBps: 30n,
      minIndex: -200,
      maxIndex: 200,
      minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
      lockedShares: 1_000n,
      maxBinsPerSwap: DEMO_MAX_BINS,
      binRent: 2_000_000n,
    };
    await submit(await pool.createPool(config, 0));
    await submit(await pool.addBin(0));
    await submit(await pool.deposit(0, 10_000_000n, 0n));

    const proposal = await settings.proposePaused(true);
    await submit(proposal.built);
    await waitUntil(provider, proposal.applyAfter);
    await submit(await settings.apply());
    expect((await settings.read()).paused).toBe(true);

    // Each build runs the scripts, so a rejected one throws.
    await expect(pool.deposit(0, 5_000_000n, 0n)).rejects.toThrow();
    await expect(pool.addBin(1)).rejects.toThrow();
    const { pool: state, quote } = await pool.quote(true, 1_000_000n);
    await expect(pool.buildSwap(state, quote)).rejects.toThrow();

    const shares = 10_000_000n * 400_000_000_000n / 1_000_000_000_000n - config.lockedShares;
    const before = (await provider.fetchAddressUTxOs(address)).reduce((s, u) => s + amountOf(u, "lovelace"), 0n);
    const withdraw = await pool.withdraw(0, shares);
    await submit(withdraw);
    const after = (await provider.fetchAddressUTxOs(address)).reduce((s, u) => s + amountOf(u, "lovelace"), 0n);
    // floor(10_000_000 * 3_999_000 / 4_000_000) = 9_997_500 lovelace, less the fee.
    expect(after - before).toBe(9_997_500n - withdraw.fee);
  }, 900_000);

  // Phase 3 gate (INVARIANTS H-1 to H-5, E-1): two providers share a limit
  // order above the price, a third limit order sits below it, a buy fills the
  // shared bin in part, a sell crosses it back and fills the order below, and
  // every provider withdraws their proportional share with the fees earned.
  // Expected amounts were computed independently with Python integers.
  it("e2e_shared_bin_limit_orders: two providers, fills both ways, fees paid pro rata", async () => {
    const { provider, network, address, submit, pool, tusd, tusdPolicy, tusdName } = await setup();
    const config: PoolConfig = {
      base: ADA,
      quote: { policy: tusdPolicy, name: tusdName },
      basePriceNum: 400_000_000_000n,
      stepBps: 50n,
      feeBps: 30n,
      minIndex: -200,
      maxIndex: 200,
      minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
      lockedShares: 1_000n,
      maxBinsPerSwap: DEMO_MAX_BINS,
      binRent: 2_000_000n,
    };
    // A second provider, B, with its own wallet.
    const words = MeshWallet.brew() as string[];
    const walletB = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await walletB.init();
    const addressB = await walletB.getChangeAddress();
    await topup(provider, addressB, "10");
    await topup(provider, addressB, "1000");
    await poll(() => provider.fetchAddressUTxOs(addressB), (u) => u.length >= 2);
    const poolB = new BinTidePool({ provider, network, wallet: walletB }, pool.deployment);
    const submitB = async (built: BuiltTx) => {
      await built.sign();
      await built.submit();
      await waitForTx(provider, built.txHash, addressB);
    };
    const bin = async (i: number) => (await pool.bins(config)).find((b) => b.index === i)!;
    const sharesOf = async (addr: string, i: number) =>
      (await provider.fetchAddressUTxOs(addr)).reduce((s, u) => s + amountOf(u, pool.poolId + shareName(i)), 0n);

    await submit(await pool.createPool(config, 0));
    for (const i of [-1, 0, 1]) await submit(await pool.addBin(i));

    // Limit order to sell ADA at 0.402, shared by A (10 ADA, first) and B (5 ADA).
    await submit(await pool.deposit(1, 10_000_000n, 0n));
    await submitB(await poolB.deposit(1, 5_000_000n, 0n));
    // Limit order to buy ADA at 0.398009950248: A, 4 tUSD.
    await submit(await pool.deposit(-1, 0n, 4_000_000n));
    expect(await sharesOf(address, 1)).toBe(4_019_000n); // 4_020_000 less 1_000 locked
    expect(await sharesOf(addressB, 1)).toBe(2_010_000n);
    expect((await bin(1)).totalShares).toBe(6_030_000n);
    expect(await sharesOf(address, -1)).toBe(3_999_000n);

    // A wrong-side deposit is rejected by the validator when built (H-5).
    await expect(pool.deposit(1, 0n, 1_000_000n)).rejects.toThrow();

    // Buy with 3 tUSD: steps over empty bin 0, fills bin 1 in part.
    const buy = await pool.quote(true, 3_000_000n);
    expect(buy.quote.legs.map((l) => [l.bin.index, l.dIn, l.dOut])).toEqual([
      [0, 0n, 0n],
      [1, 3_000_000n, 7_440_298n],
    ]);
    await submit(await pool.buildSwap(buy.pool, buy.quote));
    expect((await pool.poolState()).activeIndex).toBe(1);
    expect([(await bin(1)).x, (await bin(1)).y]).toEqual([7_559_702n, 3_000_000n]);

    // Sell 10 ADA: buys back all 3 tUSD in bin 1, steps over bin 0, fills
    // the order below in part.
    const sell = await pool.quote(false, 10_000_000n);
    expect(sell.quote.legs.map((l) => [l.bin.index, l.dIn, l.dOut])).toEqual([
      [1, 7_485_143n, 3_000_000n],
      [0, 0n, 0n],
      [-1, 2_514_857n, 997_935n],
    ]);
    await submit(await pool.buildSwap(sell.pool, sell.quote));
    expect((await pool.poolState()).activeIndex).toBe(-1);
    expect([(await bin(1)).x, (await bin(1)).y]).toEqual([15_044_845n, 0n]);

    // Withdrawals, rounded down, with the fees from both trades.
    await submit(await pool.withdraw(1, 4_019_000n));
    expect((await bin(1)).x).toBe(15_044_845n - 10_027_401n); // A: 10 ADA in, 10.027401 out
    await submitB(await poolB.withdraw(1, 2_010_000n));
    expect((await bin(1)).x).toBe(2_495n); // B: 5 ADA in, 5.014949 out
    expect((await bin(1)).totalShares).toBe(1_000n); // only the locked shares remain
    await submit(await pool.withdraw(-1, 3_999_000n));
    expect([(await bin(-1)).x, (await bin(-1)).y]).toEqual([2_514_857n - 2_514_228n, 3_002_065n - 3_001_314n]);
    // Nothing is left to withdraw: the locked shares were never minted (H-3).
    expect(await sharesOf(address, 1)).toBe(0n);
    expect(await sharesOf(addressB, 1)).toBe(0n);
  }, 900_000);

  // INVARIANTS E-6 (e2e_observation_updates): create the observation, swap to
  // move the price, update it twice; each cumulative value is computed here
  // from the recorded times and the ladder prices, not by the SDK.
  it("e2e_observation_updates: creates the price observation and updates it after a swap", async () => {
    const { provider, network, wallet, address, submit, pool, tusdPolicy, tusdName } = await setup();
    const config: PoolConfig = {
      base: ADA,
      quote: { policy: tusdPolicy, name: tusdName },
      basePriceNum: 400_000_000_000n,
      stepBps: 50n,
      feeBps: 30n,
      minIndex: -200,
      maxIndex: 200,
      minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
      lockedShares: 1_000n,
      maxBinsPerSwap: DEMO_MAX_BINS,
      binRent: 2_000_000n,
    };
    await submit(await pool.createPool(config, 0));
    for (const i of [-1, 0, 1, 2]) await submit(await pool.addBin(i));
    for (const i of [0, 1, 2]) await submit(await pool.deposit(i, 10_000_000n, 0n));
    await submit(await pool.deposit(-1, 0n, 4_000_000n));

    const seedUtxo = (await provider.fetchAddressUTxOs(address)).find((u) => amountOf(u, "lovelace") > 1_000_000_000n)!;
    const obs = new BinTideObservation({ provider, network, wallet }, pool, {
      seed: { txHash: seedUtxo.input.txHash, outputIndex: seedUtxo.input.outputIndex },
      ...DEMO_OBSERVATION,
    });
    const log = (what: string, b: BuiltTx) =>
      console.log(`[measure] ${what}: size=${b.tx.length / 2} bytes, mem=${b.exUnits.mem}, steps=${b.exUnits.steps}, fee=${b.fee}`);

    // Create, at price index 0: 30 ADA within 2 bins above, 4 tUSD 1 bin below.
    const created = await obs.create();
    log("observation create (4 bins referenced)", created.built);
    await submit(created.built);
    const o0 = (await obs.fetch()).datum;
    expect(o0).toEqual(created.datum);
    const p0 = ladderPrice(config.basePriceNum, config.stepBps, 0);
    expect(o0).toMatchObject({
      poolId: pool.poolId,
      lastPrice: p0,
      cumulative: 0n,
      askNear: 30_000_000n,
      askFar: 30_000_000n,
      bidNear: 4_000_000n,
      bidFar: 4_000_000n,
    });

    // Swap 10 tUSD for ADA: the price moves to bin 2 (as in e2e_pool_lifecycle).
    const { pool: state, quote } = await pool.quote(true, 10_000_000n);
    expect(quote.newActive).toBe(2);
    await submit(await pool.buildSwap(state, quote));

    // First update, at the new price.
    const u1 = await obs.update();
    log("observation update (4 bins referenced)", u1.built);
    await submit(u1.built);
    const o1 = (await obs.fetch()).datum;
    expect(o1).toEqual(u1.datum);
    const p2 = ladderPrice(config.basePriceNum, config.stepBps, 2);
    expect(o1.lastUpdate > o0.lastUpdate).toBe(true);
    expect(o1.lastPrice).toBe(p2);
    expect(o1.cumulative).toBe(p0 * (o1.lastUpdate - o0.lastUpdate));
    // Bin 2 is active: its remaining ADA above; bins 0..2 hold the tUSD paid in,
    // within 2 bins below; bin -1's 4 tUSD is 3 below, so only in the far depth.
    const leg2 = quote.legs[2]!;
    expect(o1.askNear).toBe(10_000_000n - leg2.dOut);
    expect(o1.askFar).toBe(10_000_000n - leg2.dOut);
    expect(o1.bidNear).toBe(4_012_037n + 4_032_097n + leg2.dIn);
    expect(o1.bidFar).toBe(4_012_037n + 4_032_097n + leg2.dIn + 4_000_000n);

    // Fill the depth range: bins 3..12 above and -8..-2 below, so the next
    // update references all 21 bins within k_far = 10 of the active bin 2:
    // the most an update can reference (DESIGN §11.5).
    for (const i of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, -2, -3, -4, -5, -6, -7, -8]) await submit(await pool.addBin(i));
    await submit(await pool.addBin(13)); // beyond k_far: never referenced
    await submit(await pool.deposit(13, 5_000_000n, 0n));

    // Second update, at the same price.
    const u2 = await obs.update();
    log("observation update (21 bins referenced)", u2.built);
    await submit(u2.built);
    const o2 = (await obs.fetch()).datum;
    expect(o2).toEqual(u2.datum);
    expect(o2.lastPrice).toBe(p2);
    expect(o2.cumulative).toBe(p0 * (o1.lastUpdate - o0.lastUpdate) + p2 * (o2.lastUpdate - o1.lastUpdate));
    expect(o2.askFar).toBe(o1.askFar);
    expect(o2.bidFar).toBe(o1.bidFar);

    // The time-weighted price from the first observation to the last.
    const expected = (p0 * (o1.lastUpdate - o0.lastUpdate) + p2 * (o2.lastUpdate - o1.lastUpdate)) / (o2.lastUpdate - o0.lastUpdate);
    expect(twap(o0, o2)).toBe(expected);
  }, 1_500_000);

  // INVARIANTS E-7 (e2e_competing_swaps_rebuild): two swaps quoted on the same
  // state. Exactly one of the two transactions built from it lands; the SDK
  // sees the other's state is stale and rebuilds it against the new state.
  it("e2e_competing_swaps_rebuild: one stale swap is rejected, the SDK rebuilds it", async () => {
    const { provider, network, wallet, address, submit, pool, settings, tusdPolicy, tusdName } = await setup();
    const config: PoolConfig = {
      base: ADA,
      quote: { policy: tusdPolicy, name: tusdName },
      basePriceNum: 400_000_000_000n,
      stepBps: 50n,
      feeBps: 30n,
      minIndex: -200,
      maxIndex: 200,
      minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
      lockedShares: 1_000n,
      maxBinsPerSwap: DEMO_MAX_BINS,
      binRent: 2_000_000n,
    };
    await submit(await pool.createPool(config, 0));
    for (const i of [-1, 0]) await submit(await pool.addBin(i));
    await submit(await pool.deposit(0, 10_000_000n, 0n));
    await submit(await pool.deposit(-1, 0n, 4_000_000n));

    const record: PoolRecord = { name: "ADA/tUSD", seed: pool.deployment.seed, settings: settings.ref, refScripts: pool.deployment.refScripts! };
    const pair = { base: ADA, quote: config.quote };
    const words = MeshWallet.brew() as string[];
    const walletB = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await walletB.init();
    const addressB = await walletB.getChangeAddress();
    await topup(provider, addressB, "1000");
    await poll(() => provider.fetchAddressUTxOs(addressB), (u) => u.length >= 1);
    const sdkA = new BinTide({ provider, network, pools: [record], wallet });
    const sdkB = new BinTide({ provider, network, pools: [record], wallet: walletB });

    // A and B each sell 1 ADA, quoted on the same state: both fill bin -1 at
    // the same fixed price, so both quote the same output.
    const request = { pair, side: "sell" as const, amount: 1_000_000n, slippageBps: 50 };
    const qA = await sdkA.quoteSwap(request);
    const qB = await sdkB.quoteSwap(request);
    expect(qA.dependsOn).toEqual(qB.dependsOn);
    expect(qA.amountOut).toBe(qB.amountOut);
    const p = ladderPrice(config.basePriceNum, config.stepBps, -1);
    expect(qB.amountOut).toBe(maxOutFor(1_000_000n, p, config.feeBps, false));

    // Both transactions are built before either is submitted.
    const txA = await sdkA.buildSwap(qA, wallet);
    const txB = await sdkB.buildSwap(qB, walletB);
    await submit(txA);

    // B's transaction spends the pool state A just spent: the ledger refuses it.
    await txB.sign({ signers: walletB as never });
    await expect(txB.submit()).rejects.toThrow();
    // Building from the stale quote is refused before it reaches the chain.
    await expect(sdkB.buildSwap(qB, walletB)).rejects.toBeInstanceOf(StaleQuoteError);

    // The recovery path: quote again, check the slippage bound, rebuild, submit.
    const tusdOf = async (a: string) => (await provider.fetchAddressUTxOs(a)).reduce((s, u) => s + amountOf(u, config.quote.policy + config.quote.name), 0n);
    const result = await sdkB.executeSwap(qB, walletB);
    await waitForTx(provider, result.txHash, addressB);
    expect(result.rebuilt).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.quote.dependsOn[0]).not.toEqual(qB.dependsOn[0]);
    expect(result.quote.amountOut).toBe(qB.amountOut);
    expect(await tusdOf(addressB)).toBe(qB.amountOut);
    // Both sales are in bin -1: 4 tUSD less two outputs.
    const binM1 = (await pool.bins(config)).find((b) => b.index === -1)!;
    expect(binM1.y).toBe(4_000_000n - qA.amountOut - qB.amountOut);
    expect((await pool.poolState()).activeIndex).toBe(-1);
    void address;
  }, 900_000);

  // INVARIANTS E-8 (e2e_demo_client): the prediction-market demo client, which
  // imports only the SDK's public entry, discovers its market, reads the odds,
  // quotes and builds a trade, and looks up a market maker's position.
  it("e2e_demo_client: the prediction market runs on the SDK's public actions", async () => {
    const { provider, network, wallet, address, submit, pool, settings, tusdPolicy, tusdName } = await setup();
    // tYES: TESTNET FIXTURE, the market's YES token, minted by a key-signed native script.
    const yesScript: NativeScript = { type: "sig", keyHash: resolvePaymentKeyHash(address) };
    const yesPolicy = resolveNativeScriptHash(yesScript);
    const yesName = Buffer.from("tYES").toString("hex");
    // The tUSD policy uses the same script; a different name keeps the assets apart.
    expect(yesPolicy).toBe(tusdPolicy);
    const builder = new TxBuilder({ network, provider });
    await submit(await builder.build([mint.native({ script: yesScript, assets: { [yesName]: 1_000_000_000n } })], { payer: wallet }));

    // Probability levels: 50% at index 0, 10% steps (1000 bps), up to index 7 (97.4%).
    const config: PoolConfig = {
      base: { policy: yesPolicy, name: yesName },
      quote: { policy: tusdPolicy, name: tusdName },
      basePriceNum: 500_000_000_000n,
      stepBps: 1_000n,
      feeBps: 30n,
      minIndex: -7,
      maxIndex: 7,
      minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
      lockedShares: 1_000n,
      maxBinsPerSwap: DEMO_MAX_BINS,
      binRent: 2_000_000n,
    };
    await submit(await pool.createPool(config, 0));
    for (const i of [-1, 0, 1, 2]) await submit(await pool.addBin(i));
    for (const i of [0, 1, 2]) await submit(await pool.deposit(i, 10_000_000n, 0n)); // YES offered at 50%, 55%, 60.5%
    await submit(await pool.deposit(-1, 0n, 5_000_000n)); // dollars bid at 45.45%

    const record: PoolRecord = {
      name: "tYES/tUSD",
      seed: pool.deployment.seed,
      settings: settings.ref,
      refScripts: pool.deployment.refScripts!,
      fixtures: { [yesPolicy + yesName]: "TESTNET FIXTURE", [tusdPolicy + tusdName]: "TESTNET FIXTURE" },
    };
    const sdk = new BinTide({ provider, network, pools: [record] });
    const pair = { base: config.base, quote: config.quote };

    // 1. Discover.
    const market = await PredictionMarket.open(sdk, pair, "TESTNET FIXTURE: will the demo market resolve YES?");
    expect(market.poolId).toBe(pool.poolId);
    expect(await market.probabilityBps()).toBe(5_000);
    const odds = await market.odds();
    expect(odds.map((o) => o.probabilityBps)).toEqual([4_545, 5_000, 5_500, 6_050]);
    expect(odds.find((o) => o.probabilityBps === 5_500)!.yesOffered).toBe(10_000_000n);
    expect(odds.find((o) => o.probabilityBps === 4_545)!.dollarsBid).toBe(5_000_000n);

    // 2. Quote: 6 dollars of YES drains the 50% level (10 YES for 5_015_045)
    // and buys the rest at 55%.
    const quote = await market.quoteBuyYes(6_000_000n);
    expect(quote.fillable).toBe(true);
    expect(quote.legs.map((l) => l.index)).toEqual([0, 1]);
    expect(quote.legs[0]!.amountIn).toBe(minInFor(10_000_000n, 500_000_000_000n, 30n, true));
    expect(quote.legs[1]!.amountOut).toBe(maxOutFor(6_000_000n - quote.legs[0]!.amountIn, ladderPrice(500_000_000_000n, 1_000n, 1), 30n, true));

    // 3. Build for an address, sign with that address's wallet, submit.
    const built = await market.buildTrade(quote, address);
    await built.sign({ signers: wallet as never });
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    expect(await market.probabilityBps()).toBe(5_500);

    // 4. Position lookup: the market maker's liquidity after the trade.
    const position = await market.position(address);
    expect(position).toBeDefined();
    expect(position!.bins.map((b) => b.index)).toEqual([-1, 0, 1, 2]);
    const bin0 = position!.bins.find((b) => b.index === 0)!;
    // Bin 0 sold all its YES: it now holds the dollars paid, fee included.
    expect(bin0.base).toBe(0n);
    expect(bin0.quote).toBe((quote.legs[0]!.amountIn * bin0.shares) / bin0.totalShares);
    expect(position!.inRange).toBe(true);

    // A limit order backing YES at 40% goes in the bin at or below 40%.
    const back = await market.quoteBackYes(4_000, 2_000_000n);
    expect(back.fillable).toBe(true);
    expect(back.index).toBe(-3); // 37.57%; -2 is 41.32%
    expect(back.binExists).toBe(false);

    // The HTTP API over the same SDK, against the chain: discover, quote, depth,
    // price and an unsigned swap built for the address.
    const server = createApiServer(sdk).listen(0);
    await new Promise((r) => server.once("listening", r));
    const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const key = pairKey(pair);
      const pools = await (await fetch(`${api}/pools?pair=${key}`)).json();
      expect(pools.map((x: { poolId: string }) => x.poolId)).toEqual([pool.poolId]);
      expect(pools[0].fixtures[yesPolicy + yesName]).toBe("TESTNET FIXTURE");
      const q = await (await fetch(`${api}/quote?pair=${key}&side=sell&amount=1000000`)).json();
      const direct = await sdk.quoteSwap({ pair, side: "sell", amount: 1_000_000n });
      expect(q.amountOut).toBe(direct.amountOut.toString());
      const depth = await (await fetch(`${api}/depth/${key}?size=1000000`)).json();
      expect(depth.bins.length).toBeGreaterThan(0);
      expect(depth.buy.kind).toBe("swap");
      expect((await (await fetch(`${api}/price/${key}`)).json()).activeIndex).toBe(1);
      const res = await fetch(`${api}/build/swap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pair: key, side: "sell", amount: "1000000", address }),
      });
      expect(res.status).toBe(200);
      const b = await res.json();
      expect(b.tx).toMatch(/^[0-9a-f]+$/);
      expect(b.quote.amountOut).toBe(direct.amountOut.toString());
      const positions = await (await fetch(`${api}/positions/${address}`)).json();
      expect(positions[0].positionId).toBe(`${pool.poolId}:${address}`);
    } finally {
      server.close();
    }
  }, 900_000);

  // INVARIANTS E-9 (e2e_cover_payout): buy cover on a position, move the price
  // with a swap, settle at a TESTNET FIXTURE signed price, close the position.
  // The payout is computed here from the chain's bin and the feed price with
  // the formula written out, not with the SDK's functions.
  it("e2e_cover_payout: buys cover, moves the price, settles at the formula's payout", async () => {
    const { provider, network, wallet, address, submit, pool, settings, tusdPolicy, tusdName } = await setup();
    const config: PoolConfig = {
      base: ADA,
      quote: { policy: tusdPolicy, name: tusdName },
      basePriceNum: 400_000_000_000n,
      stepBps: 50n,
      feeBps: 30n,
      minIndex: -200,
      maxIndex: 200,
      minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
      lockedShares: 1_000n,
      maxBinsPerSwap: DEMO_MAX_BINS,
      binRent: 2_000_000n,
    };
    const S = 1_000_000_000_000n;
    await submit(await pool.createPool(config, 0));
    for (const i of [-1, 0, 1, 2]) await submit(await pool.addBin(i));
    for (const i of [0, 1, 2]) await submit(await pool.deposit(i, 10_000_000n, 0n));
    await submit(await pool.deposit(-1, 0n, 4_000_000n));
    const big = async () => (await provider.fetchAddressUTxOs(address)).find((u) => amountOf(u, "lovelace") > 1_000_000_000n)!;
    const ref = (u: UTxO) => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });
    const log = (what: string, b: BuiltTx) =>
      console.log(`[measure] ${what}: size=${b.tx.length / 2} bytes, mem=${b.exUnits.mem}, steps=${b.exUnits.steps}, fee=${b.fee}`);

    const obsParams = { seed: ref(await big()), ...DEMO_OBSERVATION };
    const obs = new BinTideObservation({ provider, network, wallet }, pool, obsParams);
    await submit((await obs.create()).built);

    // The cover pool, with a throwaway TESTNET FIXTURE feed key.
    const feedKey = generateFeedKey();
    const coverSeed = ref(await big());
    const cover = new BinTideCover({ provider, network, wallet }, pool, obs, coverSeed, {
      poolId: pool.poolId,
      observationHash: obs.script.hash,
      feedKey: feedKey.publicKeyHex,
      ...DEMO_COVER,
      // D-38: every positive payout vests to the owner over one day.
      vestMin: 1n,
      vestMs: 86_400_000n,
    });
    const created = await cover.create();
    log("cover pool create", created);
    await submit(created);
    const dep = await cover.underwriterDeposit(100_000_000n);
    expect(dep.minted).toBe(100_000_000n - 1_000n);
    log("underwriter deposit", dep.built);
    await submit(dep.built);

    // Buy cover on every share of bin 0 held: cap 2 ADA, 7 days, 80%, deductible 0.01 ADA.
    const bin0 = async () => (await pool.bins()).find((b) => b.index === 0)!;
    const shares = (await provider.fetchAddressUTxOs(address)).reduce((s, u) => s + amountOf(u, pool.poolId + shareName(0)), 0n);
    const b0 = await bin0();
    expect(shares).toBe(b0.totalShares - config.lockedShares);
    // Through the SDK's public action 5: quote cover for the position, then build it.
    const sdk = new BinTide({
      provider,
      network,
      wallet,
      pools: [
        {
          name: "ADA/tUSD",
          seed: pool.deployment.seed,
          settings: settings.ref,
          refScripts: pool.deployment.refScripts!,
          observation: obsParams,
          cover: { seed: coverSeed, feedKey: feedKey.publicKeyHex, feedAddress: address, params: { vestMin: "1", vestMs: "86400000" } },
        },
      ],
    });
    const positionId = `${pool.poolId}:${address}`;
    expect(sdk.cover(pool.poolId).script.hash).toBe(cover.script.hash);
    const q = await sdk.quoteCover(positionId, 7 * 86_400_000, 2_000_000n, { coverBps: 8_000n, deductible: 10_000n, bins: [0] });
    expect(q.positions).toEqual([{ index: 0, shares }]);
    // 100 + 5 * 7 days + (2 / 100 ADA = 200 bps) / 100 + 200 / 1 bin + 100 / (1 + 0) = 437 bps.
    expect(q.rateBps).toBe(437n);
    expect(q.premium).toBe((2_000_000n * 437n + 9_999n) / 10_000n);
    expect(q.entry).toEqual({ base: (shares * b0.x) / b0.totalShares, quote: (shares * b0.y) / b0.totalShares });
    const boughtTx = await sdk.buildCoveredPosition(q);
    log("buy cover (1 bin)", boughtTx);
    await submit(boughtTx);
    const [policy] = await cover.policies();
    expect(policy!.datum).toMatchObject({ owner: q.owner, positions: q.positions, entryBase: q.entry.base, cap: q.cap, premium: q.premium, state: { kind: "active" } });
    const view = await sdk.getPosition(positionId);
    expect(view.cover).toHaveLength(1);
    expect(view.cover![0]).toMatchObject({ state: "active", cap: 2_000_000n, bins: [0], expired: false });
    expect(await sdk.getCoverPool(pool.poolId)).toMatchObject({ reserved: 2_000_000n, capital: 100_000_000n + q.premium });
    expect(amountOf(policy!.utxo, pool.poolId + shareName(0))).toBe(shares);
    const afterBuy = await cover.poolView();
    expect(afterBuy).toMatchObject({ capital: 100_000_000n + q.premium, reserved: 2_000_000n });

    // Move the price: 10 tUSD buys ADA through bins 0..2; bin 0 is now all tUSD.
    const { pool: state, quote } = await pool.quote(true, 10_000_000n);
    expect(quote.newActive).toBe(2);
    await submit(await pool.buildSwap(state, quote));
    await submit((await obs.update()).built);
    const o = (await obs.fetch()).datum;

    // TESTNET FIXTURE price: ADA 4% dearer in tUSD than the pool's observed
    // price (inside the 5% tolerance): 1 tUSD unit = S^2 / (1.04 * observed).
    const external = (o.lastPrice * 104n) / 100n;
    const quotePrice = (S * S) / external;
    const feed = signFeed(feedKey, pool.poolId, S, quotePrice, BigInt(await chainTime(provider)));
    const pubTx = await cover.publishFeed(feed, address);
    await submit(pubTx);
    const feedUtxo = (await provider.fetchAddressUTxOs(address)).find((u) => u.input.txHash === pubTx.txHash && u.output.plutusData)!;

    // The payout, written out from the chain's bin and the feed price.
    const b = await bin0();
    const rx = (shares * b.x) / b.totalShares;
    const ry = (shares * b.y) / b.totalShares;
    const hold = (q.entry.base * S + q.entry.quote * quotePrice) / S;
    const redeem = (rx * S + ry * quotePrice) / S;
    const shortfall = hold - redeem - 10_000n;
    expect(shortfall > 0n).toBe(true);
    const expected = (8_000n * shortfall) / 10_000n < 2_000_000n ? (8_000n * shortfall) / 10_000n : 2_000_000n;
    console.log(`[cover] hold=${hold} redeem=${redeem} shortfall=${shortfall} payout=${expected}`);

    const before = await cover.fetchPool();
    const settled = await cover.settle({ policy: policy!.utxo, feed: feedUtxo, ownerAddress: address });
    expect(settled.quote.payout).toBe(expected);
    expect(settled.quote.blocked).toBe(false);
    log("settle cover (1 bin)", settled.built);
    await submit(settled.built);
    const after = await cover.fetchPool();
    expect(after.capital).toBe(before.capital - expected);
    expect(after.datum.reserved).toBe(0n);
    // The payout is at the contracts library's vesting script, for the owner.
    const vesting = (await provider.fetchAddressUTxOs(cover.vestingAddress)).find((u) => u.input.txHash === settled.built.txHash)!;
    const vd: any = deserializeDatum(vesting.output.plutusData!); // eslint-disable-line @typescript-eslint/no-explicit-any
    // The schedule releases exactly the payout; the output holds at least it
    // (a payout under the minimum ADA is topped up by the payer).
    expect(BigInt(vd.fields[2].list[0].fields[2].int)).toBe(expected);
    expect(amountOf(vesting, "lovelace")).toBe(expected > 2_000_000n ? expected : 2_000_000n);
    expect(vd.fields[0].fields[0].bytes).toBe(q.owner);
    expect(BigInt(vd.fields[4].int) - BigInt(vd.fields[3].int)).toBe(86_400_000n);
    expect(await cover.policies()).toEqual([]);
    const sharesBack = (await provider.fetchAddressUTxOs(address)).reduce((s, u) => s + amountOf(u, pool.poolId + shareName(0)), 0n);
    expect(sharesBack).toBe(shares);

    // Close the position: the shares redeem exactly what the settlement valued.
    await submit(await pool.withdraw(0, shares));
    const closed = await bin0();
    expect(closed.totalShares).toBe(config.lockedShares);
    expect(b.y - closed.y).toBe(ry);
  }, 1_200_000);

  // INVARIANTS E-10 (e2e_frontend_smoke): deploy the demo with the deployment
  // script, start the server that `just frontend` starts, check the page and
  // its TESTNET FIXTURE labels, then drive a swap, a position lookup and a
  // cover purchase and settlement through the same HTTP calls the page makes,
  // signing as a CIP-30 wallet does (a witness set, posted to /submit).
  it("e2e_frontend_smoke: the frontend's swap, position and cover flows on the demo deployment", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const words = MeshWallet.brew() as string[];
    const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    for (const ada of ["10", "10000", "10000"]) await topup(provider, address, ada);
    await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3, FUNDING_WAIT_S);
    const network = await resolveNetwork(
      { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
      provider,
    );
    const submit = async (b: BuiltTx) => {
      await b.sign();
      await b.submit();
      await waitForTx(provider, b.txHash, address);
      return b.txHash;
    };
    const { pools, deployment } = await deployDemo({ provider, network, wallet, address, submit, feedKey: generateFeedKey(), graceMs: 3_600_000n }, "devnet");
    expect(pools.map((p) => p.name)).toEqual(["ADA/tUSD", "tYES/tUSD"]);
    expect(deployment.pools[0]!.cover!.feedTx).toMatch(/^[0-9a-f]{64}$/);

    const server = createApiServer(new BinTide({ provider, network, pools })).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = async (path: string) => {
      const r = await fetch(base + path);
      const body = await r.json();
      if (!r.ok) throw new Error(`${path}: ${body.error}`);
      return body;
    };
    const post = async (path: string, body: unknown) => {
      const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const out = await r.json();
      if (!r.ok) throw new Error(`${path}: ${out.error}`);
      return out;
    };
    // As a CIP-30 wallet: the hex address, and signTx(tx, partial) returning a witness set.
    const hexAddress = core.Address.fromBech32(address).toBytes();
    const signAndSubmit = async (built: { tx: string }) => {
      const witness = await wallet.signTx(built.tx, true, false);
      const { txHash } = await post("/submit", { tx: built.tx, witness });
      await waitForTx(provider, txHash, address);
      return txHash as string;
    };

    try {
      // The page and its labels.
      const html = await (await fetch(base + "/")).text();
      expect(html).toContain("TESTNET FIXTURE");
      expect(html).toContain("on-chain parametric cover");
      // Named as the build prompt requires: never sold as insurance, guaranteed or audited.
      expect(html).toContain("it is not insurance");
      expect(html).not.toMatch(/\b(is insurance|guaranteed|audited cover|safe)\b/i);
      for (const tab of ["tab-pool", "tab-swap", "tab-deposit", "tab-position", "tab-solvency"]) expect(html).toContain(`id="${tab}"`);
      const js = await (await fetch(base + "/app.js")).text();
      for (const call of ["/build/swap", "/positions/", "/cover/quote", "/build/cover", "/build/settle", "/submit", "signTx("]) expect(js).toContain(call);
      expect((await fetch(base + "/style.css")).status).toBe(200);

      // Pools, labelled.
      const found = await get("/pools");
      expect(found).toHaveLength(2);
      const ada = found.find((p: { name: string }) => p.name === "ADA/tUSD");
      expect(Object.values(ada.fixtures)).toContain("TESTNET FIXTURE");
      const price = await get(`/price/${ada.pairKey}`);
      expect(price.observation).toBeDefined();
      expect(price.external.label).toBe("TESTNET FIXTURE");
      expect((await get(`/depth/${ada.pairKey}`)).bins.length).toBe(11);
      expect((await get(`/cover/pool/${ada.pairKey}`)).capital).toBe("200000000");

      // Swap: buy ADA with 5 tUSD, inside the active bin 0 (20 ADA at 0.4): its
      // ADA falls by exactly the quoted output, and the tUSD paid in arrives.
      const bin0 = async () => (await get(`/depth/${ada.pairKey}`)).bins.find((b: { index: number }) => b.index === 0);
      const before0 = await bin0();
      const swap = await post("/build/swap", { pair: ada.pairKey, side: "buy", amount: "5000000", address: hexAddress });
      expect(swap.quote.fillable).toBe(true);
      expect(swap.quote.binsUsed).toBe(1);
      await signAndSubmit(swap);
      const after0 = await bin0();
      expect(BigInt(before0.base) - BigInt(after0.base)).toBe(BigInt(swap.quote.amountOut));
      expect(BigInt(after0.quote) - BigInt(before0.quote)).toBe(5_000_000n);

      // Position: the deployer's shares in all 11 bins, and its scenarios.
      const positionsList = await get(`/positions/${hexAddress}`);
      const pos = positionsList.find((p: { poolId: string }) => p.poolId === ada.poolId);
      expect(pos.bins).toHaveLength(11);
      const sim = await get(`/simulate?${new URLSearchParams({ positionId: `${ada.poolId}:${hexAddress}`, prices: "300000000000,400000000000,500000000000" })}`);
      expect(sim).toHaveLength(3);

      // Cover: quote, buy, see it on the position and the cover pool, settle.
      const params = { positionId: `${ada.poolId}:${hexAddress}`, cap: "2000000", termMs: "604800000", coverBps: "8000", deductible: "0" };
      const cq = await get(`/cover/quote?${new URLSearchParams(params)}`);
      expect(cq.fillable).toBe(true);
      const bought = await post("/build/cover", { ...params, address: hexAddress });
      await signAndSubmit(bought);
      const covered = (await get(`/positions/${hexAddress}`)).find((p: { poolId: string }) => p.poolId === ada.poolId);
      expect(covered.cover).toHaveLength(1);
      expect(covered.cover[0]).toMatchObject({ state: "active", cap: "2000000" });
      expect((await get(`/cover/pool/${ada.pairKey}`)).reserved).toBe("2000000");

      const before = BigInt((await get(`/cover/pool/${ada.pairKey}`)).capital);
      const settled = await post("/build/settle", { poolId: ada.poolId, policy: covered.cover[0].policyName, address: hexAddress });
      await signAndSubmit(settled);
      const after = await get(`/cover/pool/${ada.pairKey}`);
      expect(after.reserved).toBe("0");
      expect(BigInt(after.capital)).toBe(before - BigInt(settled.payout));
      const back = (await get(`/positions/${hexAddress}`)).find((p: { poolId: string }) => p.poolId === ada.poolId);
      expect(back.cover).toEqual([]);
      expect(back.bins).toHaveLength(11);
      console.log(`[frontend] swap, position, cover bought and settled (payout ${settled.payout} lovelace)`);
    } finally {
      server.close();
    }
  }, 1_500_000);

  // INVARIANTS E-11 (e2e_extensions): on the demo deployment, the checkout pays
  // a second address exactly the invoice in one swap; the flat-pool comparison,
  // alerts and rebalance preview answer over HTTP; the lender client values
  // collateral at the fixture price, caps it by depth and liquidates into the
  // bins; and the event watcher reports the fills it sees.
  it("e2e_extensions: checkout, flat-pool comparison, alerts, rebalance preview, lender and live events", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const words = MeshWallet.brew() as string[];
    const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    for (const ada of ["10", "10000", "10000"]) await topup(provider, address, ada);
    await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3, FUNDING_WAIT_S);
    const network = await resolveNetwork(
      { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
      provider,
    );
    const submit = async (b: BuiltTx) => {
      await b.sign();
      await b.submit();
      await waitForTx(provider, b.txHash, address);
      return b.txHash;
    };
    const { pools } = await deployDemo({ provider, network, wallet, address, submit, feedKey: generateFeedKey(), graceMs: 3_600_000n }, "devnet");
    const sdk = new BinTide({ provider, network, pools });
    const [ada] = await sdk.discoverPools();
    const events = new EventHub(sdk, 3_600_000, false);
    expect(await events.poll()).toEqual([]); // the first round only takes a snapshot

    const server = createApiServer(sdk, { events }).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (path: string, body?: unknown) => {
      const r = await fetch(base + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
      const out = await r.json();
      if (!r.ok) throw new Error(`${path}: ${out.error}`);
      return out;
    };
    const signAndSubmit = async (built: { tx: string }) => {
      const witness = await wallet.signTx(built.tx, true, false);
      const { txHash } = await call("/submit", { tx: built.tx, witness });
      await waitForTx(provider, txHash, address);
      return txHash as string;
    };

    try {
      // Flat-pool comparison: 20 tUSD in. The bins near the price give more.
      const cmp = await call(`/compare?${new URLSearchParams({ pair: ada!.pairKey, side: "buy", amount: "20000000" })}`);
      expect(cmp.bintide.fillable).toBe(true);
      expect(BigInt(cmp.bintide.amountOut)).toBeGreaterThan(BigInt(cmp.flat.amountOut));
      expect(cmp.bintide.impactBps).toBeLessThan(cmp.flat.impactBps);

      // Checkout: pay a supplier exactly 3 tUSD from ADA, in one transaction.
      const supplierWallet = new MeshWallet({ networkId: 0, fetcher: provider, key: { type: "mnemonic", words: MeshWallet.brew() as string[] } });
      await supplierWallet.init();
      const supplierAddress = await supplierWallet.getChangeAddress();
      const checkout = await call("/build/checkout", { pair: ada!.pairKey, receive: "quote", amount: "3000000", maxIn: "20000000", recipient: supplierAddress, address });
      expect(checkout.quote.amountOut).toBe("3000000");
      await signAndSubmit(checkout);
      const got = await provider.fetchAddressUTxOs(supplierAddress);
      const tusd = ada!.pair.quote.policy + ada!.pair.quote.name;
      expect(got.reduce((t, u) => t + amountOf(u, tusd), 0n)).toBe(3_000_000n);

      // The watcher sees that swap as a fill.
      const seen = await events.poll();
      expect(seen.some((e) => e.type === "fill" && e.txHash === checkout.txHash)).toBe(true);

      // Alerts with a tight exposure limit: the deployer holds more ADA than tUSD.
      const alerts = await call(`/alerts/${address}?maxExposureBps=5000`);
      expect(alerts.some((a: { kind: string }) => a.kind === "exposure")).toBe(true);

      // Rebalance preview into the three bins around the price.
      const preview = await call(`/rebalance?${new URLSearchParams({ positionId: `${ada!.poolId}:${address}`, bins: "-1,0,1" })}`);
      expect(preview.withdraw.length).toBe(11);
      expect(preview.deposits.map((d: { index: number }) => d.index)).toEqual([-1, 0, 1]);
      expect(preview.transactions).toBe(11 + (preview.swap ? 1 : 0) + 3);
      if (preview.swap) expect(preview.swapQuote.fillable).toBe(true);

      // Lender: 100 ADA of collateral at the fixture price, capped by depth.
      const lender = await Lender.open(sdk, ada!.pair, { maxLtvBps: 5_000n, depthShareBps: 5_000n, maxPriceAgeMs: 3_600_000 });
      const limit = await lender.borrowLimit(100_000_000n);
      expect(limit.refused).toBeUndefined();
      expect(limit.byLtv).toBe((limit.collateralValue * 5_000n) / 10_000n);
      expect(limit.limit).toBe(limit.byLtv < limit.byDepth ? limit.byLtv : limit.byDepth);
      // Liquidate 2 ADA of seized collateral into the bids.
      const liq = await lender.quoteLiquidation(2_000_000n, 1n);
      expect(liq.fillable).toBe(true);
      const built = await lender.buildLiquidation(liq, address);
      await built.sign({ signers: wallet as never });
      await built.submit();
      await waitForTx(provider, built.txHash, address);
      const after = await events.poll();
      expect(after.some((e) => e.type === "fill" && e.txHash === built.txHash)).toBe(true);
      console.log(`[extensions] flat ${cmp.flat.impactBps} bps vs bins ${cmp.bintide.impactBps} bps; checkout ${checkout.txHash}; borrow limit ${limit.limit}`);
    } finally {
      server.close();
    }
  }, 1_500_000);

  // INVARIANTS E-12 (e2e_protocol_fee_and_staking, D-39, D-40): Settings
  // with a 30 bps protocol fee to a treasury key, and a staked pool. The bins
  // live at the staked address; the stake script is registered and delegated
  // to the devnet's stake pool; both swap directions pay the treasury exactly
  // the protocol fee; a sweep with no rewards yet is refused.
  it("e2e_protocol_fee_and_staking: swaps pay the treasury; bins are staked and delegated", async () => {
    const treasury = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() as string[] } });
    await treasury.init();
    const treasuryAddress = await treasury.getChangeAddress();
    const treasuryKey = resolvePaymentKeyHash(treasuryAddress);
    const { provider, submit, pool, tusd, tusdPolicy, tusdName } = await setup({ protocolFeeBps: 30n, treasuryKey, stake: true });
    const config: PoolConfig = {
      base: ADA,
      quote: { policy: tusdPolicy, name: tusdName },
      basePriceNum: 400_000_000_000n,
      stepBps: 50n,
      feeBps: 30n,
      minIndex: -200,
      maxIndex: 200,
      minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
      lockedShares: 1_000n,
      maxBinsPerSwap: DEMO_MAX_BINS,
      binRent: 2_000_000n,
    };
    await submit(await pool.createPool(config, 0));
    for (const i of [-1, 0, 1, 2]) await submit(await pool.addBin(i));

    // P-10: every bin carries the pool's stake script; the pool state does not.
    const stakeHash = pool.scripts.stakeHash!;
    expect(pool.binAddress).not.toBe(pool.address);
    expect(deserializeAddress(pool.binAddress).stakeScriptCredentialHash).toBe(stakeHash);
    expect(deserializeAddress(pool.address).stakeScriptCredentialHash).toBe("");
    const bins = await pool.bins();
    expect(bins.map((b) => b.index)).toEqual([-1, 0, 1, 2]);
    for (const b of bins) expect(b.utxo.output.address).toBe(pool.binAddress);

    // Delegate to the devnet's stake pool (its genesis pool), signed by the operator.
    const genesis = `${process.env.HOME}/.yaci-cli/local-clusters/default/node/genesis/shelley-genesis.json`;
    const devPool = existsSync(genesis) ? Object.keys(JSON.parse(readFileSync(genesis, "utf8")).staking?.pools ?? {})[0] : undefined;
    if (devPool) {
      const delegated = await submit(await pool.delegate(devPool));
      console.log(`[staking] stake ${pool.rewardAddress} delegated to ${devPool} (${delegated})`);
    } else {
      console.log("[staking] devnet genesis not readable here: delegation not exercised");
    }

    for (const i of [0, 1, 2]) await depositSwept({ submit }, pool, i, 10_000_000n, 0n);
    await depositSwept({ submit }, pool, -1, 0n, 4_000_000n);

    // BuyBase, 10 tUSD into the bins: the treasury is owed ceil(10_000_000 * 30 / 10_000) = 30_000 tUSD.
    const buy = await pool.quote(true, 10_000_000n);
    expect(buy.quote.legs.reduce((a, l) => a + l.dIn, 0n)).toBe(10_000_000n);
    expect((await pool.protocolFee(buy.quote)).amount).toBe(30_000n);
    await submit(await pool.buildSwap(buy.pool, buy.quote));
    // The fee goes to the treasury key's enterprise address: the contract
    // checks the payment credential only (S-9).
    const treasuryAt = feeAddress({ kind: "key", hash: treasuryKey }, 0);
    const atTreasury = async (unit: string) =>
      (await provider.fetchAddressUTxOs(treasuryAt)).reduce((a, u) => a + amountOf(u, unit), 0n);
    expect(await atTreasury(tusd)).toBe(30_000n);

    // SellBase, 5 ADA in: owed ceil(5_000_000 * 30 / 10_000) = 15_000 lovelace,
    // in an output of at least 1 ADA (its minimum).
    const sell = await pool.quote(false, 5_000_000n);
    expect((await pool.protocolFee(sell.quote)).amount).toBe(15_000n);
    const before = await atTreasury("lovelace");
    await submit(await pool.buildSwap(sell.pool, sell.quote));
    expect((await atTreasury("lovelace")) - before).toBe(1_000_000n);

    // K-2: nothing to sweep yet.
    await expect(pool.sweep()).rejects.toThrow(/no rewards/);
    const info = await pool.stakeInfo();
    console.log(`[staking] ${JSON.stringify(info, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  }, 900_000);

  // INVARIANTS E-13 (e2e_staking_rewards, D-40), long: runs only with
  // BINTIDE_LONG_E2E=1. Delegated stake earns its first devnet rewards about
  // three 10-minute epochs later; this waits for them (up to 60 minutes),
  // sweeps them and checks every bin at or above the active bin got its ADA
  // share and the bins got the whole reward.
  (process.env.BINTIDE_LONG_E2E === "1" ? it : it.skip)(
    "e2e_staking_rewards: delegated bins earn rewards and the sweep splits them by ADA",
    async () => {
      const { submit, pool, tusdPolicy, tusdName } = await setup({ stake: true });
      const config: PoolConfig = {
        base: ADA,
        quote: { policy: tusdPolicy, name: tusdName },
        basePriceNum: 400_000_000_000n,
        stepBps: 50n,
        feeBps: 30n,
        minIndex: -200,
        maxIndex: 200,
        minFirstDeposit: 1_000_000n * 1_000_000_000_000n,
        lockedShares: 1_000n,
        maxBinsPerSwap: DEMO_MAX_BINS,
        binRent: 2_000_000n,
      };
      await submit(await pool.createPool(config, 0));
      for (const i of [-1, 0, 1, 2]) await submit(await pool.addBin(i));
      for (const [i, ada] of [[0, 1_000_000_000n], [1, 3_000_000_000n], [2, 2_000_000_000n]] as const) {
        await depositSwept({ submit }, pool, i, ada, 0n);
      }
      await depositSwept({ submit }, pool, -1, 0n, 4_000_000n);
      const genesis = `${process.env.HOME}/.yaci-cli/local-clusters/default/node/genesis/shelley-genesis.json`;
      const devPool = Object.keys(JSON.parse(readFileSync(genesis, "utf8")).staking.pools)[0]!;
      await submit(await pool.delegate(devPool));

      let rewards = 0n;
      for (let i = 0; i < 120 && rewards === 0n; i++) {
        await wait(30_000);
        rewards = (await pool.stakeInfo())!.rewards;
      }
      console.log(`[staking] rewards ${rewards}`);
      expect(rewards > 0n).toBe(true);
      const before = await pool.bins();
      const swept = await pool.sweep();
      await submit(swept.built);
      const after = await pool.bins();
      const ada = before.filter((b) => b.index >= 0).reduce((a, b) => a + b.x, 0n);
      let total = 0n;
      for (const b of before.filter((x) => x.index >= 0)) {
        const gain = after.find((a) => a.index === b.index)!.x - b.x;
        expect(gain >= (swept.reward * b.x) / ada).toBe(true);
        total += gain;
      }
      expect(total).toBe(swept.reward);
      expect(after.find((a) => a.index === -1)!.x).toBe(0n);
      console.log(`[staking] swept ${swept.reward}: ${JSON.stringify(swept.gains, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    },
    5_400_000,
  );

  // INVARIANTS E-14 (e2e_launch_client, D-41): on the demo deployment, the
  // launch client (public SDK exports only) puts a tYES sale ladder in two bins
  // above the price, locks the shares it got in the contracts library's linear
  // vesting for 30 days, and a buyer's check finds the lock with every share
  // still locked; the team's wallet no longer holds those shares.
  it("e2e_launch_client: a sale ladder whose shares are locked in vesting", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const words = MeshWallet.brew() as string[];
    const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    for (const ada of ["10", "10000", "10000"]) await topup(provider, address, ada);
    await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3, FUNDING_WAIT_S);
    const network = await resolveNetwork(
      { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
      provider,
    );
    const submit = async (b: BuiltTx) => {
      // Builds paid "from an address" carry no signer: name the wallet.
      await b.sign({ signers: [wallet] });
      await b.submit().catch((e) => {
        console.log("[ledger]", inspect(e, { depth: 8 }));
        throw e;
      });
      await waitForTx(provider, b.txHash, address);
      return b.txHash;
    };
    const { pools } = await deployDemo({ provider, network, wallet, address, submit, feedKey: generateFeedKey(), graceMs: 3_600_000n }, "devnet");
    const sdk = new BinTide({ provider, network, wallet, pools });
    const yes = (await sdk.discoverPools()).find((p) => p.name === "tYES/tUSD")!;
    const launch = await Launch.open(sdk, yes.pair);

    // 30 tYES over bins 1 and 2 (the active bin is 0).
    const plan = await launch.plan(30_000_000n, [1, 2]);
    expect(plan.ladder.map((l) => [l.index, l.amount])).toEqual([[1, 15_000_000n], [2, 15_000_000n]]);
    const shareUnit = (i: number) => yes.poolId + shareName(i);
    const held = async (i: number) => (await provider.fetchAddressUTxOs(address)).reduce((a, u) => a + amountOf(u, shareUnit(i)), 0n);
    const before = { 1: await held(1), 2: await held(2) };
    const minted: { index: number; shares: bigint }[] = [];
    for (const step of await launch.placeLadder(plan, address, submit)) minted.push({ index: step.index, shares: step.shares });
    expect(await held(1)).toBe(before[1] + minted[0]!.shares);

    const start = await chainTime(provider);
    await submit(await launch.buildLock(minted, address, start, 30));
    expect(await held(1)).toBe(before[1]);
    expect(await held(2)).toBe(before[2]);

    const team = resolvePaymentKeyHash(address);
    const locks = await launch.verify(team, start);
    expect(locks).toHaveLength(1);
    expect(locks[0]!.endTime - locks[0]!.startTime).toBe(30 * 86_400_000);
    expect(locks[0]!.bins.map((b) => [b.index, b.total, b.stillLocked])).toEqual(
      minted.map((m) => [m.index, m.shares, m.shares]),
    );
    console.log(`[launch] raises up to ${plan.raises} tUSD units; locked ${JSON.stringify(minted, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  }, 900_000);

  // INVARIANTS E-16 (e2e_treasury_feed_and_ladder, D-43, D-47): on the demo
  // deployment, a feed update after the interval takes the rebate from the
  // treasury without a vote; then a DAO vote ladders treasury tUSD into two
  // bins below the price, and the shares come back to the treasury.
  it("e2e_treasury_feed_and_ladder: a feed update takes the rebate; a voted ladder puts treasury tUSD into bins", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const words = MeshWallet.brew() as string[];
    const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    for (const ada of ["10", "10000", "10000"]) await topup(provider, address, ada);
    await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3, FUNDING_WAIT_S);
    const network = await resolveNetwork(
      { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
      provider,
    );
    const submit = async (b: BuiltTx) => {
      await b.sign({ signers: [wallet] });
      await b.submit().catch((e) => {
        console.log("[ledger]", inspect(e, { depth: 8 }));
        throw e;
      });
      await waitForTx(provider, b.txHash, address);
      return b.txHash;
    };
    const { pools, deployment } = await deployDemo(
      { provider, network, wallet, address, submit, feedKey: generateFeedKey(), graceMs: 3_600_000n, protocolFeeBps: 30n,
        daoTimings: { draftLength: 90_000, votingLength: 150_000, tallyLength: 120_000 },
        feedRebate: { rebate: 500_000n, minIntervalMs: 60_000 } },
      "devnet",
    );
    expect(deployment.dao.feed).toEqual({ observationHash: deployment.pools[0]!.observation!.scriptHash, rebate: "500000", minIntervalMs: 60_000 });
    const dao = new BinTideDao({ provider, network, wallet }, daoFromRecord(deployment.dao));
    const sdk = new BinTide({ provider, network, wallet, pools });
    const ada = (await sdk.discoverPools()).find((p) => p.name === "ADA/tUSD")!;
    const { pool, observation } = await sdk.contracts(ada.pair);
    const tUSD = deployment.tokens.tUSD;

    // The treasury holds 20 ADA and 10 tUSD (TESTNET FIXTURE), sent as gifts.
    await submit(
      await new TxBuilder({ network, provider }).build(
        [output({ address: dao.treasuryAddress, value: { lovelace: 20_000_000n, [tUSD]: 10_000_000n } })],
        { payer: wallet },
      ),
    );
    const t0 = (await dao.treasury()).assets;

    // T-5: the rebate, once the interval has passed since the last update.
    const last = (await observation!.fetch()).datum.lastUpdate;
    await waitUntil(provider, Number(last) + 62_000);
    const fed = await dao.updateFeed(observation!, address);
    expect(fed.rebate).toBe(500_000n);
    await submit(fed.built);
    const t1 = (await dao.treasury()).assets;
    expect(t1.lovelace).toBe(t0.lovelace! - 500_000n);
    // Straight after, the interval has not passed: no rebate is offered.
    expect((await dao.updateFeed(observation!, address)).rebate).toBe(0n);

    // T-6: a ladder of 4 tUSD over the two bins just below the price.
    const state = await pool.poolState();
    const below = (await pool.bins()).map((b) => b.index).filter((i) => i < state.activeIndex).sort((a, b) => b - a).slice(0, 2);
    expect(below).toHaveLength(2);
    const terms = { poolId: pool.poolId, asset: { policy: tUSD.slice(0, 56), name: tUSD.slice(56) }, amount: 4_000_000n, bins: below };
    const client = new TreasuryClient(dao, address);
    const me = resolvePaymentKeyHash(address);
    await submit(await client.lock(100n));
    await submit(await client.lock(600n));
    const [small, big] = (await dao.positions(me)).sort((a, b) => (a.stake < b.stake ? -1 : 1));
    const { built, proposalId } = await dao.proposeLadder(small!, terms, address);
    await submit(built);
    let view = await dao.proposal(proposalId);
    expect(view.recognised).toBe(true);
    expect(view.options[1]!.meaning).toMatch(/^ladder 4000000 of /);
    await submit(await dao.accept(proposalId, address));
    await submit(await dao.vote(big!, proposalId, 1, address));
    view = await dao.proposal(proposalId);
    await waitUntil(provider, view.votingEnd + 2_000);
    await submit(await dao.endVoting(proposalId, address));
    await submit(await dao.tally(proposalId, address));
    view = await dao.proposal(proposalId);
    expect(view.datum.status).toEqual({ kind: "Tally", votes: [0n, 600n] });
    await waitUntil(provider, view.tallyEnd + 2_000);
    const binsBefore = await pool.bins();
    await submit(await dao.executeLadder(proposalId, terms, pool, address));
    const binsAfter = await pool.bins();
    const t2 = (await dao.treasury()).assets;
    expect(t2[tUSD]).toBe(t1[tUSD]! - 4_000_000n);
    let added = 0n;
    for (const i of below) {
      const b0 = binsBefore.find((b) => b.index === i)!;
      const b1 = binsAfter.find((b) => b.index === i)!;
      added += b1.y - b0.y;
      expect(t2[pool.poolId + shareName(i)]! > 0n).toBe(true);
    }
    expect(added).toBe(4_000_000n);
    console.log(`[dao] rebate 500000 lovelace; ladder 4 tUSD into bins ${below.join(", ")}; treasury tUSD ${t1[tUSD]} -> ${t2[tUSD]}`);
  }, 1_800_000);

  // INVARIANTS E-17 (e2e_cover_staking_rewards, D-45), long: runs only with
  // BINTIDE_LONG_E2E=1. The demo cover pool delegates to the devnet's pool,
  // waits for its first rewards (up to 60 minutes) and sweeps them into the
  // cover pool.
  (process.env.BINTIDE_LONG_E2E === "1" ? it : it.skip)(
    "e2e_cover_staking_rewards: the cover pool's ADA earns rewards and the sweep keeps them in the pool",
    async () => {
      const provider = new YaciProvider(indexerUrl, adminUrl);
      const words = MeshWallet.brew() as string[];
      const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      for (const ada of ["10", "10000", "10000"]) await topup(provider, address, ada);
      await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3, FUNDING_WAIT_S);
      const network = await resolveNetwork(
        { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
        provider,
      );
      const submit = async (b: BuiltTx) => {
        await b.sign({ signers: [wallet] });
        await b.submit();
        await waitForTx(provider, b.txHash, address);
        return b.txHash;
      };
      const genesis = `${process.env.HOME}/.yaci-cli/local-clusters/default/node/genesis/shelley-genesis.json`;
      const devPool = Object.keys(JSON.parse(readFileSync(genesis, "utf8")).staking.pools)[0]!;
      const { pools } = await deployDemo(
        { provider, network, wallet, address, submit, feedKey: generateFeedKey(), graceMs: 3_600_000n, stakePool: devPool },
        "devnet",
      );
      const sdk = new BinTide({ provider, network, wallet, pools });
      const ada = (await sdk.discoverPools()).find((p) => p.name === "ADA/tUSD")!;
      const cover = (await sdk.contracts(ada.pair)).cover!;
      expect((await cover.stakeInfo())!.poolId).not.toBeNull();
      let rewards = 0n;
      for (let i = 0; i < 120 && rewards === 0n; i++) {
        await wait(30_000);
        rewards = (await cover.stakeInfo())!.rewards;
      }
      console.log(`[cover-staking] rewards ${rewards}`);
      expect(rewards > 0n).toBe(true);
      const lovelaceAt = async () => (await provider.fetchAddressUTxOs(cover.address)).reduce((a, u) => a + amountOf(u, "lovelace"), 0n);
      const before = await lovelaceAt();
      const swept = await cover.sweepRewards(address);
      await submit(swept.built);
      expect(swept.reward).toBe(rewards);
      expect(await lovelaceAt()).toBe(before + rewards);
      expect((await cover.stakeInfo())!.rewards).toBe(0n);
    },
    5_400_000,
  );

  // INVARIANTS E-15 (e2e_dao_treasury, D-42): on the demo deployment (short
  // DAO stages), swaps pay the protocol fee to the DAO treasury script; the
  // treasury client (public SDK exports only) locks tGOV in two positions,
  // proposes paying 2 ADA to a new key, accepts it, votes "pay" with 600 tGOV,
  // ends the voting stage, tallies, and closes the poll: the key gets 2 ADA in
  // that transaction and the treasury keeps the rest, tUSD included.
  it("e2e_dao_treasury: protocol fees reach the treasury and only a DAO vote pays them out", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const words = MeshWallet.brew() as string[];
    const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    for (const ada of ["10", "10000", "10000"]) await topup(provider, address, ada);
    await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3, FUNDING_WAIT_S);
    const network = await resolveNetwork(
      { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
      provider,
    );
    const submit = async (b: BuiltTx) => {
      // Builds paid "from an address" carry no signer: name the wallet.
      await b.sign({ signers: [wallet] });
      await b.submit().catch((e) => {
        console.log("[ledger]", inspect(e, { depth: 8 }));
        throw e;
      });
      await waitForTx(provider, b.txHash, address);
      return b.txHash;
    };
    const { pools, deployment } = await deployDemo(
      { provider, network, wallet, address, submit, feedKey: generateFeedKey(), graceMs: 3_600_000n, protocolFeeBps: 30n,
        daoTimings: { draftLength: 90_000, votingLength: 150_000, tallyLength: 120_000 } },
      "devnet",
    );
    const dao = new BinTideDao({ provider, network, wallet }, daoFromRecord(deployment.dao));
    expect(dao.treasuryAddress).toBe(deployment.dao.treasuryAddress);
    const sdk = new BinTide({ provider, network, wallet, pools });
    const ada = (await sdk.discoverPools()).find((p) => p.name === "ADA/tUSD")!;

    // Fees in: a buy (tUSD fee) and a sell (ADA fee), and a 5 ADA gift.
    await submit(await sdk.buildSwap(await sdk.quoteSwap({ pair: ada.pair, side: "buy", amount: 10_000_000n }), address));
    await submit(await sdk.buildSwap(await sdk.quoteSwap({ pair: ada.pair, side: "sell", amount: 10_000_000n }), address));
    await submit(await new TxBuilder({ network, provider }).build([output({ address: dao.treasuryAddress, value: { lovelace: 5_000_000n } })], { payer: wallet }));
    const before = (await dao.treasury()).assets;
    expect(before[deployment.tokens.tUSD]).toBe(30_000n);
    expect(before.lovelace).toBeGreaterThanOrEqual(7_000_000n);

    // The treasury cannot be spent without a poll.
    const loose = (await provider.fetchAddressUTxOs(dao.treasuryAddress))[0]!;
    await expect(
      new TxBuilder({ network, provider })
        .build([spend.plutus({ utxo: loose, script: dao.scripts.treasury, redeemer: { data: mConStr0([]) }, datum: "none" })], { payer: wallet })
        .then(submit),
    ).rejects.toThrow();

    const client = new TreasuryClient(dao, address);
    const me = resolvePaymentKeyHash(address);
    await submit(await client.lock(100n));
    await submit(await client.lock(600n));
    const [small, big] = (await client.positions(me)).sort((a, b) => (a.stake < b.stake ? -1 : 1));
    expect([small!.stake, big!.stake]).toEqual([100n, 600n]);

    const recipient = new MeshWallet({ networkId: 0, fetcher: provider, key: { type: "mnemonic", words: MeshWallet.brew() as string[] } });
    await recipient.init();
    const to = resolvePaymentKeyHash(await recipient.getChangeAddress());
    const terms = { to, lovelace: 2_000_000n };
    const { built, proposalId } = await client.proposePayout(small!, to, terms.lovelace);
    await submit(built);
    let view = await dao.proposal(proposalId);
    expect(view.recognised).toBe(true);
    expect(view.options.map((o) => o.meaning)).toEqual(["keep the treasury", `pay 2000000 lovelace to key ${to}`]);

    const steps: string[] = [];
    const next = async () => {
      const s = await client.advance(proposalId, terms, await chainTime(provider));
      if (s) {
        await submit(s.built);
        steps.push(s.step);
      }
      return s;
    };
    await next(); // accept
    await submit(await client.vote((await client.positions(me)).find((p) => p.stake === 600n)!, proposalId, 1));
    view = await dao.proposal(proposalId);
    await waitUntil(provider, view.votingEnd + 2_000);
    await next(); // endVoting
    await next(); // tally
    view = await dao.proposal(proposalId);
    expect(view.datum.status).toEqual({ kind: "Tally", votes: [0n, 600n] });
    await waitUntil(provider, view.tallyEnd + 2_000);
    const toAddress = serializeAddressObj(pubKeyAddress(to), 0);
    await next(); // execute: the payout
    expect(steps).toEqual(["accept", "endVoting", "tally", "execute"]);
    const got = (await provider.fetchAddressUTxOs(toAddress)).reduce((a, u) => a + amountOf(u, "lovelace"), 0n);
    expect(got).toBe(2_000_000n);
    const after = (await dao.treasury()).assets;
    expect(after.lovelace).toBe(before.lovelace! - 2_000_000n);
    expect(after[deployment.tokens.tUSD]).toBe(30_000n);
    expect(await dao.proposals()).toHaveLength(0);
    console.log(`[dao] treasury ${dao.treasuryAddress}: ${before.lovelace} -> ${after.lovelace} lovelace; steps ${steps.join(", ")}`);
  }, 1_800_000);

  it("e2e_discovery_and_depth_floor: pools are found from their beacons; a checkout below the floor is refused on chain", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const words = MeshWallet.brew() as string[];
    const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    for (const ada of ["10", "10000", "10000"]) await topup(provider, address, ada);
    await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3, FUNDING_WAIT_S);
    const network = await resolveNetwork(
      { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
      provider,
    );
    const submit = async (b: BuiltTx) => {
      await b.sign({ signers: [wallet] });
      await b.submit().catch((e) => {
        console.log("[ledger]", inspect(e, { depth: 8 }));
        throw e;
      });
      await waitForTx(provider, b.txHash, address);
      return b.txHash;
    };
    const { pools } = await deployDemo(
      { provider, network, wallet, address, submit, feedKey: generateFeedKey(), graceMs: 3_600_000n },
      "devnet",
    );
    const registry = new BinTide({ provider, network, wallet, pools });
    const ada = (await registry.discoverPools()).find((p) => p.name === "ADA/tUSD")!;

    // D-50: no registry at all; only the Settings instance and the epoch clock are trusted.
    const sdk = new BinTide({ provider, network, wallet, pools: [], discovery: { settings: pools[0]!.settings, epoch: pools[0]!.epoch } });
    const found = await sdk.discoverPools(ada.pair);
    expect(found.map((p) => p.poolId)).toEqual([ada.poolId]);
    expect((await sdk.getPoolDepth(ada.pair)).largestBins.length).toBeGreaterThan(0);
    // A pair is ordered (D-50): the reversed pair names another beacon.
    expect(await sdk.discoverPools({ base: ada.pair.quote, quote: ada.pair.base })).toHaveLength(0);

    // D-51: the checkout goes through the depth guard ...
    const quote = await registry.quoteCheckout(ada.pair, "quote", 1_000_000n);
    expect(quote.failure).toBeUndefined();
    await submit(await registry.buildCheckout(quote, address, address));
    // ... and with a floor the observation does not meet, the ledger's scripts refuse it.
    const again = await registry.quoteCheckout(ada.pair, "quote", 1_000_000n);
    const refused = { ...again, depth: { ...again.depth!, floor: again.depth!.near + 1n } };
    await expect(registry.buildCheckout(refused, address, address).then(submit)).rejects.toThrow();
    console.log(`[discovery] found ${found[0]!.poolId} from its beacon; floor ${again.depth!.near + 1n} refused`);

    // D-53: half of a one-day token lock is already released; claim it.
    const yes = (await registry.discoverPools()).find((p) => p.name === "tYES/tUSD")!;
    const now = await chainTime(provider);
    await submit(await registry.buildTokenLock({ pair: yes.pair, amount: 1_000_000n, startTime: now - 43_200_000, endTime: now + 43_200_000 }, address));
    const before = await registry.tokenUnlocks(yes.pair);
    expect(before.schedules).toHaveLength(1);
    expect(before.claimable).toBeGreaterThanOrEqual(500_000n);
    expect(before.claimable + before.stillLocked).toBe(1_000_000n);
    await submit(await registry.buildUnlockClaim(yes.pair, before.schedules[0]!.utxo, address));
    const after = await registry.tokenUnlocks(yes.pair);
    expect(after.stillLocked + after.claimable).toBeLessThan(500_001n);
    console.log(`[unlocks] claimed ${1_000_000n - after.stillLocked - after.claimable} of 1000000; bids could buy ${after.buySideDepth}`);
  }, 1_800_000);
});
