//// What an observation records at a given transaction (DESIGN §11.2): the
//// time, the pool's price and its depth. Shared by the observation's create
//// and update handlers. Invariant IDs refer to docs/INVARIANTS.md.

use aiken/collection/list
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Input, Transaction}
use bintide/bitmap
use bintide/ladder
use bintide/names
use bintide/reserves
use bintide/types.{PoolConfig, PoolDatum, PoolState}

/// The observation's NFT name, "O".
pub const nft_name: ByteArray = #"4f"

/// D-44: the observation's volatility after an update: a moving average over
/// about 8 updates of the price's move, in bps of the old price, rounded down.
pub fn vol_next(old_vol: Int, old_price: Int, new_price: Int) -> Int {
  let diff =
    if new_price >= old_price {
      new_price - old_price
    } else {
      old_price - new_price
    }
  let move =
    if old_price > 0 {
      diff * 10_000 / old_price
    } else {
      0
    }
  ( old_vol * 7 + move ) / 8
}

test vol_next_moves_toward_the_move() {
  and {
    vol_next(0, 1_000, 1_010) == 12,
    vol_next(0, 1_010, 1_000) == 12,
    vol_next(80, 1_000, 1_000) == 70,
    vol_next(0, 0, 5) == 0,
  }
}

pub type Reading {
  now: Int,
  price: Int,
  ask_near: Int,
  ask_far: Int,
  bid_near: Int,
  bid_far: Int,
}

/// O-2: both bounds finite and at most `max_window_ms` apart. Returns the
/// lower bound, which the observation takes as "now".
pub fn now(tx: Transaction, max_window_ms: Int) -> Int {
  expect Interval {
    lower_bound: IntervalBound { bound_type: Finite(lo), .. },
    upper_bound: IntervalBound { bound_type: Finite(hi), .. },
  } = tx.validity_range
  expect hi - lo <= max_window_ms
  lo
}

/// The pool state among the reference inputs, found by the pool NFT (O-3).
pub fn pool_state(refs: List<Input>, pool_id: PolicyId) -> (PoolConfig, Int, ByteArray) {
  expect Some(input) =
    list.find(
      refs,
      fn(i) {
        assets.quantity_of(i.output.value, pool_id, names.pool_nft_name) == 1
      },
    )
  expect InlineDatum(raw) = input.output.datum
  expect datum: PoolDatum = raw
  expect PoolState { config, active_index, bins, .. } = datum
  (config, active_index, bins)
}

/// The reserves of the bin at `index`, which must be among the reference
/// inputs when its bit is set (O-4); `(0, 0)` when there is no bin there.
fn bin_reserves(
  refs: List<Input>,
  pool_id: PolicyId,
  config: PoolConfig,
  bins: ByteArray,
  index: Int,
) -> (Int, Int) {
  if index < config.min_index || index > config.max_index {
    (0, 0)
  } else if !bitmap.is_set(bins, index - config.min_index) {
    (0, 0)
  } else {
    let beacon = names.beacon_name(index)
    expect Some(bin) =
      list.find(
        refs,
        fn(i) { assets.quantity_of(i.output.value, pool_id, beacon) == 1 },
      )
    reserves.of(bin.output.value, config)
  }
}

/// Read the pool: time, price and the four depths.
pub fn read(
  tx: Transaction,
  pool_id: PolicyId,
  k_near: Int,
  k_far: Int,
  max_window_ms: Int,
) -> Reading {
  let t = now(tx, max_window_ms)
  let (config, active, bins) = pool_state(tx.reference_inputs, pool_id)
  let price = ladder.price(config.base_price_num, config.step_bps, active)
  // Each index in [active - k_far, active + k_far], once.
  let (ask_near, ask_far, bid_near, bid_far) =
    list.foldl(
      list.range(active - k_far, active + k_far),
      (0, 0, 0, 0),
      fn(i, acc) {
        let (an, af, bn, bf) = acc
        let (x, y) = bin_reserves(tx.reference_inputs, pool_id, config, bins, i)
        let d = i - active
        (
          if d >= 0 && d <= k_near {
            an + x
          } else {
            an
          },
          if d >= 0 {
            af + x
          } else {
            af
          },
          if d <= 0 && d >= -k_near {
            bn + y
          } else {
            bn
          },
          if d <= 0 {
            bf + y
          } else {
            bf
          },
        )
      },
    )
  Reading { now: t, price, ask_near, ask_far, bid_near, bid_far }
}
