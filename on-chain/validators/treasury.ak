//// The protocol treasury, governed by the contracts library's DAO (decision
//// D-42). Settings' `fee_to` names the `treasury` script, so every swap's
//// protocol fee (S-9) lands at the treasury address. Nothing leaves it except
//// through a DAO vote:
////
//// - `treasury(proposal_policy)`, spend: the transaction closes exactly one
////   proposal of the DAO (`EndProposal { winner: Some(w) }`, which the
////   library's proposal validator checks against the tally and the execute
////   threshold) and runs the winner `w` as a withdrawal (T-1). The winner
////   decides what may happen to the treasury.
//// - `treasury_payout(proposal_policy, treasury_hash, to, lovelace)`, an
////   effect a proposal lists as "yes": it runs only as the winner of the
////   closing poll; `to` gets at least `lovelace`, and everything else the
////   treasury inputs held goes back to the treasury's own address (T-2).
//// - `treasury_keep(proposal_policy, treasury_hash)`, the "no" effect: it
////   runs only as the winner, and then no treasury input may be spent (T-3).
//// - `treasury_ladder(proposal_policy, treasury_hash, pool_id, asset_policy,
////   asset_name, amount, bins)`, an effect for a treasury ladder (D-47): it
////   runs only as the winner; at most `amount` of the asset leaves the
////   treasury, all of it into the approved `bins` of the pool `pool_id`
////   (their own deposit rules make each one-sided), every share they mint
////   goes to the treasury, and everything else comes back (T-6).
//// - The feed rebate (D-43, T-5): without a vote, a transaction that updates
////   the pool's price observation at least `min_interval_ms` after its last
////   update may take at most `rebate` lovelace from the treasury, which is
////   funded by the protocol share of swap fees; everything else comes back.
//// - The effects run as withdraw-0, so their reward accounts must be
////   registered: anyone may register them; no other certificate (T-4).
////
//// A vote approves a script hash: a proposal whose winning effect is some
//// other script could spend the treasury as that script allows. Voters must
//// check each option's hash; the SDK recomputes the hashes of these two
//// effects from the terms a proposal claims and reports any it cannot match.
////
//// Invariant IDs (T-*) refer to docs/INVARIANTS.md.

use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Assets, PolicyId, has_any_nft}
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend, Transaction,
  placeholder,
}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalRedeemer, ProposalStatus,
  ProposalThresholds, ProposalTimingConfig, TallyVotes,
}
use contracts_library/dao/utils.{spend_redeemer}
use bintide/names
use bintide/observe
use bintide/types.{Observation} as bintide_types

/// The poll this transaction closes with a winner that runs, if exactly one.
fn executed_winner(
  proposal_policy: PolicyId,
  self: Transaction,
) -> Option<ScriptHash> {
  let closing = list.filter(
    self.inputs,
    fn(i) {
      has_any_nft(i.output.value, proposal_policy) && i.output.address.payment_credential == Script(
        proposal_policy,
      )
    },
  )
  when closing is {
    [p] -> {
      expect r: ProposalRedeemer = spend_redeemer(self, p.output_reference)
      when r is {
        EndProposal{winner: Some(w)} ->
          if pairs.has_key(self.withdrawals, Script(w)) {
            Some(w)
          } else {
            None
          }
        _ -> None
      }
    }
    _ -> None
  }
}

fn treasury_address(treasury_hash: ScriptHash) -> Address {
  Address { payment_credential: Script(treasury_hash), stake_credential: None }
}

fn is_treasury(i: Input, treasury_hash: ScriptHash) -> Bool {
  i.output.address.payment_credential == Script(treasury_hash)
}

fn sum(values: List<Assets>) -> Assets {
  list.foldl(values, assets.zero, assets.merge)
}

