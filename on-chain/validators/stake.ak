//// The pool's `stake` script (decision D-40): the stake credential of every
//// bin of a pool that stakes, so the ADA in the bins is delegated and earns
//// rewards. Rewards can only be withdrawn into the bins that hold ADA, in
//// proportion to their ADA, which raises the value of those bins' shares.
////
//// `stake(pool_id, operator)`:
//// - publish: anyone may register the credential (they pay the deposit);
////   delegating, vote delegation and deregistering need `operator`'s
////   signature. Choosing a stake pool never moves a bin's ADA.
//// - withdraw: the whole reward balance goes into the bins (K-1 to K-4).
////
//// Invariant IDs (K-*) refer to docs/INVARIANTS.md.

use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{Input, Output, Transaction}
use bintide/bitmap
use bintide/names
use bintide/observe
use bintide/reserves
use bintide/fixtures.{bin_input, bin_output, bins_with, pool_input, ref, user_input, user_key}
use bintide/types.{PoolConfig}

/// The bins the transaction spends, with their index.
fn spent_bins(inputs: List<Input>, pool_id: PolicyId) -> List<(Int, Input)> {
  list.filter_map(
    inputs,
    fn(i) {
      list.find_map(
        assets.flatten(assets.restricted_to(i.output.value, [pool_id])),
        fn(entry) {
          if entry.3rd == 1 {
            when names.beacon_index(entry.2nd) is {
              Some(index) -> Some((index, i))
              None -> None
            }
          } else {
            None
          }
        },
      )
    },
  )
}

/// How many bins exist from `from` to `to`, inclusive.
fn count_bins(bins: ByteArray, min_index: Int, from: Int, to: Int) -> Int {
  if from > to {
    0
  } else if bitmap.is_set(bins, from - min_index) {
    1 + count_bins(bins, min_index, from + 1, to)
  } else {
    count_bins(bins, min_index, from + 1, to)
  }
}

/// The output that continues the bin at `index`: it carries its beacon.
fn continuing(outputs: List<Output>, pool_id: PolicyId, index: Int) -> Output {
  expect Some(out) =
    list.find(
      outputs,
      fn(o) { assets.quantity_of(o.value, pool_id, names.beacon_name(index)) == 1 },
    )
  out
}

/// K-1 to K-4: the sweep's split of `reward` over the spent bins.
fn sweep_ok(tx: Transaction, pool_id: PolicyId, reward: Int) -> Bool {
  let (config, active, bins): (PoolConfig, Int, ByteArray) =
    observe.pool_state(tx.reference_inputs, pool_id)
  let spent = spent_bins(tx.inputs, pool_id)
  let ada =
    list.foldl(spent, 0, fn(b, acc) { acc + reserves.of(b.2nd.output.value, config).1st })
  // Each bin's lovelace gain, and whether it got at least its share.
  let (gained, fair) =
    list.foldl(
      spent,
      (0, True),
      fn(b, acc) {
        let (index, input) = b
        let out = continuing(tx.outputs, pool_id, index)
        let g = assets.lovelace_of(out.value) - assets.lovelace_of(input.output.value)
        let x = reserves.of(input.output.value, config).1st
        (acc.1st + g, acc.2nd && ( ada == 0 || g >= reward * x / ada ))
      },
    )
  and {
    // K-1: only a pool whose base asset is ADA stakes its reserves.
    config.base.policy == "",
    // K-2: a reward goes into bins that hold ADA. A sweep of nothing (D-46)
    // only stamps the bins' epoch; each bin's own spend allows that once an
    // epoch (K-8).
    reward >= 0,
    reward == 0 || ada > 0,
    // K-3: every bin at or above the active bin, and only those: the bins
    // that can hold ADA. Bins below it hold only the quote asset.
    list.all(spent, fn(b) { b.1st >= active }),
    list.length(spent) == count_bins(bins, config.min_index, active, config.max_index),
    // K-4: the whole reward, each bin at least its ADA share (rounded down;
    // the few lovelace left over go to any of them).
    fair,
    gained == reward,
  }
}

validator stake(pool_id: PolicyId, operator: ByteArray) {
  withdraw(_redeemer: Data, account: Credential, tx: Transaction) {
    expect Some(reward) = pairs.get_first(tx.withdrawals, account)
    sweep_ok(tx, pool_id, reward)
  }

  publish(_redeemer: Data, certificate: Certificate, tx: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      _ -> list.has(tx.extra_signatories, operator)
    }
  }

  else(_) {
    fail
  }
}

// ===================================================================== TESTS
// Attempts to take or misdirect rewards, each against a passing control.
// Bins 0..2 exist; the active bin is 0 and holds 10 ADA and some tUSD; bin 1
// holds 30 ADA; bin 2 holds 0 ADA. A reward of 4_000_001 lovelace splits
// 1_000_000 / 3_000_000 / 0 by ADA share, with 1 lovelace left over.

const stake_hash: ByteArray =
  #"5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a"

const operator: ByteArray = #"0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f"

const reward: Int = 4_000_001

