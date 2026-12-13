//// The on-chain interface for other contracts. A market, a vault or a checkout
//// that runs in the same transaction as a BinTide swap can require, in a few
//// lines, that the swap happened and moved enough, without re-implementing
//// the pool. Every function reads only the transaction; none trusts a datum
//// that a BinTide validator did not check.
////
//// ```aiken
//// use bintide/interface
//// // In your validator, with the pool's id and swap script hash as parameters:
//// expect interface.swapped_at_least(tx, pool_id, swap_hash, tusd_policy, "tUSD", 4_200_000_000)
//// expect interface.paid_at_least(tx, supplier, tusd_policy, "tUSD", 4_200_000_000)
//// ```
////
//// Not a separate validator: nothing here changes the deployed pool scripts.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Address, Script}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use bintide/fixtures
use bintide/names
use bintide/observe
use bintide/types.{Observation}

/// True when the value carries a bin beacon of this pool.
fn is_bin(value: Assets, pool_id: PolicyId) -> Bool {
  dict.foldl(
    assets.tokens(value, pool_id),
    False,
    fn(name, _q, found) { found || names.beacon_index(name) != None },
  )
}

/// How much of one asset the transaction took out of the pool's bins, net:
/// what the bins spent hold minus what the bins created hold. Positive when
/// the bins paid it out, negative when they took it in.
pub fn bins_delta(
  tx: Transaction,
  pool_id: PolicyId,
  policy: PolicyId,
  name: ByteArray,
) -> Int {
  let spent =
    list.foldl(
      tx.inputs,
      0,
      fn(i, acc) {
        if is_bin(i.output.value, pool_id) {
          acc + assets.quantity_of(i.output.value, policy, name)
        } else {
          acc
        }
      },
    )
  let created =
    list.foldl(
      tx.outputs,
      0,
      fn(o, acc) {
        if is_bin(o.value, pool_id) {
          acc + assets.quantity_of(o.value, policy, name)
        } else {
          acc
        }
      },
    )
  spent - created
}

/// True when the pool's swap script ran in this transaction (its withdraw-0
/// is present). The swap script then checked every bin's price, fee, order
/// and reserves; without it, no bin's reserves can change in a swap.
pub fn swap_ran(tx: Transaction, swap_hash: ByteArray) -> Bool {
  pairs.has_key(tx.withdrawals, Script(swap_hash))
}

/// "This transaction swapped at least `min_out` of the asset out of this
/// pool": the pool's swap ran, and its bins paid out at least that much, net.
pub fn swapped_at_least(
  tx: Transaction,
  pool_id: PolicyId,
  swap_hash: ByteArray,
  policy: PolicyId,
  name: ByteArray,
  min_out: Int,
) -> Bool {
  swap_ran(tx, swap_hash) && bins_delta(tx, pool_id, policy, name) >= min_out
}

/// The outputs to `address` hold at least `amount` of the asset, together: a
/// checkout's "the supplier was paid".
pub fn paid_at_least(
  tx: Transaction,
  address: Address,
  policy: PolicyId,
  name: ByteArray,
  amount: Int,
) -> Bool {
  list.foldl(
    tx.outputs,
    0,
    fn(o: Output, acc) {
      if o.address == address {
        acc + assets.quantity_of(o.value, policy, name)
      } else {
        acc
      }
    },
  ) >= amount
}

/// The pool's price observation, read from the reference inputs: the input
/// holding the observation NFT of `observation_hash` (the observation script,
/// which is also its minting policy). Only its own validator can create or
/// move that NFT, so the datum is the checked one. The pool's own signal: use
/// it for depth and pool health, not as the only price for a payout.
pub fn observation(
  tx: Transaction,
  observation_hash: PolicyId,
) -> Option<Observation> {
  list.foldl(
    tx.reference_inputs,
    None,
    fn(i: Input, found) {
      when found is {
        Some(_) -> found
        None ->
          if assets.quantity_of(i.output.value, observation_hash, observe.nft_name) == 1 {
            when i.output.datum is {
              InlineDatum(d) ->
                if d is Observation {
                  Some(d)
                } else {
                  None
                }
              _ -> None
            }
          } else {
            None
          }
      }
    },
  )
}

// ------------------------------------------------------------------- tests


fn swap_tx(withdraws: Bool) -> Transaction {
  // Bin 0 pays 10 ADA out and takes 4 tUSD in.
  let t =
    fixtures.tx(
      [fixtures.bin_input(1, 0, 1_000, 20_000_000, 0), fixtures.user_input(2)],
      [],
      [
        fixtures.bin_output(0, 1_000, 10_000_000, 4_000_000, None),
        fixtures.user_output(assets.from_lovelace(10_000_000)),
      ],
      assets.zero,
    )
  if withdraws {
    Transaction { ..t, withdrawals: fixtures.swap_ran() }
  } else {
    t
  }
}

test swapped_at_least_exact_amount() {
  swapped_at_least(swap_tx(True), fixtures.pool_id, fixtures.swap_hash, "", "", 10_000_000)
}

test swapped_at_least_one_more_rejected() {
  !swapped_at_least(swap_tx(True), fixtures.pool_id, fixtures.swap_hash, "", "", 10_000_001)
}

test swapped_without_the_swap_script_rejected() {
  !swapped_at_least(swap_tx(False), fixtures.pool_id, fixtures.swap_hash, "", "", 1)
}

test swapped_from_another_pool_rejected() {
  // The same transaction, asked about a pool whose bins it did not touch.
  !swapped_at_least(
    swap_tx(True),
    #"e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0",
    fixtures.swap_hash,
    "",
    "",
    1,
  )
}

test bins_delta_counts_what_went_in_as_negative() {
  bins_delta(swap_tx(True), fixtures.pool_id, fixtures.tusd_policy, "tUSD") == -4_000_000
}

test paid_at_least_sums_outputs_to_the_address() {
  let t = swap_tx(True)
  and {
    paid_at_least(t, fixtures.user_address(), "", "", 10_000_000),
    !paid_at_least(t, fixtures.user_address(), "", "", 10_000_001),
    !paid_at_least(t, fixtures.redirected_address(), "", "", 1),
  }
}

const obs_hash: ByteArray = #"f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0"

fn obs_input(policy: ByteArray) -> Input {
  Input {
    output_reference: fixtures.ref(9),
    output: Output {
      address: fixtures.pool_address(),
      value: assets.from_lovelace(3_000_000) |> assets.add(policy, observe.nft_name, 1),
      datum: InlineDatum(
        Observation {
          pool_id: fixtures.pool_id,
          last_update: 1,
          last_price: 400_000_000_000,
          cumulative: 0,
          ask_near: 1,
          ask_far: 2,
          bid_near: 3,
          bid_far: 4,
          vol_bps: 0,
        },
      ),
      reference_script: None,
    },
  }
}

test observation_read_by_reference() {
  let t = fixtures.tx([], [obs_input(obs_hash)], [], assets.zero)
  when observation(t, obs_hash) is {
    Some(o) -> o.bid_far == 4 && o.last_price == 400_000_000_000
    None -> False
  }
}

test observation_without_its_nft_not_read() {
  let t = fixtures.tx([], [obs_input(#"e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0")], [], assets.zero)
  observation(t, obs_hash) == None
}
