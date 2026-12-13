// Deploy the BinTide demo (Node only): the Settings instance, the TESTNET
// FIXTURE tokens (tUSD, tYES), the ADA/tUSD pool with bins and liquidity, its
// price observation and Range Cover pool with a first TESTNET FIXTURE price,
// and the tYES/tUSD prediction-market pool. Returns the pool registry the API
// reads (pools.json) and a record of every address, policy id and
// transaction hash (deployment.json), all taken from the chain.
//
// Used by `just deploy` (src/deploy.ts) on preprod or a devnet, and by the
// frontend smoke test on a devnet.

import {
  mint,
  output,
  resolveNativeScriptHash,
  resolvePaymentKeyHash,
  TxBuilder,
  type BuiltTx,
  type NativeScript,
  type NetworkInput,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import { type ChainAccess } from "./contract.js";
import { launchSettings, ProtocolSettings, type SettingsDeployment } from "./settings.js";
import { amountOf, ADA, BinTidePool, readEpochClock, SweepNeeded, type OutRef, type PoolConfig } from "./bintide/pool.js";
import { announcePool } from "./bintide/discovery.js";
import { depthGuardRegistration } from "./bintide/depth-guard.js";
import { BinTideObservation, DEMO_OBSERVATION } from "./bintide/observation.js";
import { BinTideCover, DEMO_COVER, feedAddress } from "./bintide/cover.js";
import { type PoolRecord } from "./bintide/sdk.js";
import { type FeedKey, signFeed } from "./fixture-feed.js";
import { chainTime, DEMO_COVER_TERMS } from "./settings.js";
import { BinTideDao, daoToRecord, DEMO_DAO_THRESHOLDS, DEMO_FEED_REBATE, treasuryFeeCredential, type DaoRecord, type FeedRebate } from "./bintide/dao.js";
import type { ProposalTimingConfig } from "@contracts-library/meshjs";

export type DeployContext = {
  /** How long a Settings change waits before it can be applied (ms; default 0). */
  settingsDelayMs?: number;
  provider: ChainAccess;
  network: NetworkInput;
  wallet: TxWallet;
  address: string;
  /** Sign, submit and wait until the transaction is on chain; returns its hash. */
  submit: (b: BuiltTx) => Promise<string>;
  feedKey: FeedKey;
  /** D-54: price the ADA/tUSD cover from Pyth; `price` is today's ADA/USD, scaled by 10^12. Left out, the TESTNET FIXTURE feed. */
  pyth?: { statePolicy: string; baseFeedId: number; price: bigint };
  /** Cover grace period in ms (DESIGN §13: 24 h; 1 h on a devnet). */
  graceMs: bigint;
  /** D-40: the stake pool (bech32 id or key hash) the ADA/tUSD bins delegate to; left out, they are registered but not delegated. */
  stakePool?: string;
  /** D-39: protocol fee in bps (default 5), paid to the DAO treasury (D-42). */
  protocolFeeBps?: bigint;
  /** D-42: the DAO's stage lengths in ms (default 10 minutes each). */
  daoTimings?: ProposalTimingConfig;
  /** D-43: the feed rebate's amount and interval (default DEMO_FEED_REBATE). */
  feedRebate?: Partial<Omit<FeedRebate, "observationHash">>;
  log?: (line: string) => void;
};

export type Deployment = {
  network: string;
  deployedAt: string;
  wallet: string;
  /** Every TESTNET FIXTURE this deployment minted or signs with. */
  fixtures: Record<string, string>;
  settings: { address: string; policyId: string; tokenName: string; launchTx: string; deployment: SettingsDeployment };
  tokens: { tUSD: string; tYES: string; tGOV: string; mintTx: string };
  /** D-42: the DAO that governs the protocol-fee treasury. */
  dao: DaoRecord;
  pools: {
    name: string;
    poolId: string;
    address: string;
    /** D-40: where the bins live (with the stake script for a staked pool). */
    binAddress?: string;
    stakeScriptHash?: string;
    rewardAddress?: string;
    stakePool?: string;
    swapScriptHash: string;
    seed: OutRef;
    refScripts: { policy: OutRef; spend: OutRef; swap: OutRef; stake?: OutRef };
    txs: Record<string, string>;
    observation?: { scriptHash: string; address: string; createTx: string };
    cover?: { scriptHash: string; address: string; feedKey: string; feedAddress: string; createTx: string; depositTx: string; feedTx: string };
  }[];
};

const S = 1_000_000_000_000n;
const ref = (u: UTxO): OutRef => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });

/** The wallet's largest UTxO, to seed a one-shot policy (it is spent by the create transaction). */
async function seedUtxo(ctx: DeployContext): Promise<UTxO> {
  const all = await ctx.provider.fetchAddressUTxOs(ctx.address);
  const u = all.sort((a, b) => Number(amountOf(b, "lovelace") - amountOf(a, "lovelace")))[0];
  if (!u || amountOf(u, "lovelace") < 50_000_000n) throw new Error("the wallet needs a UTxO of at least 50 ADA to seed a pool");
  return u;
}

/**
 * A faucet funds a wallet with one UTxO, but each pool's create transaction
 * spends a seed UTxO while another pays, and the scripts need collateral. So
 * the wallet is first split into two small UTxOs (collateral) and five equal
 * ones. Does nothing when the wallet already has five UTxOs of 50 ADA or more.
 */
async function splitWallet(ctx: DeployContext): Promise<string | undefined> {
  const all = await ctx.provider.fetchAddressUTxOs(ctx.address);
  if (all.filter((u) => amountOf(u, "lovelace") >= 50_000_000n).length >= 5) return undefined;
  const total = all.reduce((t, u) => t + amountOf(u, "lovelace"), 0n);
  const chunk = (total - 15_000_000n) / 5n;
  if (chunk < 60_000_000n) throw new Error(`the wallet holds ${total / 1_000_000n} ADA; the demo deployment needs more (see the README)`);
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const parts = [
    ...[0, 1].map(() => output({ address: ctx.address, value: { lovelace: 5_000_000n } })),
    ...[0, 1, 2, 3, 4].map(() => output({ address: ctx.address, value: { lovelace: chunk } })),
  ];
  return ctx.submit(await builder.build(parts, { payer: ctx.wallet }));
}

async function deployPool(ctx: DeployContext, settingsRef: PoolRecord["settings"], stake?: { operator: string }) {
  const seed = ref(await seedUtxo(ctx));
  // D-46: a staked pool's scripts take the chain's epoch clock.
  const epoch = stake ? await readEpochClock(ctx.provider as never) : undefined;
  const draft = new BinTidePool({ provider: ctx.provider, network: ctx.network, wallet: ctx.wallet }, { seed, settings: settingsRef, stake, epoch });
  const deployTx = await ctx.submit(await draft.deployScripts());
  const stakeTx = stake ? await ctx.submit(await draft.deployStakeScript()) : undefined;
  const deployed = [
    ...(await ctx.provider.fetchUTxOs(deployTx)),
    ...(stakeTx ? await ctx.provider.fetchUTxOs(stakeTx) : []),
  ];
  const byHash = (h: string) => {
    const u = deployed.find((o) => o.output.scriptHash === h);
    if (!u) throw new Error(`reference script ${h} not in ${deployTx}`);
    return ref(u);
  };
  const s = draft.scripts;
  const refScripts = {
    policy: byHash(s.poolId),
    spend: byHash(s.spendHash),
    swap: byHash(s.swapHash),
    ...(s.stakeHash ? { stake: byHash(s.stakeHash) } : {}),
  };
  const pool = new BinTidePool({ provider: ctx.provider, network: ctx.network, wallet: ctx.wallet }, { seed, settings: settingsRef, refScripts, stake, epoch });
  return { pool, seed, refScripts, deployTx, epoch };
}