/// T-2: `to` gets at least `lovelace`; the treasury's own address gets back
/// at least what the treasury inputs held, less `lovelace` of ADA.
fn paid_out(
  treasury_hash: ScriptHash,
  to: VerificationKeyHash,
  lovelace: Int,
  self: Transaction,
) -> Bool {
  let held = sum(
    list.filter_map(
      self.inputs,
      fn(i) {
        if is_treasury(i, treasury_hash) {
          Some(i.output.value)
        } else {
          None
        }
      },
    ),
  )
  let back = sum(
    list.filter_map(
      self.outputs,
      fn(o) {
        if o.address == treasury_address(treasury_hash) {
          Some(o.value)
        } else {
          None
        }
      },
    ),
  )
  let paid = list.foldl(
    self.outputs,
    0,
    fn(o, acc) {
      if o.address.payment_credential == VerificationKey(to) {
        acc + assets.lovelace_of(o.value)
      } else {
        acc
      }
    },
  )
  let owed = assets.add(
    held,
    assets.ada_policy_id,
    assets.ada_asset_name,
    -lovelace,
  )
  and {
    lovelace > 0,
    assets.lovelace_of(held) >= lovelace,
    paid >= lovelace,
    list.all(
      assets.flatten(owed),
      fn(e) { e.3rd <= 0 || assets.quantity_of(back, e.1st, e.2nd) >= e.3rd },
    ),
  }
}

/// What the treasury's inputs hold, and what the transaction pays back to its
/// own address.
fn held_and_back(treasury_hash: ScriptHash, self: Transaction) -> (Assets, Assets) {
  let held = sum(
    list.filter_map(
      self.inputs,
      fn(i) {
        if is_treasury(i, treasury_hash) {
          Some(i.output.value)
        } else {
          None
        }
      },
    ),
  )
  let back = sum(
    list.filter_map(
      self.outputs,
      fn(o) {
        if o.address == treasury_address(treasury_hash) {
          Some(o.value)
        } else {
          None
        }
      },
    ),
  )
  (held, back)
}

/// Every positive entry of `owed` comes back.
fn all_back(owed: Assets, back: Assets) -> Bool {
  list.all(
    assets.flatten(owed),
    fn(e) { e.3rd <= 0 || assets.quantity_of(back, e.1st, e.2nd) >= e.3rd },
  )
}

fn observation_datum(o: Output) -> Observation {
  expect InlineDatum(raw) = o.datum
  expect d: Observation = raw
  d
}

/// T-5: the pool's observation (its NFT under `observation_hash`) is spent
/// and continues with a `last_update` at least `min_interval_ms` later, and at
/// most `rebate` lovelace leaves the treasury.
fn feed_rebate(
  treasury_hash: ScriptHash,
  observation_hash: ScriptHash,
  rebate: Int,
  min_interval_ms: Int,
  self: Transaction,
) -> Bool {
  let is_obs =
    fn(o: Output) {
      o.address.payment_credential == Script(observation_hash) && assets.quantity_of(
        o.value,
        observation_hash,
        observe.nft_name,
      ) == 1
    }
  when
    (
      list.filter(self.inputs, fn(i) { is_obs(i.output) }),
      list.filter(self.outputs, is_obs),
    )
  is {
    ([old], [new]) -> {
      let (held, back) = held_and_back(treasury_hash, self)
      and {
        observation_datum(new).last_update - observation_datum(old.output).last_update >= min_interval_ms,
        all_back(
          assets.add(held, assets.ada_policy_id, assets.ada_asset_name, -rebate),
          back,
        ),
      }
    }
    _ -> False
  }
}

