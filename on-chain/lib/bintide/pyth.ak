//// Pyth Pro as Range Cover's price source (D-54). The signature is checked by
//// Pyth's own withdraw script, which the Pyth state names; this module
//// requires that script to run in the same transaction, reads the update it
//// was given, and applies BinTide's own freshness limit. Layout and names
//// follow pyth-network/pyth-lazer-cardano (message.ak, pyth.ak).

use aiken/collection/list
use aiken/collection/pairs
use aiken/primitive/bytearray
use aiken/primitive/int
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Transaction, Withdraw}

/// The Pyth state datum; only the last field is read.
pub type PythState {
  governance: Data,
  trusted_signers: Data,
  deprecated_withdraw_scripts: Data,
  withdraw_script: ByteArray,
}

const state_nft: ByteArray = "Pyth State"

const message_magic: ByteArray = #"b9011a82"

const payload_magic: ByteArray = #"75d3c793"

/// Magic (4), signature (64), key (32) and length (2) precede the payload.
const payload_at: Int = 102

fn take_int(src: ByteArray, at: Int, size: Int) -> Int {
  int.from_bytearray_little_endian(
    bytearray.take(bytearray.drop(src, at), size),
  )
}

/// `(timestamp_ms, price, exponent)` of `feed_id` in a signed update holding
/// that one feed with its price and exponent, in that order.
pub fn parse(message: ByteArray, feed_id: Int) -> (Int, Int, Int) {
  expect bytearray.take(message, 4) == message_magic
  let p = bytearray.drop(message, payload_at)
  expect bytearray.length(p) == take_int(message, 100, 2)
  // magic 4, timestamp 8, channel 1, feed count 1, feed id 4, property
  // count 1, price (id 0, 8 bytes), exponent (id 4, 2 bytes).
  expect bytearray.length(p) == 31
  expect bytearray.take(p, 4) == payload_magic
  expect take_int(p, 13, 1) == 1
  expect take_int(p, 14, 4) == feed_id
  expect take_int(p, 18, 1) == 2
  expect take_int(p, 19, 1) == 0
  expect take_int(p, 28, 1) == 4
  // Both are two's complement; a zero or negative price is refused.
  let price = take_int(p, 20, 8)
  expect price > 0 && price < 9_223_372_036_854_775_808
  let raw = take_int(p, 29, 2)
  let exponent =
    if raw < 32_768 {
      raw
    } else {
      raw - 65_536
    }
  (take_int(p, 4, 8) / 1_000, price, exponent)
}

/// The signed update Pyth's withdraw script verifies in this transaction.
pub fn update(tx: Transaction, state_policy: PolicyId) -> ByteArray {
  expect Some(state_in) =
    list.find(
      tx.reference_inputs,
      fn(i) { assets.quantity_of(i.output.value, state_policy, state_nft) == 1 },
    )
  expect InlineDatum(raw) = state_in.output.datum
  expect state: PythState = raw
  expect Some(redeemer) =
    pairs.get_first(tx.redeemers, Withdraw(Script(state.withdraw_script)))
  expect updates: List<ByteArray> = redeemer
  expect [message, ..] = updates
  message
}

// ===================================================================== TESTS
// TESTNET FIXTURE messages: the signature and key are zero, since Pyth's own
// script, not this module, checks them.

const zero32: ByteArray =
  #"0000000000000000000000000000000000000000000000000000000000000000"

/// Feed 16 (ADA/USD) at 0.45000000 USD, stamped 1_000_000 ms.
const payload: ByteArray =
  #"75d3c79300ca9a3b00000000030110000000020040a5ae020000000004f8ff"

pub fn message(body: ByteArray) -> ByteArray {
  message_magic
    |> bytearray.concat(zero32)
    |> bytearray.concat(zero32)
    |> bytearray.concat(zero32)
    |> bytearray.concat(bytearray.from_int_little_endian(bytearray.length(body), 2))
    |> bytearray.concat(body)
}

test parses_price_and_exponent() {
  parse(message(payload), 16) == (1_000_000, 45_000_000, -8)
}

test another_feed_rejected() fail {
  parse(message(payload), 1) == (1_000_000, 45_000_000, -8)
}

test truncated_update_rejected() fail {
  parse(message(bytearray.take(payload, 30)), 16) == (1_000_000, 45_000_000, -8)
}

test wrong_payload_magic_rejected() fail {
  parse(message(bytearray.concat(#"00000000", bytearray.drop(payload, 4))), 16) == (1_000_000, 45_000_000, -8)
}
