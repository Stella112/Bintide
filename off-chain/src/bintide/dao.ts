// The protocol treasury and the DAO that governs it (decision D-42).
//
// The protocol fee (D-39) is paid to Settings' `fee_to`; here that is the
// `treasury` script of this repo, which lets nothing out except through a
// vote of the contracts library's DAO (stake, proposal and vote validators,
// precompiled in @contracts-library/meshjs, like Settings):
//
//   1. holders of the governance token (tGOV, a TESTNET FIXTURE) lock it in
//      stake positions;
//   2. a holder with at least the `create` threshold proposes a payout: two
//      options, "keep" (`treasury_keep`) and "pay `to` `lovelace`"
//      (`treasury_payout`, parameterised by those terms);
//   3. the draft is accepted, positions vote, the voting stage ends, the
//      votes are tallied;
//   4. anyone closes the poll: if "pay" won above the `execute` threshold,
//      the same transaction spends the treasury, pays `to` and returns the
//      rest to the treasury (INVARIANTS T-1 to T-4).
//
// A vote approves a script hash. `proposalView` recomputes the hashes of the
// two treasury effects from the terms a proposal claims and says whether
// they match, so a voter never has to trust the proposer's description.

import {
  applyParamsToScript,
  builtinByteString,
  type BuiltTx,
  certificate,
  mConStr0,
  deserializeAddress,
  deserializeDatum,
  integer,
  list,
  output,
  type PartEntry,
  type PlutusScript,
  pubKeyAddress,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  spend,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  acceptDraftParts,
  createProposalParts,
  createStakePositionParts,
  daoSettingsToData,
  endProposalParts,
  endVotingStageParts,
  launchParts,
  nftNameFromRef,
  proposalScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  slotStart,
  stakeScript,
  tallyParts,
  voteParts,
  voteScript,
  type Credential,
  type ProposalDatum,
  type ProposalThresholds,
  type ProposalTimingConfig,
  type StakePositionDatum,
} from "@contracts-library/meshjs";
import { findValidator, LANGUAGE_VERSION } from "../contract.js";
import { bundledBlueprint } from "../blueprint.generated.js";
import { chainTime, settingsParams, type FeeCredential } from "../settings.js";
import { amountOf, unitOf, valueOf, type BinTideInput, type BinTidePool, type OutRef } from "./pool.js";
import type { BinTideObservation } from "./observation.js";

/** What identifies a deployed DAO. Everything else is derived from it. */
export type DaoDeployment = {
  /** The DAO's own Settings instance (seed UTxO and the key that may change it). */
  settings: { seedUtxo: OutRef; authKeyHash: string; applyDelay: number };
  /** The governance token (TESTNET FIXTURE). */
  govToken: { policy: string; name: string };
  thresholds: ProposalThresholds;
  timings: ProposalTimingConfig;
  /**
   * D-43: the feed rebate. A transaction that updates the pool's price
   * observation (`observationHash`) at least `minIntervalMs` after its last
   * update may take up to `rebate` lovelace from the treasury, without a vote.
   */
  feed: FeedRebate;
};

export type FeedRebate = { observationHash: string; rebate: bigint; minIntervalMs: number };

/** Demo feed rebate: 0.5 ADA at most once every 10 minutes. */
export const DEMO_FEED_REBATE = { rebate: 500_000n, minIntervalMs: 600_000 } as const;

/** D-47: a treasury ladder: `amount` of `asset` spread over `bins` of the pool `poolId`. */
export type LadderTerms = { poolId: string; asset: { policy: string; name: string }; amount: bigint; bins: number[] };

export type DaoScripts = {
  settings: PlutusScript;
  settingsPolicy: string;
  stake: PlutusScript;
  stakeHash: string;
  proposal: PlutusScript;
  proposalHash: string;
  vote: PlutusScript;
  voteHash: string;
  treasury: PlutusScript;
  treasuryHash: string;
  keep: PlutusScript;
  keepHash: string;
};

/** A DaoDeployment as JSON (amounts as strings), with what a reader needs to find it. */
export type DaoRecord = {
  settings: DaoDeployment["settings"];
  govToken: DaoDeployment["govToken"];
  thresholds: Record<keyof ProposalThresholds, string>;
  timings: ProposalTimingConfig;
  launchTx?: string;
  treasuryAddress?: string;
  treasuryHash?: string;
  proposalHash?: string;
  stakeHash?: string;
  voteHash?: string;
  keepHash?: string;
  feed: { observationHash: string; rebate: string; minIntervalMs: number };
};