/// T-6: the ladder. `taken` of the asset left the treasury, at most `amount`;
/// the approved bins' reserves of it grew by at least `taken`; the shares
/// minted for them and everything else come back.
fn laddered(
  treasury_hash: ScriptHash,
  pool_id: PolicyId,
  asset_policy: PolicyId,
  asset_name: ByteArray,
  amount: Int,
  bins: List<Int>,
  self: Transaction,
) -> Bool {
  let (held, back) = held_and_back(treasury_hash, self)
  let taken =
    assets.quantity_of(held, asset_policy, asset_name) - assets.quantity_of(
      back,
      asset_policy,
      asset_name,
    )
  let bin_amount =
    fn(outputs: List<Output>, index: Int) {
      list.foldl(
        outputs,
        0,
        fn(o, acc) {
          if assets.quantity_of(o.value, pool_id, names.beacon_name(index)) == 1 {
            acc + assets.quantity_of(o.value, asset_policy, asset_name)
          } else {
            acc
          }
        },
      )
    }
  let spent = list.map(self.inputs, fn(i) { i.output })
  let gained =
    list.foldl(
      bins,
      0,
      fn(index, acc) {
        acc + bin_amount(self.outputs, index) - bin_amount(spent, index)
      },
    )
  let minted =
    list.foldl(
      bins,
      assets.zero,
      fn(index, acc) {
        assets.add(
          acc,
          pool_id,
          names.share_name(index),
          assets.quantity_of(self.mint, pool_id, names.share_name(index)),
        )
      },
    )
  and {
    amount > 0,
    taken > 0,
    taken <= amount,
    gained >= taken,
    all_back(
      assets.merge(
        assets.add(held, asset_policy, asset_name, -taken),
        minted,
      ),
      back,
    ),
  }
}

fn registers(certificate: Certificate) -> Bool {
  when certificate is {
    RegisterCredential { .. } -> True
    _ -> False
  }
}

validator treasury(
  proposal_policy: PolicyId,
  observation_hash: ScriptHash,
  rebate: Int,
  min_interval_ms: Int,
) {
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    own: OutputReference,
    self: Transaction,
  ) {
    expect Some(me) = transaction.find_input(self.inputs, own)
    expect Script(treasury_hash) = me.output.address.payment_credential
    or {
      // T-1
      executed_winner(proposal_policy, self) != None,
      // T-5
      feed_rebate(treasury_hash, observation_hash, rebate, min_interval_ms, self),
    }
  }

  else(_) {
    fail
  }
}

validator treasury_payout(
  proposal_policy: PolicyId,
  treasury_hash: ScriptHash,
  to: VerificationKeyHash,
  lovelace: Int,
) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own) = account
    and {
      am_i_the_winner(proposal_policy, own, self),
      paid_out(treasury_hash, to, lovelace, self),
    }
  }

  // Anyone may register the effect's reward account (it pays the deposit),
  // which a withdraw-0 needs; no other certificate (T-4).
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    registers(certificate)
  }

  else(_) {
    fail
  }
}

validator treasury_ladder(
  proposal_policy: PolicyId,
  treasury_hash: ScriptHash,
  pool_id: PolicyId,
  asset_policy: PolicyId,
  asset_name: ByteArray,
  amount: Int,
  bins: List<Int>,
) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own) = account
    and {
      am_i_the_winner(proposal_policy, own, self),
      laddered(treasury_hash, pool_id, asset_policy, asset_name, amount, bins, self),
    }
  }

  // T-4
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    registers(certificate)
  }

  else(_) {
    fail
  }
}

validator treasury_keep(proposal_policy: PolicyId, treasury_hash: ScriptHash) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own) = account
    and {
      am_i_the_winner(proposal_policy, own, self),
      // T-3
      !list.any(self.inputs, fn(i) { is_treasury(i, treasury_hash) }),
    }
  }

  // Anyone may register the effect's reward account (it pays the deposit),
  // which a withdraw-0 needs; no other certificate (T-4).
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    registers(certificate)
  }

  else(_) {
    fail
  }
}

// ------------------------------------------------------------------ tests

const t_proposal = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const t_treasury = #"77777777777777777777777777777777777777777777777777777777"

const t_payout = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const t_keep = #"55555555555555555555555555555555555555555555555555555555"

const t_imposter = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const t_to = #"7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e"

const t_tusd = #"22222222222222222222222222222222222222222222222222222222"

