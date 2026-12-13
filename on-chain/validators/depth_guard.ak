//// The checkout's price protection, on chain (D-51). A payer adds a zero
//// withdrawal from this script to their swap; the whole transaction is then
//// refused unless the pool's price observation is recent and shows at least
//// the depth the payer asked for. No funds are held here.

use aiken/collection/list
use aiken/interval
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction}
use bintide/observe
use bintide/types.{Observation}

pub type DepthFloor {
  pool_id: PolicyId,
  /// Least base units within the near band (1%) on the ask side.
  min_ask_near: Int,
  /// Least quote units within the near band (1%) on the bid side.
  min_bid_near: Int,
  /// How old the observation may be at the start of the validity range.
  max_age_ms: Int,
}

validator depth_guard(observation_hash: ByteArray, max_window_ms: Int) {
  withdraw(floor: DepthFloor, _account: Credential, tx: Transaction) {
    let now = observe.now(tx, max_window_ms)
    expect Some(input) =
      list.find(
        tx.reference_inputs,
        fn(i) {
          assets.quantity_of(i.output.value, observation_hash, observe.nft_name) == 1
        },
      )
    expect InlineDatum(raw) = input.output.datum
    expect obs: Observation = raw
    and {
      obs.pool_id == floor.pool_id,
      now - obs.last_update <= floor.max_age_ms,
      obs.ask_near >= floor.min_ask_near,
      obs.bid_near >= floor.min_bid_near,
    }
  }

  // Anyone may register the credential; it is never delegated or removed.
  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

// ===================================================================== TESTS

const obs_hash: ByteArray =
  #"f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0"

const pool: ByteArray =
  #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

fn observed() -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"00", output_index: 0 },
    output: Output {
      address: address.from_script(obs_hash),
      value: assets.from_lovelace(3_000_000) |> assets.add(obs_hash, observe.nft_name, 1),
      datum: InlineDatum(
        Observation {
          pool_id: pool,
          last_update: 1_000_000,
          last_price: 400_000_000_000,
          cumulative: 0,
          ask_near: 50,
          ask_far: 100,
          bid_near: 20,
          bid_far: 40,
          vol_bps: 0,
        },
      ),
      reference_script: None,
    },
  }
}

fn run(floor: DepthFloor, at: Int) -> Bool {
  depth_guard.withdraw(
    obs_hash,
    300_000,
    floor,
    Script(obs_hash),
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [observed()],
      validity_range: interval.between(at, at + 60_000),
    },
  )
}

fn floor() -> DepthFloor {
  DepthFloor { pool_id: pool, min_ask_near: 50, min_bid_near: 20, max_age_ms: 3_600_000 }
}

test depth_met_accepted() {
  run(floor(), 1_500_000)
}

test thin_bid_side_rejected() {
  !run(DepthFloor { ..floor(), min_bid_near: 21 }, 1_500_000)
}

test thin_ask_side_rejected() {
  !run(DepthFloor { ..floor(), min_ask_near: 51 }, 1_500_000)
}

test stale_observation_rejected() {
  !run(floor(), 1_000_000 + 3_600_001)
}

test another_pools_observation_rejected() {
  !run(DepthFloor { ..floor(), pool_id: obs_hash }, 1_500_000)
}