export async function deployDemo(ctx: DeployContext, networkName: string): Promise<{ pools: PoolRecord[]; deployment: Deployment }> {
  const log = ctx.log ?? (() => {});
  const wb = { provider: ctx.provider, network: ctx.network, wallet: ctx.wallet };

  const splitTx = await splitWallet(ctx);
  if (splitTx) log(`split the wallet into 7 UTxOs (${splitTx})`);

  // TESTNET FIXTURE tokens, minted by a script this wallet's key signs:
  // tUSD and tYES for the pools, tGOV for the DAO (D-42).
  const script: NativeScript = { type: "sig", keyHash: resolvePaymentKeyHash(ctx.address) };
  const policy = resolveNativeScriptHash(script);
  const tusdName = Buffer.from("tUSD").toString("hex");
  const yesName = Buffer.from("tYES").toString("hex");
  const govName = Buffer.from("tGOV").toString("hex");
  const tusd = { policy, name: tusdName };
  const tyes = { policy, name: yesName };
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const mintTx = await ctx.submit(
    await builder.build(
      [mint.native({ script, assets: { [tusdName]: 1_000_000_000_000n, [yesName]: 1_000_000_000n, [govName]: 1_000n } })],
      { payer: ctx.wallet },
    ),
  );
  log(`TESTNET FIXTURE tokens tUSD, tYES, tGOV under ${policy} (${mintTx})`);
  const fixtures = { [policy + tusdName]: "TESTNET FIXTURE", [policy + yesName]: "TESTNET FIXTURE", [policy + govName]: "TESTNET FIXTURE" };

  // Settings, unpaused, owned by this wallet's key. No protocol fee yet: the
  // treasury it goes to needs the price observation, which needs the pool,
  // which reads these Settings. Once the DAO exists, a Settings proposal sets
  // the fee (D-39, D-43).
  const protocolFeeBps = ctx.protocolFeeBps ?? 5n;
  const launch = await launchSettings({ ...wb, applyDelay: ctx.settingsDelayMs ?? 0, protocolFeeBps: 0n });
  const launchTx = await ctx.submit(launch.built);
  const protocolSettings = new ProtocolSettings({ ...wb, deployment: launch.deployment });
  const settingsRef = protocolSettings.ref;
  log(`settings ${settingsRef.address} (${launchTx})`);

  const deployment: Deployment = {
    network: networkName,
    deployedAt: new Date().toISOString(),
    wallet: ctx.address,
    fixtures: { ...fixtures, "price feed": "TESTNET FIXTURE (Ed25519 key, public half below)" },
    settings: { ...settingsRef, launchTx, deployment: launch.deployment },
    tokens: { tUSD: policy + tusdName, tYES: policy + yesName, tGOV: policy + govName, mintTx },
    dao: undefined as unknown as DaoRecord, // set below, once the observation exists
    pools: [],
  };
  const records: PoolRecord[] = [];

  const announce = async (pool: BinTidePool, seed: PoolRecord["seed"], refScripts: PoolRecord["refScripts"], operator = "") => {
    const state = await pool.poolState();
    const built = await announcePool(
      { provider: ctx.provider, network: ctx.network },
      {
        base: state.config.base,
        quote: state.config.quote,
        poolId: pool.poolId,
        seed,
        operator,
        refs: [refScripts.policy, refScripts.spend, refScripts.swap, ...(refScripts.stake ? [refScripts.stake] : [])],
      },
      state.utxo,
      ctx.wallet,
    );
    log(`announced ${pool.poolId} under its pair beacon (${await ctx.submit(built)})`);
  };

  // ---- ADA/tUSD: bins -5..5, ADA above the price, tUSD below.
  {
    // D-40: the ADA/tUSD bins stake; this wallet's key chooses the stake pool.
    const stake = { operator: resolvePaymentKeyHash(ctx.address) };
    const { pool, seed, refScripts, deployTx, epoch } = await deployPool(ctx, settingsRef, stake);
    const config: PoolConfig = {
      base: ADA,
      quote: tusd,
      basePriceNum: ctx.pyth?.price ?? 400_000_000_000n, // tUSD per ADA: Pyth's live price, else 0.40
      stepBps: 50n,
      feeBps: 30n,
      minIndex: -200,
      maxIndex: 200,
      minFirstDeposit: 1_000_000n * S,
      lockedShares: 1_000n,
      maxBinsPerSwap: 20,
      binRent: 2_000_000n,
    };
    const txs: Record<string, string> = { deployScripts: deployTx };
    txs.createPool = await ctx.submit(await pool.createPool(config, 0));
    if (ctx.stakePool) {
      txs.delegate = await ctx.submit(await pool.delegate(ctx.stakePool));
      log(`ADA/tUSD bins delegated to ${ctx.stakePool} (${txs.delegate})`);
    }
    for (const i of [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5]) txs[`addBin${i}`] = await ctx.submit(await pool.addBin(i));
    // D-46: ADA goes into staked bins after this epoch's sweep (of nothing,
    // for new bins); `depositSwept` runs it first when needed.
    for (const i of [0, 1, 2, 3, 4, 5]) txs[`deposit${i}`] = await depositSwept(ctx, pool, i, 20_000_000n, 0n, txs);
    for (const i of [-5, -4, -3, -2, -1]) txs[`deposit${i}`] = await ctx.submit(await pool.deposit(i, 0n, 8_000_000n));
    log(`ADA/tUSD pool ${pool.poolId} at ${pool.address}`);

    const obsParams = { seed: ref(await seedUtxo(ctx)), ...DEMO_OBSERVATION };
    const obs = new BinTideObservation(wb, pool, obsParams);
    const obsTx = await ctx.submit((await obs.create()).built);
    log(`observation ${obs.address} (${obsTx})`);

    const coverSeed = ref(await seedUtxo(ctx));
    const pyth = ctx.pyth ? { statePolicy: ctx.pyth.statePolicy, baseFeedId: ctx.pyth.baseFeedId } : undefined;
    const cover = new BinTideCover(wb, pool, obs, coverSeed, {
      poolId: pool.poolId,
      observationHash: obs.script.hash,
      feedKey: ctx.feedKey.publicKeyHex,
      ...DEMO_COVER,
      graceMs: ctx.graceMs,
      // D-45: underwriters' ADA stays staked; this wallet's key chooses the pool.
      stakeOperator: stake.operator,
      ...(pyth ? { pyth } : {}),
    });
    const coverTx = await ctx.submit(await cover.create());
    if (ctx.stakePool) {
      txs.delegateCover = await ctx.submit(await cover.delegate(ctx.stakePool));
      log(`cover pool capital delegated to ${ctx.stakePool} (${txs.delegateCover})`);
    }
    const depositTx = await ctx.submit((await cover.underwriterDeposit(200_000_000n)).built);
    // TESTNET FIXTURE price: the pool's observed price (ADA in tUSD), as lovelace per unit.
    const o = (await obs.fetch()).datum;
    const feed = signFeed(ctx.feedKey, pool.poolId, S, (S * S) / o.lastPrice, BigInt(await chainTime(ctx.provider)));
    const feedAt = feedAddress(ctx.feedKey.publicKeyHex);
    const feedTx = await ctx.submit(await cover.publishFeed(feed, feedAt));
    log(`cover pool ${cover.address} (${coverTx}); 200 ADA underwritten (${depositTx}); fixture price (${feedTx})`);

    // D-42, D-43: the DAO (library stake/proposal/vote validators) and its
    // treasury, which pays this pool's feed updaters a capped rebate.
    const daoLaunch = await BinTideDao.launch(wb, {
      govToken: { policy, name: govName },
      thresholds: DEMO_DAO_THRESHOLDS,
      timings: ctx.daoTimings ?? { draftLength: 600_000, votingLength: 600_000, tallyLength: 600_000 },
      feed: { observationHash: obs.script.hash, ...DEMO_FEED_REBATE, ...(ctx.feedRebate ?? {}) },
    });
    const daoTx = await ctx.submit(daoLaunch.built);
    const dao = new BinTideDao(wb, daoLaunch.deployment);
    log(`DAO settings ${dao.scripts.settingsPolicy}, treasury ${dao.treasuryAddress} (${daoTx})`);
    deployment.dao = {
      ...daoToRecord(daoLaunch.deployment),
      launchTx: daoTx,
      treasuryAddress: dao.treasuryAddress,
      treasuryHash: dao.scripts.treasuryHash,
      proposalHash: dao.scripts.proposalHash,
      stakeHash: dao.scripts.stakeHash,
      voteHash: dao.scripts.voteHash,
      keepHash: dao.scripts.keepHash,
    };

    // D-39: the protocol fee (default 5 bps) to the DAO treasury, through the
    // Settings module's propose and apply.
    if (protocolFeeBps > 0n) {
      const proposal = await protocolSettings.propose({ paused: false, protocolFeeBps, feeTo: treasuryFeeCredential(daoLaunch.deployment), cover: DEMO_COVER_TERMS });
      txs.proposeFee = await ctx.submit(proposal.built);
      await waitForChain(ctx.provider, proposal.applyAfter + 1_000);
      txs.applyFee = await ctx.submit(await protocolSettings.apply());
      log(`protocol fee ${protocolFeeBps} bps to the treasury (${txs.proposeFee}, ${txs.applyFee})`);
    }

    // D-50: announce the pool under its pair beacon.
    await announce(pool, seed, refScripts, stake.operator);
    // D-51: register the pool's depth guard, so checkouts enforce their floor.
    const guardTx = await new TxBuilder({ network: ctx.network, provider: ctx.provider }).build(
      [depthGuardRegistration(obs.script.hash)],
      { payer: ctx.wallet },
    );
    txs.registerDepthGuard = await ctx.submit(guardTx);

    records.push({
      depthGuard: true,
      name: "ADA/tUSD",
      seed,
      settings: settingsRef,
      refScripts,
      stake,
      epoch,
      observation: obsParams,
      cover: {
        seed: coverSeed,
        feedKey: ctx.feedKey.publicKeyHex,
        feedAddress: feedAt,
        params: { graceMs: ctx.graceMs.toString() },
        stakeOperator: stake.operator,
        ...(pyth ? { pyth } : {}),
      },
      fixtures,
    });
    deployment.pools.push({
      name: "ADA/tUSD",
      poolId: pool.poolId,
      address: pool.address,
      binAddress: pool.binAddress,
      stakeScriptHash: pool.scripts.stakeHash,
      rewardAddress: pool.rewardAddress,
      stakePool: ctx.stakePool,
      swapScriptHash: pool.scripts.swapHash,
      seed,
      refScripts,
      txs,
      observation: { scriptHash: obs.script.hash, address: obs.address, createTx: obsTx },
      cover: { scriptHash: cover.script.hash, address: cover.address, feedKey: ctx.feedKey.publicKeyHex, feedAddress: feedAt, createTx: coverTx, depositTx, feedTx },
    });
  }

  // ---- tYES/tUSD: the prediction market. 50% at index 0, 10% steps.
  {
    const { pool, seed, refScripts, deployTx } = await deployPool(ctx, settingsRef);
    const config: PoolConfig = {
      base: tyes,
      quote: tusd,
      basePriceNum: 500_000_000_000n,
      stepBps: 1_000n,
      feeBps: 30n,
      minIndex: -7,
      maxIndex: 7,
      minFirstDeposit: 1_000_000n * S,
      lockedShares: 1_000n,
      maxBinsPerSwap: 20,
      binRent: 2_000_000n,
    };
    const txs: Record<string, string> = { deployScripts: deployTx };
    txs.createPool = await ctx.submit(await pool.createPool(config, 0));
    for (const i of [-2, -1, 0, 1, 2]) txs[`addBin${i}`] = await ctx.submit(await pool.addBin(i));
    for (const i of [0, 1, 2]) txs[`deposit${i}`] = await ctx.submit(await pool.deposit(i, 10_000_000n, 0n));
    for (const i of [-2, -1]) txs[`deposit${i}`] = await ctx.submit(await pool.deposit(i, 0n, 5_000_000n));
    log(`tYES/tUSD pool ${pool.poolId} at ${pool.address}`);
    // D-50: announce the pool under its pair beacon.
    await announce(pool, seed, refScripts);
    records.push({ name: "tYES/tUSD", seed, settings: settingsRef, refScripts, fixtures });
    deployment.pools.push({ name: "tYES/tUSD", poolId: pool.poolId, address: pool.address, swapScriptHash: pool.scripts.swapHash, seed, refScripts, txs });
  }

  return { pools: records, deployment };
}