fn t_ref(ix: Int) -> OutputReference {
  OutputReference { transaction_id: #"00", output_index: ix }
}

fn t_poll() -> ProposalDatum {
  ProposalDatum {
    thresholds: ProposalThresholds {
      create: 1,
      cosign: 1,
      accept: 1,
      vote: 1,
      execute: 1,
    },
    timing_config: ProposalTimingConfig {
      draft_length: 1,
      voting_length: 1,
      tally_length: 1,
    },
    start_time: 0,
    status: ProposalStatus.Tally { votes: [0, 10] },
    results: [t_keep, t_payout],
  }
}

fn t_poll_input(ix: Int, at: ScriptHash) -> Input {
  Input {
    output_reference: t_ref(ix),
    output: Output {
      address: address.from_script(at),
      value: assets.from_asset(t_proposal, "PROP", 1),
      datum: InlineDatum(t_poll()),
      reference_script: None,
    },
  }
}

fn t_treasury_input(ix: Int, value: Assets) -> Input {
  Input {
    output_reference: t_ref(ix),
    output: Output {
      address: treasury_address(t_treasury),
      value,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn t_out(a: Address, value: Assets) -> Output {
  Output { address: a, value, datum: NoDatum, reference_script: None }
}

fn t_end(winner: Option<ScriptHash>) -> Data {
  let r: Data = EndProposal { winner }
  r
}

/// The treasury holds 50 ADA and 30_000 tUSD; the poll closes, won by
/// `winner`, whose withdrawal runs; outputs as given.
fn t_tx(winner: Option<ScriptHash>, outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      t_poll_input(0, t_proposal),
      t_treasury_input(1, assets.from_lovelace(20_000_000)),
      t_treasury_input(
        2,
        assets.from_lovelace(30_000_000) |> assets.add(t_tusd, "tUSD", 30_000),
      ),
    ],
    outputs,
    mint: assets.from_asset(t_proposal, "PROP", -1),
    withdrawals: when winner is {
      Some(w) -> [Pair(Script(w), 0)]
      None -> []
    },
    redeemers: [Pair(Spend(t_ref(0)), t_end(winner))],
    validity_range: interval.after(10),
  }
}

/// 12 ADA to `t_to`, 38 ADA and the tUSD back to the treasury.
fn t_fair() -> List<Output> {
  [
    t_out(address.from_verification_key(t_to), assets.from_lovelace(12_000_000)),
    t_out(
      treasury_address(t_treasury),
      assets.from_lovelace(38_000_000) |> assets.add(t_tusd, "tUSD", 30_000),
    ),
  ]
}

fn payout_runs(tx: Transaction) -> Bool {
  treasury_payout.withdraw(
    t_proposal,
    t_treasury,
    t_to,
    12_000_000,
    Void,
    Script(t_payout),
    tx,
  )
}

test treasury_spend_in_an_executed_poll_accepted() {
  treasury.spend(
    t_proposal,
    t_obs,
    1_000_000,
    600_000,
    None,
    Void,
    t_ref(1),
    t_tx(Some(t_payout), t_fair()),
  )
}

test treasury_spend_without_a_poll_rejected() {
  let tx = Transaction {
    ..t_tx(Some(t_payout), t_fair()),
    inputs: [t_treasury_input(1, assets.from_lovelace(20_000_000))],
    redeemers: [],
  }
  !treasury.spend(t_proposal, t_obs, 1_000_000, 600_000, None, Void, t_ref(1), tx)
}

test treasury_spend_poll_closed_without_winner_rejected() {
  !treasury.spend(t_proposal, t_obs, 1_000_000, 600_000, None, Void, t_ref(1), t_tx(None, t_fair()))
}

test treasury_spend_winner_not_run_rejected() {
  let tx = Transaction { ..t_tx(Some(t_payout), t_fair()), withdrawals: [] }
  !treasury.spend(t_proposal, t_obs, 1_000_000, 600_000, None, Void, t_ref(1), tx)
}

test treasury_spend_poll_not_closing_rejected() {
  let r: Data = TallyVotes
  let tx = Transaction {
    ..t_tx(Some(t_payout), t_fair()),
    redeemers: [Pair(Spend(t_ref(0)), r)],
  }
  !treasury.spend(t_proposal, t_obs, 1_000_000, 600_000, None, Void, t_ref(1), tx)
}

test treasury_spend_imposter_poll_rejected() {
  let base = t_tx(Some(t_payout), t_fair())
  let tx = Transaction {
    ..base,
    inputs: [t_poll_input(0, t_imposter), ..list.drop(base.inputs, 1)],
  }
  !treasury.spend(t_proposal, t_obs, 1_000_000, 600_000, None, Void, t_ref(1), tx)
}

test treasury_spend_two_polls_rejected() {
  let base = t_tx(Some(t_payout), t_fair())
  let tx = Transaction {
    ..base,
    inputs: [t_poll_input(3, t_proposal), ..base.inputs],
    redeemers: [Pair(Spend(t_ref(3)), t_end(Some(t_payout))), ..base.redeemers],
  }
  !treasury.spend(t_proposal, t_obs, 1_000_000, 600_000, None, Void, t_ref(1), tx)
}

test payout_pays_and_returns_the_rest_accepted() {
  payout_runs(t_tx(Some(t_payout), t_fair()))
}

test payout_short_by_one_rejected() {
  let outs = [
    t_out(address.from_verification_key(t_to), assets.from_lovelace(11_999_999)),
    t_out(
      treasury_address(t_treasury),
      assets.from_lovelace(38_000_001) |> assets.add(t_tusd, "tUSD", 30_000),
    ),
  ]
  !payout_runs(t_tx(Some(t_payout), outs))
}

test payout_taking_more_ada_rejected() {
  let outs = [
    t_out(address.from_verification_key(t_to), assets.from_lovelace(13_000_000)),
    t_out(
      treasury_address(t_treasury),
      assets.from_lovelace(37_000_000) |> assets.add(t_tusd, "tUSD", 30_000),
    ),
  ]
  !payout_runs(t_tx(Some(t_payout), outs))
}

test payout_taking_tokens_rejected() {
  let outs = [
    t_out(
      address.from_verification_key(t_to),
      assets.from_lovelace(12_000_000) |> assets.add(t_tusd, "tUSD", 1),
    ),
    t_out(
      treasury_address(t_treasury),
      assets.from_lovelace(38_000_000) |> assets.add(t_tusd, "tUSD", 29_999),
    ),
  ]
  !payout_runs(t_tx(Some(t_payout), outs))
}

test payout_change_with_a_stake_credential_rejected() {
  let staked = Address {
    payment_credential: Script(t_treasury),
    stake_credential: Some(address.Inline(VerificationKey(t_to))),
  }
  let outs = [
    t_out(address.from_verification_key(t_to), assets.from_lovelace(12_000_000)),
    t_out(
      staked,
      assets.from_lovelace(38_000_000) |> assets.add(t_tusd, "tUSD", 30_000),
    ),
  ]
  !payout_runs(t_tx(Some(t_payout), outs))
}

test payout_when_keep_won_rejected() {
  !payout_runs(t_tx(Some(t_keep), t_fair()))
}

test payout_outside_a_poll_rejected() {
  let tx = Transaction {
    ..t_tx(Some(t_payout), t_fair()),
    redeemers: [],
    inputs: list.drop(t_tx(Some(t_payout), t_fair()).inputs, 1),
  }
  !payout_runs(tx)
}

test payout_of_zero_rejected() {
  !treasury_payout.withdraw(
    t_proposal,
    t_treasury,
    t_to,
    0,
    Void,
    Script(t_payout),
    t_tx(Some(t_payout), t_fair()),
  )
}

test keep_without_treasury_inputs_accepted() {
  let tx = Transaction {
    ..t_tx(Some(t_keep), []),
    inputs: [t_poll_input(0, t_proposal)],
  }
  treasury_keep.withdraw(t_proposal, t_treasury, Void, Script(t_keep), tx)
}

test keep_spending_the_treasury_rejected() {
  !treasury_keep.withdraw(
    t_proposal,
    t_treasury,
    Void,
    Script(t_keep),
    t_tx(Some(t_keep), t_fair()),
  )
}

test keep_when_payout_won_rejected() {
  let tx = Transaction {
    ..t_tx(Some(t_payout), []),
    inputs: [t_poll_input(0, t_proposal)],
  }
  !treasury_keep.withdraw(t_proposal, t_treasury, Void, Script(t_keep), tx)
}

test effect_registration_by_anyone_accepted() {
  treasury_keep.publish(
    t_proposal,
    t_treasury,
    Void,
    RegisterCredential { credential: Script(t_keep), deposit: Never },
    placeholder,
  )
}

test effect_deregistration_rejected() {
  !treasury_payout.publish(
    t_proposal,
    t_treasury,
    t_to,
    1,
    Void,
    UnregisterCredential { credential: Script(t_payout), refund: Never },
    placeholder,
  )
}

// ------------------------------------------------- feed rebate (D-43, T-5)

const t_obs = #"f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0"

fn t_observation(at: Int, nft_policy: ScriptHash) -> Output {
  Output {
    address: address.from_script(t_obs),
    value: assets.from_lovelace(3_000_000) |> assets.add(nft_policy, observe.nft_name, 1),
    datum: InlineDatum(
      Observation {
        pool_id: t_proposal,
        last_update: at,
        last_price: 1,
        cumulative: 0,
        ask_near: 0,
        ask_far: 0,
        bid_near: 0,
        bid_far: 0,
        vol_bps: 0,
      },
    ),
    reference_script: None,
  }
}

/// An update from 1_000_000 to `to`, taking `taken` lovelace of the 20 ADA
/// treasury input; no poll.
fn rebate_tx(to: Int, taken: Int, nft_policy: ScriptHash) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: t_ref(5), output: t_observation(1_000_000, nft_policy) },
      t_treasury_input(1, assets.from_lovelace(20_000_000)),
    ],
    outputs: [
      t_observation(to, nft_policy),
      t_out(treasury_address(t_treasury), assets.from_lovelace(20_000_000 - taken)),
    ],
  }
}

