//// Reading a bin's reserves from its value (DESIGN §4.2: reserves come from
//// the value, never from the datum) and checking how a value changed.

use aiken/collection/dict
use aiken/collection/list
use cardano/assets.{Assets, PolicyId}
use bintide/names
use bintide/types.{Asset, PoolConfig}

/// Amount of `asset` in `value`. For ADA, the bin's `bin_rent` is not reserve.
pub fn amount(value: Assets, asset: Asset, bin_rent: Int) -> Int {
  let q = assets.quantity_of(value, asset.policy, asset.name)
  if asset.policy == "" {
    q - bin_rent
  } else {
    q
  }
}

/// `(base, quote)` reserves of a bin.
pub fn of(value: Assets, config: PoolConfig) -> (Int, Int) {
  (
    amount(value, config.base, config.bin_rent),
    amount(value, config.quote, config.bin_rent),
  )
}

fn is_pair_asset(config: PoolConfig, policy: PolicyId, name: ByteArray) -> Bool {
  or {
    policy == config.base.policy && name == config.base.name,
    policy == config.quote.policy && name == config.quote.name,
  }
}

/// Between `before` and `after`, nothing changed except the base and quote
/// amounts (INVARIANTS S-6).
pub fn only_pair_changed(before: Assets, after: Assets, config: PoolConfig) -> Bool {
  assets.merge(after, assets.negate(before))
    |> assets.flatten
    |> list.all(fn(entry) { is_pair_asset(config, entry.1st, entry.2nd) })
}

/// The value holds exactly one token of the pool policy: the beacon of the
/// bin at `index` (INVARIANTS P-4).
pub fn holds_only_beacon(value: Assets, pool_id: PolicyId, index: Int) -> Bool {
  dict.to_pairs(assets.tokens(value, pool_id)) == [
    Pair(names.beacon_name(index), 1),
  ]
}