fn sweep_tx(gains: List<Int>, indices: List<Int>, active: Int) -> Transaction {
  let held = [(0, 10_000_000, 4_000_000), (1, 30_000_000, 0), (2, 0, 0)]
  let chosen = list.filter(held, fn(h) { list.has(indices, h.1st) })
  let inputs = list.indexed_map(chosen, fn(n, h) { bin_input(n + 1, h.1st, 100, h.2nd, h.3rd) })
  let outputs =
    list.map2(
      chosen,
      gains,
      fn(h, g) { bin_output(h.1st, 100, h.2nd + g, h.3rd, Some(ref(0))) },
    )
  transaction.Transaction {
    ..fixtures.tx(list.concat(inputs, [user_input(9)]), [pool_input(0, active, bins_with([0, 1, 2]))], outputs, assets.zero),
    withdrawals: [Pair(Script(stake_hash), reward)],
  }
}

fn run(t: Transaction) -> Bool {
  stake.withdraw(fixtures.pool_id, operator, Void, Script(stake_hash), t)
}

test sweep_by_ada_share_accepted() {
  run(sweep_tx([1_000_001, 3_000_000, 0], [0, 1, 2], 0))
}

test sweep_leftover_to_another_bin_accepted() {
  run(sweep_tx([1_000_000, 3_000_000, 1], [0, 1, 2], 0))
}

test sweep_unfair_split_rejected() {
  // K-4: bin 1 gets less than its share; bin 0 takes it.
  !run(sweep_tx([1_100_001, 2_900_000, 0], [0, 1, 2], 0))
}

test sweep_keeps_part_of_the_reward_rejected() {
  // K-4: 1 lovelace of the reward is not swept into the bins.
  !run(sweep_tx([1_000_000, 3_000_000, 0], [0, 1, 2], 0))
}

test sweep_leaving_out_a_bin_rejected() {
  // K-3: bin 2 exists at or above the active bin but is not in the sweep.
  !run(sweep_tx([1_000_001, 3_000_000], [0, 1], 0))
}

test sweep_into_a_bin_below_active_rejected() {
  // K-3: with bin 1 active, bin 0 is below it and holds only tUSD.
  !run(sweep_tx([1_000_001, 3_000_000, 0], [0, 1, 2], 1))
}

test sweep_of_nothing_accepted_here() {
  // K-2, D-46: a zero reward is fine for this script; each bin's spend
  // allows it once per epoch (K-8, pool.ak).
  let t = sweep_tx([0, 0, 0], [0, 1, 2], 0)
  run(transaction.Transaction { ..t, withdrawals: [Pair(Script(stake_hash), 0)] })
}

test sweep_of_nothing_taking_lovelace_rejected() {
  let t = sweep_tx([1, 0, -1], [0, 1, 2], 0)
  !run(transaction.Transaction { ..t, withdrawals: [Pair(Script(stake_hash), 0)] })
}

test sweep_without_the_pool_state_rejected() fail {
  let t = sweep_tx([1_000_001, 3_000_000, 0], [0, 1, 2], 0)
  run(transaction.Transaction { ..t, reference_inputs: [] })
}

test sweep_of_a_non_ada_pool_rejected() {
  // K-1: the same sweep, if the pool's base asset were not ADA.
  let t = sweep_tx([1_000_001, 3_000_000, 0], [0, 1, 2], 0)
  expect [p] = t.reference_inputs
  expect transaction.InlineDatum(raw) = p.output.datum
  expect types.PoolState { config, active_index, bins, prev_input }: types.PoolDatum = raw
  let other =
    types.PoolState {
      config: PoolConfig { ..config, base: types.Asset { policy: fixtures.tusd_policy, name: "tUSD" }, quote: types.Asset { policy: "", name: "" } },
      active_index,
      bins,
      prev_input,
    }
  !run(transaction.Transaction { ..t, reference_inputs: [Input { ..p, output: Output { ..p.output, datum: transaction.InlineDatum(other) } }] })
}

test register_by_anyone_accepted() {
  stake.publish(fixtures.pool_id, operator, Void, RegisterCredential { credential: Script(stake_hash), deposit: Never }, fixtures.tx([], [], [], assets.zero))
}

test delegate_without_operator_rejected() {
  !stake.publish(
    fixtures.pool_id,
    operator,
    Void,
    certificate.DelegateCredential { credential: Script(stake_hash), delegate: certificate.DelegateBlockProduction { stake_pool: #"0102" } },
    fixtures.tx([], [], [], assets.zero),
  )
}

test delegate_by_operator_accepted() {
  let t = transaction.Transaction { ..fixtures.tx([], [], [], assets.zero), extra_signatories: [operator] }
  stake.publish(
    fixtures.pool_id,
    operator,
    Void,
    certificate.DelegateCredential { credential: Script(stake_hash), delegate: certificate.DelegateBlockProduction { stake_pool: #"0102" } },
    t,
  )
}

test deregister_without_operator_rejected() {
  !stake.publish(
    fixtures.pool_id,
    operator,
    Void,
    certificate.UnregisterCredential { credential: Script(stake_hash), refund: Never },
    fixtures.tx([], [], [], assets.zero),
  )
}

test user_key_is_not_operator() {
  user_key != operator
}
