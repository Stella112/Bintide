//// The PriceSource for Range Cover (DESIGN §13.1, decision D-28). Tier 1 reads
//// a TESTNET FIXTURE signed feed; Pyth would replace `read` and nothing else.
////
//// The cover contract enforces every check here (INVARIANTS V-1): the feed's
//// signature alone does not prove a price is recent.

use aiken/collection/list
use aiken/crypto.{VerificationKey}
use aiken/primitive/bytearray
use cardano/transaction.{InlineDatum, Input}

/// TESTNET FIXTURE: a price signed by the feed key. Prices are lovelace per
/// unit of each asset, scaled by 10^12; `timestamp` is POSIX ms.
pub type PriceFeed {
  pair_id: ByteArray,
  base_price: Int,
  quote_price: Int,
  timestamp: Int,
  signature: ByteArray,
}

/// The bytes the feed key signs.
pub fn message(pair_id: ByteArray, base_price: Int, quote_price: Int, timestamp: Int) -> ByteArray {
  pair_id
    |> bytearray.concat(bytearray.from_int_big_endian(base_price, 16))
    |> bytearray.concat(bytearray.from_int_big_endian(quote_price, 16))
    |> bytearray.concat(bytearray.from_int_big_endian(timestamp, 8))
}

/// `(base_price, quote_price)` from the feed at `refs[feed_ix]`, after the
/// signature, pair and freshness checks. `now` is the validity interval's
/// lower bound (already checked bounded and narrow by the caller).
pub fn read(
  refs: List<Input>,
  feed_ix: Int,
  feed_key: VerificationKey,
  pair_id: ByteArray,
  now: Int,
  max_age_ms: Int,
) -> (Int, Int) {
  expect Some(input) = list.at(refs, feed_ix)
  expect InlineDatum(raw) = input.output.datum
  expect feed: PriceFeed = raw
  expect feed.pair_id == pair_id
  expect
    crypto.verify_ed25519_signature(
      feed_key,
      message(feed.pair_id, feed.base_price, feed.quote_price, feed.timestamp),
      feed.signature,
    )
  expect feed.timestamp >= now - max_age_ms
  expect feed.base_price > 0 && feed.quote_price > 0
  (feed.base_price, feed.quote_price)
}
