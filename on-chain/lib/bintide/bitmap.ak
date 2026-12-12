//// The bins bitmap in the pool state (DESIGN §4.1, decision D-15). Bit `pos`
//// is bit `pos % 8` of byte `pos / 8`, most significant bit first, the same
//// convention as the stdlib's `bytearray.test_bit`.

use aiken/builtin
use aiken/math
use aiken/primitive/bytearray

/// An all-clear bitmap with room for `bits` bits.
pub fn empty(bits: Int) -> ByteArray {
  bytearray.from_int_big_endian(0, ( bits + 7 ) / 8)
}

/// Is bit `pos` set?
pub fn is_set(self: ByteArray, pos: Int) -> Bool {
  bytearray.test_bit(self, pos)
}

/// Set bit `pos`. Fails if it is already set or out of range, so a bin can
/// be added only once (INVARIANTS P-2).
pub fn set(self: ByteArray, pos: Int) -> ByteArray {
  let byte_ix = pos / 8
  let mask = 128 / math.pow2(pos % 8)
  let byte = builtin.index_bytearray(self, byte_ix)
  expect byte / mask % 2 == 0
  bytearray.concat(
    bytearray.take(self, byte_ix),
    bytearray.push(bytearray.drop(self, byte_ix + 1), byte + mask),
  )
}

test bitmap_empty_length() {
  and {
    bytearray.length(empty(401)) == 51,
    bytearray.length(empty(8)) == 1,
    bytearray.length(empty(9)) == 2,
  }
}

test bitmap_set_matches_test_bit() {
  let b = empty(401) |> set(0) |> set(7) |> set(8) |> set(400)
  and {
    is_set(b, 0),
    is_set(b, 7),
    is_set(b, 8),
    is_set(b, 400),
    !is_set(b, 1),
    !is_set(b, 9),
    !is_set(b, 399),
    bytearray.length(b) == 51,
  }
}

test bitmap_set_twice_fails() fail {
  bytearray.length(empty(16) |> set(3) |> set(3)) == 2
}

test bitmap_set_out_of_range_fails() fail {
  bytearray.length(set(empty(16), 16)) == 2
}