/** Wait until the chain's time reaches `ms` (polling the latest block). */
async function waitForChain(provider: DeployContext["provider"], ms: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if ((await chainTime(provider as never)) >= ms) return;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`the chain did not reach ${ms} in time`);
}

/**
 * Deposit, first running this epoch's reward sweep when a staked bin needs it
 * (D-46, K-7). The sweep's hash is recorded in `txs` as `sweep<epoch>`.
 */
export async function depositSwept(
  ctx: Pick<DeployContext, "submit">,
  pool: BinTidePool,
  index: number,
  dx: bigint,
  dy: bigint,
  txs?: Record<string, string>,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ctx.submit(await pool.deposit(index, dx, dy));
    } catch (e) {
      if (!(e instanceof SweepNeeded) || attempt >= 2) throw e;
      const sweepTx = await ctx.submit((await pool.sweep()).built);
      if (txs) txs[`sweep${Object.keys(txs).filter((k) => k.startsWith("sweep")).length}`] = sweepTx;
    }
  }
}

/** TESTNET FIXTURE: publish a new signed price for a pool, as `quotePerBase` (scaled 10^12). */
export async function publishPrice(ctx: Pick<DeployContext, "provider" | "submit" | "address" | "feedKey">, cover: BinTideCover, quotePerBase: bigint): Promise<string> {
  const feed = signFeed(ctx.feedKey, cover.params.poolId, S, (S * S) / quotePerBase, BigInt(await chainTime(ctx.provider)));
  return ctx.submit(await cover.publishFeed(feed, feedAddress(ctx.feedKey.publicKeyHex)));
}
