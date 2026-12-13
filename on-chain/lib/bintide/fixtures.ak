//// Test fixtures for the validator tests. Not used by any validator.
////
//// The demo pair is ADA / tUSD, where tUSD is a TESTNET FIXTURE token. Every
//// hash here is a placeholder made of one repeated byte.

use aiken/collection/list
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use bintide/bitmap
use bintide/ladder
use bintide/names
use bintide/types.{Asset, Bin, PoolConfig, PoolDatum, PoolState}
use helpers.{mock_settings_input}

pub const pool_id: ByteArray =
  #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

pub const swap_hash: ByteArray =
  #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

pub const pool_script: ByteArray =
  #"d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0"

/// TESTNET FIXTURE: the tUSD test token's policy.
pub const tusd_policy: ByteArray =
  #"a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"

pub const user_key: ByteArray =
  #"e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0"

pub const seed: OutputReference =
  OutputReference {
    transaction_id: #"5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed",
    output_index: 0,
  }

pub const bin_rent: Int = 2_000_000

pub const locked: Int = 1_000

/// 10 tUSD of value, in scaled units.
pub const min_first: Int = 10_000_000 * 1_000_000_000_000

pub fn ada() -> Asset {
  Asset { policy: "", name: "" }
}

pub fn tusd() -> Asset {
  Asset { policy: tusd_policy, name: "tUSD" }
}

/// The demo configuration (decision D-12), with a bin cap of 5 for tests.
pub fn config() -> PoolConfig {
  PoolConfig {
    base: ada(),
    quote: tusd(),
    base_price_num: 400_000_000_000,
    step_bps: 50,
    fee_bps: 30,
    min_index: -200,
    max_index: 200,
    min_first_deposit: min_first,
    locked_shares: locked,
    max_bins_per_swap: 5,
    bin_rent,
  }
}

pub fn price(index: Int) -> Int {
  ladder.price(400_000_000_000, 50, index)
}

pub fn pool_address() -> Address {
  address.from_script(pool_script)
}

/// The pool address with a stake credential added: the redirect attack.
pub fn redirected_address() -> Address {
  Address {
    payment_credential: Script(pool_script),
    stake_credential: Some(Inline(VerificationKey(user_key))),
  }
}

pub fn user_address() -> Address {
  address.from_verification_key(user_key)
}

pub fn ref(ix: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
    output_index: ix,
  }
}

pub fn bins_with(indices: List<Int>) -> ByteArray {
  list.foldl(indices, bitmap.empty(401), fn(i, acc) { bitmap.set(acc, i + 200) })
}

// ------------------------------------------------------------ pool state

pub fn pool_value() -> Assets {
  assets.from_lovelace(2_000_000) |> assets.add(pool_id, names.pool_nft_name, 1)
}

pub fn pool_output(
  active: Int,
  bins: ByteArray,
  prev: Option<OutputReference>,
) -> Output {
  Output {
    address: pool_address(),
    value: pool_value(),
    datum: InlineDatum(
      PoolState { config: config(), active_index: active, bins, prev_input: prev },
    ),
    reference_script: None,
  }
}

pub fn pool_input(ix: Int, active: Int, bins: ByteArray) -> Input {
  Input { output_reference: ref(ix), output: pool_output(active, bins, None) }
}

// ------------------------------------------------------------------- bins

/// A bin's value: its beacon, `bin_rent` plus `x` lovelace of base, `y` tUSD.
pub fn bin_value(index: Int, x: Int, y: Int) -> Assets {
  assets.from_lovelace(bin_rent + x)
    |> assets.add(tusd_policy, "tUSD", y)
    |> assets.add(pool_id, names.beacon_name(index), 1)
}

pub fn bin_datum(
  index: Int,
  shares: Int,
  prev: Option<OutputReference>,
) -> PoolDatum {
  Bin { index, price_num: price(index), total_shares: shares, prev_input: prev, swept_epoch: 0 }
}

pub fn bin_output(
  index: Int,
  shares: Int,
  x: Int,
  y: Int,
  prev: Option<OutputReference>,
) -> Output {
  Output {
    address: pool_address(),
    value: bin_value(index, x, y),
    datum: InlineDatum(bin_datum(index, shares, prev)),
    reference_script: None,
  }
}

pub fn bin_input(ix: Int, index: Int, shares: Int, x: Int, y: Int) -> Input {
  Input { output_reference: ref(ix), output: bin_output(index, shares, x, y, None) }
}

/// A user's wallet output holding `value`.
pub fn user_output(value: Assets) -> Output {
  Output {
    address: user_address(),
    value,
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

pub fn user_input(ix: Int) -> Input {
  Input {
    output_reference: ref(ix),
    output: user_output(assets.from_lovelace(100_000_000_000)),
  }
}

// ------------------------------------------------------------ transactions

/// Reference inputs: Settings (paused or not) and, optionally, the pool state.
pub fn refs(paused: Bool, pool: Option<Input>) -> List<Input> {
  when pool is {
    Some(p) -> [mock_settings_input(paused), p]
    None -> [mock_settings_input(paused)]
  }
}

/// The withdrawal that shows the `swap` script ran (withdraw-0).
pub fn swap_ran() -> Pairs<Credential, Int> {
  [Pair(Script(swap_hash), 0)]
}

pub fn tx(
  inputs: List<Input>,
  reference_inputs: List<Input>,
  outputs: List<Output>,
  mint: Assets,
) -> Transaction {
  Transaction { ..placeholder, inputs, reference_inputs, outputs, mint }
}
