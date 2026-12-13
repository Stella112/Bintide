//// Discovery without a registry (D-50). One beacon policy for every BinTide
//// pool: the token name is a hash of the pair, so an app finds all pools for a
//// pair by asking the chain who holds that one asset. The beacon sits for ever
//// at this script's address with a datum saying which pool it announces.
////
//// Anyone may announce, including a dishonest one. A reader must therefore
//// recompute the pool's scripts from `seed` and the Settings instance it
//// trusts, and keep only announcements that match (the SDK does).

use aiken/builtin
use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use bintide/fixtures
use bintide/names
use bintide/types.{Asset, PoolDatum, PoolState}

pub type Announcement {
  base: Asset,
  quote: Asset,
  /// The announced pool's id (its beacon and share policy).
  pool_id: PolicyId,
  /// The output the pool was created from; its scripts derive from it.
  seed: OutputReference,
  /// The stake operator of a staked pool, empty otherwise; a reader needs it
  /// to derive the pool's address.
  operator: ByteArray,
  /// Where the pool's reference scripts sit (policy, spend, swap, then stake
  /// if staked), so a reader can build transactions. A wrong one only makes
  /// that reader's transaction fail.
  refs: List<OutputReference>,
}

/// The beacon name of a pair.
pub fn pair_name(base: Asset, quote: Asset) -> ByteArray {
  builtin.blake2b_256(cbor.serialise((base, quote)))
}

/// Does `o` announce a pool that exists: its pool-state (holding the pool NFT,
/// with this pair) among the reference inputs, and the beacon held at `home`
/// with a datum naming them?
fn announces(o: Output, policy: PolicyId, tx: Transaction) -> Bool {
  expect InlineDatum(raw) = o.datum
  expect a: Announcement = raw
  let name = pair_name(a.base, a.quote)
  and {
    o.address.payment_credential == Script(policy),
    assets.quantity_of(o.value, policy, name) == 1,
    list.any(
      tx.reference_inputs,
      fn(i) {
        when i.output.datum is {
          InlineDatum(d) ->
            if assets.quantity_of(i.output.value, a.pool_id, names.pool_nft_name) == 1 {
              expect state: PoolDatum = d
              when state is {
                PoolState { config, .. } ->
                  config.base == a.base && config.quote == a.quote
                _ -> False
              }
            } else {
              False
            }
          _ -> False
        }
      },
    ),
  }
}

validator discovery {
  // Exactly one beacon per transaction, into an output that announces a pool.
  // Never burned.
  mint(_redeemer: Data, policy: PolicyId, tx: Transaction) {
    expect [Pair(_, 1)] = dict.to_pairs(assets.tokens(tx.mint, policy))
    list.any(
      tx.outputs,
      fn(o) {
        if assets.tokens(o.value, policy) == dict.empty {
          False
        } else {
          announces(o, policy, tx)
        }
      },
    )
  }

  // `spend` is absent, so a beacon never moves once announced.
  else(_) {
    fail
  }
}

// ===================================================================== TESTS

const beacon_policy: ByteArray =
  #"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"

fn ada_tusd() -> Announcement {
  Announcement {
    base: fixtures.ada(),
    quote: fixtures.tusd(),
    pool_id: fixtures.pool_id,
    seed: fixtures.ref(0),
    operator: #"",
    refs: [],
  }
}

fn beacon_output(a: Announcement, name: ByteArray, home: ByteArray) -> Output {
  Output {
    address: address.from_script(home),
    value: assets.from_lovelace(2_000_000) |> assets.add(beacon_policy, name, 1),
    datum: InlineDatum(a),
    reference_script: None,
  }
}

fn announce_tx(out: Output, name: ByteArray, q: Int) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    reference_inputs: [fixtures.pool_input(1, 0, #"00")],
    outputs: [out],
    mint: assets.from_asset(beacon_policy, name, q),
  }
}

fn run(t: Transaction) -> Bool {
  discovery.mint(Void, beacon_policy, t)
}

fn good_name() -> ByteArray {
  pair_name(fixtures.ada(), fixtures.tusd())
}

// The off-chain library computes the same name (discovery.test.ts).
test pair_name_matches_the_sdk() {
  pair_name(fixtures.ada(), fixtures.tusd()) == #"be2294297f5b4cdce6e1a8e9b4d68fab0b62d6db7ee9e44ef1163aa7941b2f72"
}

test announce_accepted() {
  run(announce_tx(beacon_output(ada_tusd(), good_name(), beacon_policy), good_name(), 1))
}

test name_not_the_pair_rejected() {
  let name = pair_name(fixtures.tusd(), fixtures.ada())
  !run(announce_tx(beacon_output(ada_tusd(), name, beacon_policy), name, 1))
}

test pair_the_pool_does_not_hold_rejected() {
  let a = Announcement { ..ada_tusd(), base: fixtures.tusd(), quote: fixtures.ada() }
  let name = pair_name(a.base, a.quote)
  !run(announce_tx(beacon_output(a, name, beacon_policy), name, 1))
}

test without_the_pool_state_rejected() {
  let t = announce_tx(beacon_output(ada_tusd(), good_name(), beacon_policy), good_name(), 1)
  !run(Transaction { ..t, reference_inputs: [] })
}

test beacon_kept_elsewhere_rejected() {
  !run(announce_tx(beacon_output(ada_tusd(), good_name(), fixtures.swap_hash), good_name(), 1))
}

test two_beacons_rejected() fail {
  run(announce_tx(beacon_output(ada_tusd(), good_name(), beacon_policy), good_name(), 2))
}

test burn_rejected() fail {
  run(announce_tx(beacon_output(ada_tusd(), good_name(), beacon_policy), good_name(), -1))
}
