// Demo client: the protocol treasury, built ONLY on the SDK's public exports.
// The protocol fee of every swap (D-39) lands at the `treasury` script, and
// only a vote of tGOV holders (the contracts library's DAO, D-42) can spend
// it. This client shows what a tGOV holder needs:
//
//   - what the treasury holds and which proposals are open, with each
//     option's meaning recomputed from its script hash (an option this
//     client cannot recognise is shown as such, never trusted);
//   - propose a payout, vote, and move a proposal through its stages; any
//     holder or bystander may advance a stage, and the payout runs in the
//     transaction that closes the poll.
//
// tGOV is a TESTNET FIXTURE. A demonstration of the SDK, not a governance
// system anyone should rely on. The import rule is enforced by boundary.test.ts.

import { BinTideDao, type BuiltTx, type ProposalView, type StakePosition } from "bintide-off-chain";

export type TreasuryReport = {
  address: string;
  holds: Record<string, bigint>;
  proposals: { id: string; stage: ProposalView["stage"]; options: ProposalView["options"]; votes?: bigint[]; recognised: boolean }[];
};

export class TreasuryClient {
  constructor(
    readonly dao: BinTideDao,
    readonly holder: string,
  ) {}

  async report(): Promise<TreasuryReport> {
    const t = await this.dao.treasury();
    return {
      address: this.dao.treasuryAddress,
      holds: t.assets,
      proposals: (await this.dao.proposals()).map((p) => ({
        id: p.id,
        stage: p.stage,
        options: p.options,
        votes: p.datum.status.kind === "Tally" ? p.datum.status.votes : undefined,
        recognised: p.recognised,
      })),
    };
  }

  /** This holder's stake positions. */
  positions(ownerKeyHash: string): Promise<StakePosition[]> {
    return this.dao.positions(ownerKeyHash);
  }

  lock(amount: bigint): Promise<BuiltTx> {
    return this.dao.openPosition(amount, this.holder);
  }

  proposePayout(position: StakePosition, to: string, lovelace: bigint) {
    return this.dao.proposePayout(position, to, lovelace, this.holder);
  }

  /** Vote only for an option this client recognises. */
  async vote(position: StakePosition, proposalId: string, option: number): Promise<BuiltTx> {
    const p = await this.dao.proposal(proposalId);
    const o = p.options[option];
    if (!o || o.meaning.startsWith("UNRECOGNISED")) throw new Error(`option ${option} of ${proposalId} is not recognised; refusing to vote for it`);
    return this.dao.vote(position, proposalId, option, this.holder);
  }

  /** The transaction for the proposal's next due step, if one is due now. */
  async advance(proposalId: string, terms: { to: string; lovelace: bigint }, now: number): Promise<{ step: string; built: BuiltTx } | undefined> {
    const p = await this.dao.proposal(proposalId, now);
    if (p.stage === "draft") return { step: "accept", built: await this.dao.accept(proposalId, this.holder) };
    if (p.stage === "voting" && now > p.votingEnd) return { step: "endVoting", built: await this.dao.endVoting(proposalId, this.holder) };
    if (p.stage === "tally" && p.datum.status.kind === "Tally" && p.datum.status.votes.every((v) => v === 0n))
      return { step: "tally", built: await this.dao.tally(proposalId, this.holder) };
    if (p.stage === "closable") return { step: "execute", built: await this.dao.execute(proposalId, terms, this.holder) };
    return undefined;
  }
}
