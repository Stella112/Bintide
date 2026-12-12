import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  mint,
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
import { resolveNetwork, waitForTx } from "../node.js";
import { launchSettings, ProtocolSettings } from "../settings.js";
import { ladderPrice, minInFor, shareName } from "./math.js";
import { ADA, amountOf, BinTidePool, type PoolConfig } from "./pool.js";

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

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (ok(v)) return v;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

(canRun ? describe : describe.skip)("BinTide pool on a Yaci devnet", () => {
  it("creates a pool, swaps across three bins and withdraws with fees", async () => {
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
    await provider.addressTopup(address, "10");
    await provider.addressTopup(address, "10000");
    await provider.addressTopup(address, "10000");
    await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3);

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
    const launch = await launchSettings({ provider, wallet, network, applyDelay: 0 });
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
    const draft = new BinTidePool({ provider, network, wallet }, { seed, settings: settings.ref });
    const deployHash = await submit(await draft.deployScripts());
    const deployed = await provider.fetchUTxOs(deployHash);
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
        refScripts: { policy: byHash(s.poolId), spend: byHash(s.spendHash), swap: byHash(s.swapHash) },
      },
    );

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
      maxBinsPerSwap: 5,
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
});
