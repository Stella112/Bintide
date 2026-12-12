//// The price ladder (DESIGN §5). Integer arithmetic only, one fixed-point scale.

use aiken/math

/// The single fixed-point scale: a price is `num / PRICE_SCALE` quote units
/// per base unit.
pub const price_scale: Int = 1_000_000_000_000

const bps: Int = 10_000

/// Price numerator of the bin at `index`, rounded down:
/// `base_price_num * (1 + step_bps / 10000) ^ index`.
pub fn price(base_price_num: Int, step_bps: Int, index: Int) -> Int {
  if index >= 0 {
    base_price_num * math.pow(bps + step_bps, index) / math.pow(bps, index)
  } else {
    base_price_num * math.pow(bps, -index) / math.pow(bps + step_bps, -index)
  }
}

test ladder_index_zero_is_base() {
  price(400_000_000_000, 50, 0) == 400_000_000_000
}

test ladder_one_step_up_and_down() {
  and {
    // 0.4 * 1.005 = 0.402
    price(400_000_000_000, 50, 1) == 402_000_000_000,
    // 0.4 / 1.005 = 0.398009950248756..., rounded down
    price(400_000_000_000, 50, -1) == 398_009_950_248,
  }
}

test ladder_is_strictly_increasing() {
  let p = fn(i) { price(400_000_000_000, 50, i) }
  and {
    p(-200) < p(-199),
    p(-1) < p(0),
    p(0) < p(1),
    p(199) < p(200),
  }
}

// SDK vectors: the TypeScript ladder must return these same numbers
// (INVARIANTS P-3, test `ladder_matches_sdk_vectors` on the SDK side).
test ladder_extremes_vectors() {
  and {
    // Computed independently with Python integers:
    // b * 10050**200 // 10000**200 and b * 10000**200 // 10050**200.
    price(400_000_000_000, 50, 200) == 1_084_606_849_171,
    price(400_000_000_000, 50, -200) == 147_518_891_404,
  }
}