fn rebate_runs(tx: Transaction) -> Bool {
  treasury.spend(t_proposal, t_obs, 1_000_000, 600_000, None, Void, t_ref(1), tx)
}

test feed_rebate_accepted() {
  rebate_runs(rebate_tx(1_600_000, 1_000_000, t_obs))
}

test feed_rebate_above_cap_rejected() {
  !rebate_runs(rebate_tx(1_600_000, 1_000_001, t_obs))
}

test feed_rebate_too_soon_rejected() {
  // T-5: one millisecond short of the minimum interval.
  !rebate_runs(rebate_tx(1_599_999, 1_000_000, t_obs))
}

test feed_rebate_without_an_update_rejected() {
  let t = rebate_tx(1_600_000, 1_000_000, t_obs)
  !rebate_runs(Transaction { ..t, inputs: list.drop(t.inputs, 1), outputs: list.drop(t.outputs, 1) })
}

test feed_rebate_fake_observation_rejected() {
  // A look-alike observation whose NFT is under another policy.
  !rebate_runs(rebate_tx(1_600_000, 1_000_000, t_imposter))
}

test feed_rebate_taking_tokens_rejected() {
  let t = rebate_tx(1_600_000, 0, t_obs)
  let held = assets.from_lovelace(20_000_000) |> assets.add(t_tusd, "tUSD", 5)
  !rebate_runs(
    Transaction {
      ..t,
      inputs: [list.head(t.inputs) |> expect_some, t_treasury_input(1, held)],
    },
  )
}

