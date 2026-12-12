//// Asset names under the pool policy (DESIGN §4). A bin's beacon and its share
//// token are known from its index alone, so every bin of a pool is found by
//// querying one policy id.

use aiken/builtin
use aiken/primitive/bytearray

/// Asset name of the pool NFT.
pub const pool_nft_name: ByteArray = #"00"

const beacon_prefix: Int = 1

const share_prefix: Int = 2

/// Indices are stored offset by this value in two big-endian bytes, so the
/// ladder range must lie within [-32768, 32767].
pub const index_offset: Int = 32768

fn encode(prefix: Int, index: Int) -> ByteArray {
  bytearray.push(bytearray.from_int_big_endian(index + index_offset, 2), prefix)
}

/// Beacon of the bin at `index`.
pub fn beacon_name(index: Int) -> ByteArray {
  encode(beacon_prefix, index)
}

/// Share token of the bin at `index`.
pub fn share_name(index: Int) -> ByteArray {
  encode(share_prefix, index)
}

/// The bin index of a share token name, or `None` if it is not one.
pub fn share_index(name: ByteArray) -> Option<Int> {
  if bytearray.length(name) == 3 && builtin.index_bytearray(name, 0) == share_prefix {
    Some(bytearray.to_int_big_endian(bytearray.drop(name, 1)) - index_offset)
  } else {
    None
  }
}

/// The bin index of a beacon name, or `None` if it is not one.
pub fn beacon_index(name: ByteArray) -> Option<Int> {
  if bytearray.length(name) == 3 && builtin.index_bytearray(name, 0) == beacon_prefix {
    Some(bytearray.to_int_big_endian(bytearray.drop(name, 1)) - index_offset)
  } else {
    None
  }
}

test names_round_trip() {
  and {
    beacon_index(beacon_name(0)) == Some(0),
    beacon_index(beacon_name(-200)) == Some(-200),
    beacon_index(beacon_name(32767)) == Some(32767),
    beacon_index(beacon_name(-32768)) == Some(-32768),
    share_index(share_name(-1)) == Some(-1),
  }
}

test names_are_distinct() {
  and {
    beacon_name(5) != share_name(5),
    beacon_index(share_name(5)) == None,
    share_index(beacon_name(5)) == None,
    share_index(pool_nft_name) == None,
    beacon_index(pool_nft_name) == None,
  }
}

test name_encoding_is_fixed() {
  and {
    beacon_name(0) == #"018000",
    share_name(-1) == #"027fff",
  }
}