export function daoToRecord(d: DaoDeployment): DaoRecord {
  const t = d.thresholds;
  return {
    settings: d.settings,
    govToken: d.govToken,
    thresholds: { create: `${t.create}`, cosign: `${t.cosign}`, accept: `${t.accept}`, vote: `${t.vote}`, execute: `${t.execute}` },
    timings: d.timings,
    feed: { observationHash: d.feed.observationHash, rebate: d.feed.rebate.toString(), minIntervalMs: d.feed.minIntervalMs },
  };
}

export function daoFromRecord(r: DaoRecord): DaoDeployment {
  const t = r.thresholds;
  return {
    settings: r.settings,
    govToken: r.govToken,
    thresholds: { create: BigInt(t.create), cosign: BigInt(t.cosign), accept: BigInt(t.accept), vote: BigInt(t.vote), execute: BigInt(t.execute) },
    timings: r.timings,
    feed: { observationHash: r.feed.observationHash, rebate: BigInt(r.feed.rebate), minIntervalMs: r.feed.minIntervalMs },
  };
}

/** Thresholds and timings for a demo: 100 tGOV to propose, 500 tGOV of "yes" to pay. */
export const DEMO_DAO_THRESHOLDS: ProposalThresholds = { create: 100n, cosign: 1n, accept: 100n, vote: 1n, execute: 500n };

const plutus = (code: string): PlutusScript => ({ code, version: LANGUAGE_VERSION });
const hashOf = (s: PlutusScript) => resolveScriptHash(s.code, s.version);

function blueprint() {
  if (!bundledBlueprint) throw new Error("no blueprint bundled: run `just build` first");
  return bundledBlueprint;
}