fn expect_some(x: Option<a>) -> a {
  expect Some(v) = x
  v
}

// -------------------------------------------------- treasury ladder (T-6)

const t_ladder = #"1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a"

const t_pool = #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"

fn t_bin(ix: Int, index: Int, tusd: Int) -> Input {
  Input {
    output_reference: t_ref(ix),
    output: t_bin_out(index, tusd),
  }
}

fn t_bin_out(index: Int, tusd: Int) -> Output {
  t_out(
    address.from_script(t_pool),
    assets.from_lovelace(2_000_000)
      |> assets.add(t_pool, names.beacon_name(index), 1)
      |> assets.add(t_tusd, "tUSD", tusd),
  )
}

fn shares(index: Int, q: Int) -> Assets {
  assets.from_asset(t_pool, names.share_name(index), q)
}

/// The poll closes, won by the ladder; 20_000 of the treasury's 30_000 tUSD
/// go 10_000 each into bins -1 and -2, whose shares go to the treasury.
fn ladder_tx(into_1: Int, into_2: Int, back_tusd: Int, back_shares: Assets) -> Transaction {
  let base = t_tx(Some(t_ladder), [])
  Transaction {
    ..base,
    inputs: list.concat(base.inputs, [t_bin(7, -1, 0), t_bin(8, -2, 0)]),
    outputs: [
      t_bin_out(-1, into_1),
      t_bin_out(-2, into_2),
      t_out(
        treasury_address(t_treasury),
        assets.from_lovelace(50_000_000)
          |> assets.add(t_tusd, "tUSD", back_tusd)
          |> assets.merge(back_shares),
      ),
    ],
    mint: assets.merge(base.mint, assets.merge(shares(-1, 10_000), shares(-2, 10_000))),
  }
}