export function daoScripts(d: DaoDeployment): DaoScripts {
  const settings = settingsScript(settingsParams({ ...d.settings }));
  const settingsPolicy = hashOf(settings);
  const params = {
    stakeTokenPolicy: d.govToken.policy,
    stakeTokenName: d.govToken.name,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const stake = stakeScript(params);
  const proposal = proposalScript(params);
  const vote = voteScript(params);
  const proposalHash = hashOf(proposal);
  const treasury = plutus(
    applyParamsToScript(
      findValidator(blueprint(), "treasury.treasury.spend"),
      [builtinByteString(proposalHash), builtinByteString(d.feed.observationHash), integer(Number(d.feed.rebate)), integer(d.feed.minIntervalMs)],
      "JSON",
    ),
  );
  const treasuryHash = hashOf(treasury);
  const keep = plutus(
    applyParamsToScript(findValidator(blueprint(), "treasury_keep.withdraw"), [builtinByteString(proposalHash), builtinByteString(treasuryHash)], "JSON"),
  );
  return {
    settings,
    settingsPolicy,
    stake,
    stakeHash: hashOf(stake),
    proposal,
    proposalHash,
    vote,
    voteHash: hashOf(vote),
    treasury,
    treasuryHash,
    keep,
    keepHash: hashOf(keep),
  };
}

/** D-47: the treasury-ladder effect of the DAO in `d` for `t`. */
export function ladderScript(d: DaoDeployment | DaoScripts, t: LadderTerms): PlutusScript {
  const s = "treasuryHash" in d ? d : daoScripts(d);
  return plutus(
    applyParamsToScript(
      findValidator(blueprint(), "treasury_ladder.withdraw"),
      [
        builtinByteString(s.proposalHash),
        builtinByteString(s.treasuryHash),
        builtinByteString(t.poolId),
        builtinByteString(t.asset.policy),
        builtinByteString(t.asset.name),
        integer(Number(t.amount)),
        list(t.bins.map((b) => integer(b))),
      ],
      "JSON",
    ),
  );
}

/** Split `amount` over `n` bins: equal parts, the remainder to the first. */
export function splitLadder(amount: bigint, n: number): bigint[] {
  const each = amount / BigInt(n);
  return Array.from({ length: n }, (_, i) => (i === 0 ? amount - each * BigInt(n - 1) : each));
}

/** The "pay `to` `lovelace`" effect of the DAO in `d`. */
export function payoutScript(d: DaoDeployment | DaoScripts, to: string, lovelace: bigint): PlutusScript {
  const s = "treasuryHash" in d ? d : daoScripts(d);
  return plutus(
    applyParamsToScript(
      findValidator(blueprint(), "treasury_payout.withdraw"),
      [builtinByteString(s.proposalHash), builtinByteString(s.treasuryHash), builtinByteString(to), integer(Number(lovelace))],
      "JSON",
    ),
  );
}

/** Settings' `fee_to` for a DAO treasury. */
export function treasuryFeeCredential(d: DaoDeployment): FeeCredential {
  return { kind: "script", hash: daoScripts(d).treasuryHash };
}

// ------------------------------------------------------------- decoding

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const int = (j: J) => BigInt(j.int);
const cred = (j: J): Credential => ({ kind: Number(j.constructor) === 0 ? "key" : "script", hash: j.fields[0].bytes });

export function decodeStakePosition(cbor: string): StakePositionDatum {
  const j: J = deserializeDatum(cbor);
  const del = j.fields[1];
  return {
    owner: cred(j.fields[0]),
    delegatee: Number(del.constructor) === 0 ? cred(del.fields[0]) : null,
    locks: j.fields[2].list.map((l: J) => ({ proposalId: l.fields[0].bytes, unlockTime: Number(l.fields[1].int), stake: int(l.fields[2]) })),
  };
}

export function decodeProposal(cbor: string): ProposalDatum {
  const j: J = deserializeDatum(cbor);
  const [t, c, start, status, results] = j.fields;
  const st = Number(status.constructor);
  return {
    thresholds: { create: int(t.fields[0]), cosign: int(t.fields[1]), accept: int(t.fields[2]), vote: int(t.fields[3]), execute: int(t.fields[4]) },
    timingConfig: { draftLength: Number(c.fields[0].int), votingLength: Number(c.fields[1].int), tallyLength: Number(c.fields[2].int) },
    startTime: Number(start.int),
    status:
      st === 0
        ? { kind: "Draft", cosigningStake: int(status.fields[0]) }
        : st === 1
          ? { kind: "Voting" }
          : { kind: "Tally", votes: status.fields[0].list.map(int) },
    results: results.list.map((r: J) => r.bytes as string),
  };
}

function decodeVote(cbor: string) {
  const j: J = deserializeDatum(cbor);
  return { stakeOwner: cred(j.fields[0]), proposal: j.fields[1].bytes as string, votedOption: Number(j.fields[2].int), stake: int(j.fields[3]) };
}

// ------------------------------------------------------------- views

export type StakePosition = { utxo: UTxO; datum: StakePositionDatum; stake: bigint };

export type ProposalView = {
  id: string;
  utxo: UTxO;
  datum: ProposalDatum;
  stage: "draft" | "voting" | "tally" | "closable";
  draftEnd: number;
  votingEnd: number;
  tallyEnd: number;
  /** The terms this proposal was built for, if its option hashes match them. */
  options: { index: number; hash: string; meaning: string }[];
  /** True when every option is a treasury effect of this DAO with the terms shown. */
  recognised: boolean;
};

/**
 * The library sets some upper bounds at a stage's end. The ledger refuses a
 * script transaction whose upper bound lies past its safe time horizon
 * (`TimeTranslationPastHorizon`, seen on the devnet), so cap it at `cap`: the
 * validators only need it at or before the stage's end.
 */
function capUntil(parts: PartEntry[], cap: number): PartEntry[] {
  return parts.map((p) => {
    if (Array.isArray(p)) return capUntil(p, cap);
    const v = p as { kind?: string; from?: number; until?: number };
    if (v && v.kind === "validity" && v.until !== undefined && v.until > cap) {
      return validity({ ...(v.from !== undefined ? { from: v.from } : {}), until: cap });
    }
    return p;
  });
}

const ref = (u: UTxO): OutRef => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });

export class BinTideDao {
  readonly scripts: DaoScripts;
  private readonly builder: TxBuilder;
  private readonly networkId: 0 | 1;

  constructor(
    private readonly input: BinTideInput,
    readonly deployment: DaoDeployment,
  ) {
    this.scripts = daoScripts(deployment);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId = typeof input.network === "string" ? (input.network === "mainnet" ? 1 : 0) : 0;
  }

  /**
   * The DAO's Settings, launched from a wallet UTxO (the seed); the key that
   * signs may later change thresholds through Settings' propose and apply.
   */
  static async launch(
    input: BinTideInput,
    args: { govToken: DaoDeployment["govToken"]; thresholds: ProposalThresholds; timings: ProposalTimingConfig; applyDelay?: number; feed: FeedRebate },
  ): Promise<{ built: BuiltTx; deployment: DaoDeployment }> {
    const builder = new TxBuilder({ network: input.network, provider: input.provider });
    const { utxos, changeAddress } = await builder.readPayer(input.wallet!);
    const seed = utxos[0];
    if (!seed) throw new Error("no UTxO in the wallet to seed the DAO's Settings");
    const authKeyHash = deserializeAddress(changeAddress).pubKeyHash;
    const deployment: DaoDeployment = {
      settings: { seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex }, authKeyHash, applyDelay: args.applyDelay ?? 0 },
      govToken: args.govToken,
      thresholds: args.thresholds,
      timings: args.timings,
      feed: args.feed,
    };
    const s = daoScripts(deployment);
    const networkId = typeof input.network === "string" && input.network === "mainnet" ? 1 : 0;
    const parts = [
      ...launchParts({
        script: s.settings,
        seedUtxo: toMeshUtxo(seed),
        datum: {
          current: daoSettingsToData({
            thresholds: args.thresholds,
            timings: args.timings,
            stakeValidator: s.stakeHash,
            proposalValidator: s.proposalHash,
            voteValidator: s.voteHash,
          }),
          next: null,
          nextApply: null,
        },
        applyAuth: { kind: "key", hash: authKeyHash },
        networkId,
        // The DAO settings datum (three hashes and eight numbers) needs more
        // than the library's 1.5 ADA default: 1,659,350 lovelace on the devnet.
        minUtxoLovelace: 2_000_000n,
      }),
      // T-4: the "keep" effect's reward account, once per DAO.
      certificate.stakeRegistration({
        stake: { type: "SCRIPT", value: s.keepHash },
        witness: { plutus: { code: s.keep.code, version: s.keep.version }, redeemer: { data: mConStr0([]) } },
      }),
    ];
    return { built: await builder.build(parts, { payer: input.wallet! }), deployment };
  }

  get treasuryAddress(): string {
    return serializeAddressObj(scriptAddress(this.scripts.treasuryHash), this.networkId);
  }

  private get stakeAddress(): string {
    return serializeAddressObj(scriptAddress(this.scripts.stakeHash), this.networkId);
  }

  private get proposalAddress(): string {
    return serializeAddressObj(scriptAddress(this.scripts.proposalHash), this.networkId);
  }

  private get voteAddress(): string {
    return serializeAddressObj(scriptAddress(this.scripts.voteHash), this.networkId);
  }

  private get govUnit(): string {
    return this.deployment.govToken.policy + this.deployment.govToken.name;
  }

  private async settingsUtxo(): Promise<UTxO> {
    const address = serializeAddressObj(scriptAddress(this.scripts.settingsPolicy), this.networkId);
    const [u] = await this.input.provider.fetchAddressUTxOs(address, this.scripts.settingsPolicy + SETTINGS_TOKEN_NAME);
    if (!u) throw new Error(`the DAO's Settings are not at ${address}`);
    return u;
  }

  /** What the treasury holds, by unit. */
  async treasury(): Promise<{ utxos: number; assets: Record<string, bigint> }> {
    const us = await this.input.provider.fetchAddressUTxOs(this.treasuryAddress);
    const assets: Record<string, bigint> = {};
    for (const u of us) for (const a of u.output.amount) assets[a.unit] = (assets[a.unit] ?? 0n) + BigInt(a.quantity);
    return { utxos: us.length, assets };
  }

  async positions(ownerKeyHash?: string): Promise<StakePosition[]> {
    const us = await this.input.provider.fetchAddressUTxOs(this.stakeAddress);
    return us
      .filter((u) => u.output.plutusData && u.output.amount.some((a) => a.unit.startsWith(this.scripts.stakeHash)))
      .map((u) => ({
        utxo: u,
        datum: decodeStakePosition(u.output.plutusData!),
        stake: BigInt(u.output.amount.find((a) => a.unit === this.govUnit)?.quantity ?? "0"),
      }))
      .filter((p) => !ownerKeyHash || p.datum.owner.hash === ownerKeyHash);
  }

  async proposals(now?: number): Promise<ProposalView[]> {
    const t = now ?? (await chainTime(this.input.provider));
    const us = await this.input.provider.fetchAddressUTxOs(this.proposalAddress);
    return us
      .filter((u) => u.output.plutusData && u.output.amount.some((a) => a.unit.startsWith(this.scripts.proposalHash)))
      .map((u) => this.proposalView(u, t));
  }

  async proposal(id: string, now?: number): Promise<ProposalView> {
    const p = (await this.proposals(now)).find((v) => v.id === id);
    if (!p) throw new Error(`no open proposal ${id}`);
    return p;
  }

  private proposalView(u: UTxO, now: number): ProposalView {
    const datum = decodeProposal(u.output.plutusData!);
    const id = u.output.amount.find((a) => a.unit.startsWith(this.scripts.proposalHash))!.unit.slice(56);
    const draftEnd = datum.startTime + datum.timingConfig.draftLength;
    const votingEnd = draftEnd + datum.timingConfig.votingLength;
    const tallyEnd = votingEnd + datum.timingConfig.tallyLength;
    const stage = datum.status.kind === "Draft" ? "draft" : datum.status.kind === "Voting" ? "voting" : now >= tallyEnd ? "closable" : "tally";
    const terms = this.claimedTerms.get(id);
    const options = datum.results.map((hash, index) => ({
      index,
      hash,
      meaning:
        hash === this.scripts.keepHash
          ? "keep the treasury"
          : terms && "to" in terms && hash === hashOf(payoutScript(this.scripts, terms.to, terms.lovelace))
            ? `pay ${terms.lovelace} lovelace to key ${terms.to}`
            : terms && "bins" in terms && hash === hashOf(ladderScript(this.scripts, terms))
              ? `ladder ${terms.amount} of ${terms.asset.policy}${terms.asset.name} into bins ${terms.bins.join(", ")} of pool ${terms.poolId}; shares back to the treasury`
              : "UNRECOGNISED script: do not vote for it unless you have checked it",
    }));
    return { id, utxo: u, datum, stage, draftEnd, votingEnd, tallyEnd, options, recognised: options.every((o) => !o.meaning.startsWith("UNRECOGNISED")) };
  }

  /** The terms a proposal claims (from its proposer or an indexer); checked against its hashes. */
  private readonly claimedTerms = new Map<string, { to: string; lovelace: bigint } | LadderTerms>();
  claimTerms(proposalId: string, terms: { to: string; lovelace: bigint } | LadderTerms) {
    this.claimedTerms.set(proposalId, terms);
  }

  // ------------------------------------------------------- transactions

  /** Lock `amount` tGOV in a new stake position owned by the payer's key. */
  async openPosition(amount: bigint, payer: string): Promise<BuiltTx> {
    const owner = deserializeAddress(payer).pubKeyHash;
    const seed = (await this.input.provider.fetchAddressUTxOs(payer)).find((u) => !u.output.amount.some((a) => a.unit === this.govUnit) && BigInt(u.output.amount[0]!.quantity) > 3_000_000n);
    if (!seed) throw new Error("need a UTxO without tGOV to seed the position");
    return this.builder.build(
      createStakePositionParts({
        script: this.scripts.stake,
        seedUtxo: seed,
        owner: { keyHash: owner },
        datum: { owner: { kind: "key", hash: owner }, delegatee: null, locks: [] },
        stakedTokens: [{ unit: this.govUnit, quantity: amount.toString() }],
        networkId: this.networkId,
      }),
      { payer },
    );
  }

  /**
   * Propose paying `lovelace` from the treasury to key `to`: option 0 keeps
   * the treasury, option 1 pays. Registers the payout effect's reward account
   * (T-4). The proposal id is the hash of the position's out ref.
   */
  async proposePayout(position: StakePosition, to: string, lovelace: bigint, payer: string): Promise<{ built: BuiltTx; proposalId: string }> {
    const now = await chainTime(this.input.provider);
    const payout = payoutScript(this.scripts, to, lovelace);
    const results = [this.scripts.keepHash, hashOf(payout)];
    return this.propose(position, results, now, payer, payout, { to, lovelace });
  }

  /** D-47: propose a treasury ladder; option 0 keeps the treasury. */
  async proposeLadder(position: StakePosition, terms: LadderTerms, payer: string): Promise<{ built: BuiltTx; proposalId: string }> {
    if (terms.amount <= 0n || terms.bins.length === 0) throw new Error("a ladder needs an amount and at least one bin");
    const now = await chainTime(this.input.provider);
    const effect = ladderScript(this.scripts, terms);
    return this.propose(position, [this.scripts.keepHash, hashOf(effect)], now, payer, effect, terms);
  }

  /** The treasury's UTxOs and their total. */
  private async treasuryHoldings(): Promise<{ held: UTxO[]; total: Record<string, bigint> }> {
    const held = await this.input.provider.fetchAddressUTxOs(this.treasuryAddress);
    const total: Record<string, bigint> = {};
    for (const u of held) for (const a of u.output.amount) total[a.unit] = (total[a.unit] ?? 0n) + BigInt(a.quantity);
    return { held, total };
  }

  /**
   * D-47: close a ladder poll. When the ladder won above `execute`, the
   * treasury's `amount` goes into the approved bins of `pool` (one-sided, by
   * the pool's own deposit rules) and the shares come back to the treasury
   * (T-6). Otherwise it closes as `execute` would.
   */
  async executeLadder(proposalId: string, terms: LadderTerms, pool: BinTidePool, payer: string): Promise<BuiltTx> {
    const p = await this.proposal(proposalId);
    const effect = ladderScript(this.scripts, terms);
    const won = this.winner(p);
    if (won === null || won === 0) return this.execute(proposalId, { to: "", lovelace: 0n }, payer);
    if (hashOf(effect) !== p.datum.results[won]) throw new Error("these terms are not the winning option's");
    if (terms.poolId !== pool.poolId) throw new Error("the ladder names another pool");
    const state = await pool.poolState();
    const unit = terms.asset.policy === "" ? "lovelace" : terms.asset.policy + terms.asset.name;
    const isQuote = unitOf(state.config.quote) === unit;
    const isBase = unitOf(state.config.base) === unit;
    if (!isQuote && !isBase) throw new Error("the ladder's asset is not one of the pool's");
    const amounts = splitLadder(terms.amount, terms.bins.length);
    const { parts, minted } = await pool.ladderParts(
      terms.bins.map((index, k) => ({ index, dx: isBase ? amounts[k]! : 0n, dy: isQuote ? amounts[k]! : 0n })),
    );
    const { held, total } = await this.treasuryHoldings();
    if ((total[unit] ?? 0n) < terms.amount) throw new Error(`the treasury holds ${total[unit] ?? 0n} of ${unit}, less than the ladder's ${terms.amount}`);
    total[unit] = total[unit]! - terms.amount;
    for (const [u, q] of Object.entries(minted)) total[u] = (total[u] ?? 0n) + q;
    const back = Object.entries(total)
      .filter(([, q]) => q > 0n)
      .map(([u, q]) => ({ unit: u, quantity: q.toString() }));
    const validFrom = slotStart(this.builder, p.tallyEnd + 1_000);
    return this.builder.build(
      [
        endProposalParts({ script: this.scripts.proposal, proposalUtxo: p.utxo, datum: p.datum, validFrom, winnerEffect: { script: effect } }),
        held.map((u) => spend.plutus({ utxo: u, script: this.scripts.treasury, redeemer: { data: mConStr0([]) }, datum: "none" })),
        ...parts,
        output({ address: this.treasuryAddress, value: back }),
      ],
      { payer },
    );
  }

  /** The winning option of a tallied poll that executes, or null. */
  private winner(p: ProposalView): number | null {
    if (p.datum.status.kind !== "Tally") throw new Error("not tallied");
    const votes = p.datum.status.votes;
    const best = votes.reduce((b, v, i) => (v > votes[b]! ? i : b), 0);
    const strict = votes.filter((v) => v === votes[best]).length === 1;
    return strict && votes[best]! >= p.datum.thresholds.execute ? best : null;
  }

  /**
   * D-43, T-5: update the pool's price observation and, when at least
   * `minIntervalMs` has passed since its last update, take the feed rebate
   * from the treasury (the payer's change receives it). Without a vote.
   */
  async updateFeed(observation: BinTideObservation, payer: string): Promise<{ built: BuiltTx; rebate: bigint }> {
    if (observation.script.hash !== this.deployment.feed.observationHash) throw new Error("this DAO's rebate is for another observation");
    const { parts, datum, previous } = await observation.updateParts();
    const elapsed = Number(datum.lastUpdate - previous.lastUpdate);
    const rebate = this.deployment.feed.rebate;
    const { held } = await this.treasuryHoldings();
    // One treasury UTxO that can give the rebate and keep its minimum ADA.
    const source = held.find((u) => amountOf(u, "lovelace") >= rebate + 2_000_000n);
    if (elapsed < this.deployment.feed.minIntervalMs || !source) {
      return { built: await this.builder.build(parts, { payer }), rebate: 0n };
    }
    const back = valueOf(source);
    back.lovelace = back.lovelace! - rebate;
    return {
      built: await this.builder.build(
        [
          ...parts,
          spend.plutus({ utxo: source, script: this.scripts.treasury, redeemer: { data: mConStr0([]) }, datum: "none" }),
          output({ address: this.treasuryAddress, value: back }),
        ],
        { payer },
      ),
      rebate,
    };
  }

  private draft(stake: bigint, results: string[]): ProposalDatum {
    return {
      thresholds: this.deployment.thresholds,
      timingConfig: this.deployment.timings,
      startTime: 0,
      status: { kind: "Draft", cosigningStake: stake },
      results,
    };
  }

  private async propose(
    position: StakePosition,
    results: string[],
    now: number,
    payer: string,
    payout: PlutusScript,
    terms: { to: string; lovelace: bigint } | LadderTerms,
  ): Promise<{ built: BuiltTx; proposalId: string }> {
    const proposalId = nftNameFromRef(position.utxo.input);
    const validUntil = slotStart(this.builder, now + 120_000);
    const parts = [
      ...createProposalParts({
        proposalScript: this.scripts.proposal,
        stakeScript: this.scripts.stake,
        stakeUtxo: position.utxo,
        stakeDatum: { ...position.datum, locks: [{ proposalId, unlockTime: 0, stake: position.stake }, ...position.datum.locks] },
        settingsUtxo: await this.settingsUtxo(),
        proposalDatum: this.draft(position.stake, results),
        validFrom: slotStart(this.builder, now - 60_000),
        validUntil,
        networkId: this.networkId,
      }),
      certificate.stakeRegistration({
        stake: { type: "SCRIPT", value: hashOf(payout) },
        witness: { plutus: { code: payout.code, version: payout.version }, redeemer: { data: mConStr0([]) } },
      }),
    ];
    this.claimTerms(proposalId, terms);
    return { built: await this.builder.build(parts, { payer }), proposalId };
  }

  /** Draft to Voting (the proposer's stake already meets `accept`). */
  async accept(proposalId: string, payer: string): Promise<BuiltTx> {
    const p = await this.proposal(proposalId);
    const cap = slotStart(this.builder, (await chainTime(this.input.provider)) + 60_000);
    return this.builder.build(
      capUntil(acceptDraftParts({ script: this.scripts.proposal, proposalUtxo: p.utxo, datum: p.datum, continuationDatum: { ...p.datum, status: { kind: "Voting" } } }), cap),
      { payer },
    );
  }

  /** Vote `option` with a whole position (its owner signs). */
  async vote(position: StakePosition, proposalId: string, option: number, payer: string): Promise<BuiltTx> {
    const p = await this.proposal(proposalId);
    const now = await chainTime(this.input.provider);
    const validFrom = slotStart(this.builder, now - 60_000);
    const unlock = p.votingEnd;
    return this.builder.build(
      capUntil(voteParts({
        voteScript: this.scripts.vote,
        stakeScript: this.scripts.stake,
        stakeUtxo: position.utxo,
        stakeDatum: {
          ...position.datum,
          locks: [...position.datum.locks.filter((l) => l.unlockTime > validFrom), { proposalId, unlockTime: unlock, stake: position.stake }],
        },
        proposalUtxo: p.utxo,
        proposalDatum: p.datum,
        settingsUtxo: await this.settingsUtxo(),
        voteDatum: { stakeOwner: position.datum.owner, proposal: proposalId, votedOption: option, stake: position.stake },
        validFrom,
        networkId: this.networkId,
      }), slotStart(this.builder, now + 60_000)),
      { payer },
    );
  }

  /** Voting to Tally, once the voting stage has ended. */
  async endVoting(proposalId: string, payer: string): Promise<BuiltTx> {
    const p = await this.proposal(proposalId);
    return this.builder.build(
      endVotingStageParts({
        script: this.scripts.proposal,
        proposalUtxo: p.utxo,
        datum: p.datum,
        continuationDatum: { ...p.datum, status: { kind: "Tally", votes: p.datum.results.map(() => 0n) } },
        validFrom: slotStart(this.builder, p.votingEnd + 1_000),
      }),
      { payer },
    );
  }

  /** Count every vote cast on the proposal, refunding each vote's ADA to its owner's key. */
  async tally(proposalId: string, payer: string): Promise<BuiltTx> {
    const p = await this.proposal(proposalId);
    if (p.datum.status.kind !== "Tally") throw new Error("the voting stage has not ended");
    const votes = (await this.input.provider.fetchAddressUTxOs(this.voteAddress))
      .filter((u) => u.output.plutusData)
      .map((u) => ({ u, d: decodeVote(u.output.plutusData!) }))
      .filter((v) => v.d.proposal === proposalId);
    if (!votes.length) throw new Error("no votes to tally");
    const counted = [...p.datum.status.votes];
    for (const v of votes) counted[v.d.votedOption] = (counted[v.d.votedOption] ?? 0n) + v.d.stake;
    const cap = slotStart(this.builder, (await chainTime(this.input.provider)) + 60_000);
    return this.builder.build(
      capUntil(tallyParts({
        script: this.scripts.proposal,
        proposalUtxo: p.utxo,
        settingsUtxo: await this.settingsUtxo(),
        datum: p.datum,
        continuationDatum: { ...p.datum, status: { kind: "Tally", votes: counted } },
        voteScript: this.scripts.vote,
        votes: votes.map((v) => ({
          voteUtxo: v.u,
          ownerAddress: serializeAddressObj(
            v.d.stakeOwner.kind === "key" ? pubKeyAddress(v.d.stakeOwner.hash) : scriptAddress(v.d.stakeOwner.hash),
            this.networkId,
          ),
        })),
      }), cap),
      { payer },
    );
  }

  /**
   * Close the poll after the tally window. When "pay" won above `execute`,
   * the same transaction spends every treasury UTxO, pays `to` and returns the
   * rest to the treasury; when "keep" won it runs and the treasury stays.
   */
  async execute(proposalId: string, terms: { to: string; lovelace: bigint }, payer: string): Promise<BuiltTx> {
    const p = await this.proposal(proposalId);
    if (p.datum.status.kind !== "Tally") throw new Error("not tallied");
    const votes = p.datum.status.votes;
    const best = votes.reduce((b, v, i) => (v > votes[b]! ? i : b), 0);
    const strict = votes.filter((v) => v === votes[best]).length === 1;
    const executes = strict && votes[best]! >= p.datum.thresholds.execute;
    const validFrom = slotStart(this.builder, p.tallyEnd + 1_000);
    const base = { script: this.scripts.proposal, proposalUtxo: p.utxo, datum: p.datum, validFrom };
    if (!executes) return this.builder.build(endProposalParts(base), { payer });
    if (best === 0) return this.builder.build(endProposalParts({ ...base, winnerEffect: { script: this.scripts.keep } }), { payer });
    const payout = payoutScript(this.scripts, terms.to, terms.lovelace);
    if (hashOf(payout) !== p.datum.results[best]) throw new Error("these terms are not the winning option's");
    if (terms.lovelace <= 0n) throw new Error("no payout terms");
    const held = await this.input.provider.fetchAddressUTxOs(this.treasuryAddress);
    const rest: Record<string, bigint> = {};
    for (const u of held) for (const a of u.output.amount) rest[a.unit] = (rest[a.unit] ?? 0n) + BigInt(a.quantity);
    rest.lovelace = (rest.lovelace ?? 0n) - terms.lovelace;
    if (rest.lovelace < 0n) throw new Error(`the treasury holds ${rest.lovelace + terms.lovelace} lovelace, less than the payout`);
    const back = Object.entries(rest)
      .filter(([, q]) => q > 0n)
      .map(([unit, q]) => ({ unit, quantity: q.toString() }));
    return this.builder.build(
      [
        endProposalParts({ ...base, winnerEffect: { script: payout } }),
        held.map((u) => spend.plutus({ utxo: u, script: this.scripts.treasury, redeemer: { data: mConStr0([]) }, datum: "none" })),
        output({ address: serializeAddressObj(pubKeyAddress(terms.to), this.networkId), value: { lovelace: terms.lovelace } }),
        back.length ? output({ address: this.treasuryAddress, value: back }) : [],
      ],
      { payer },
    );
  }
}

export { ref as daoRef };