fn ladder_runs(bins: List<Int>, tx: Transaction) -> Bool {
  treasury_ladder.withdraw(t_proposal, t_treasury, t_pool, t_tusd, "tUSD", 20_000, bins, Void, Script(t_ladder), tx)
}

fn all_shares() -> Assets {
  assets.merge(shares(-1, 10_000), shares(-2, 10_000))
}

test ladder_accepted() {
  ladder_runs([-1, -2], ladder_tx(10_000, 10_000, 10_000, all_shares()))
}

test ladder_into_an_unapproved_bin_rejected() {
  // Bin -2 is not in the approved ladder: its 10_000 is not accounted for.
  !ladder_runs([-1], ladder_tx(10_000, 10_000, 10_000, shares(-1, 10_000)))
}

test ladder_tokens_not_into_bins_rejected() {
  // 10_000 tUSD leave the treasury but only 5_000 reach bin -2.
  !ladder_runs([-1, -2], ladder_tx(10_000, 5_000, 10_000, all_shares()))
}

test ladder_above_amount_rejected() {
  let t = ladder_tx(10_000, 10_001, 9_999, all_shares())
  !ladder_runs([-1, -2], t)
}

test ladder_shares_kept_by_executor_rejected() {
  !ladder_runs([-1, -2], ladder_tx(10_000, 10_000, 10_000, shares(-1, 10_000)))
}

test ladder_taking_ada_rejected() {
  let t = ladder_tx(10_000, 10_000, 10_000, all_shares())
  expect [b1, b2, back] = t.outputs
  let short = Output { ..back, value: assets.add(back.value, "", "", -1) }
  !ladder_runs([-1, -2], Transaction { ..t, outputs: [b1, b2, short] })
}

test ladder_when_keep_won_rejected() {
  let t = ladder_tx(10_000, 10_000, 10_000, all_shares())
  let r: Data = EndProposal { winner: Some(t_keep) }
  !ladder_runs([-1, -2], Transaction { ..t, redeemers: [Pair(Spend(t_ref(0)), r)], withdrawals: [Pair(Script(t_keep), 0), Pair(Script(t_ladder), 0)] })
}
