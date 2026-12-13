//// Range Cover arithmetic (DESIGN §7 and §13): the payout formula, the
//// premium model, values in lovelace and the divergence rule. Integer only;
//// every rounding favours the cover pool. Mirrored off-chain in
//// off-chain/src/bintide/cover.ts. A MODEL, not an actuarial rate.

use aiken/math

pub const bps: Int = 10_000

/// One day in POSIX ms.
pub const day_ms: Int = 86_400_000

/// The pricing rule these functions implement (policy datum `rule_version`).
pub const rule_version: Int = 1

/// `min(cap, cover_bps * max(0, hold - redeem - deductible) / 10000)`,
/// rounded down (INVARIANTS C-1, V-4). Fees earned are inside `redeem`, so
/// they reduce the shortfall.
pub fn payout(
  hold: Int,
  redeem: Int,
  deductible: Int,
  cover_bps: Int,
  cap: Int,
) -> Int {
  let shortfall = hold - redeem - deductible
  if shortfall <= 0 {
    0
  } else {
    math.min(cap, cover_bps * shortfall / bps)
  }
}

/// The premium model's constants, in bps of the cap (decisions D-11, D-31).
pub type PremiumModel {
  r0: Int,
  kt: Int,
  ku: Int,
  kw: Int,
  kd: Int,
  /// Volatility weight (D-44): bps of rate per 100 bps of measured volatility.
  kv: Int,
}

/// `rate = r0 + kt * term_days + ku * utilisation_bps / 100
///        + kw * 100 / width_bins + kd * 100 / (1 + distance_bins)
///        + kv * vol_bps / 100`;
/// `premium = ceil(cap * rate / 10000)`, with `term_days` rounded up
/// (INVARIANTS C-2).
pub fn premium(
  model: PremiumModel,
  cap: Int,
  width_bins: Int,
  term_ms: Int,
  distance_bins: Int,
  utilisation_bps: Int,
  vol_bps: Int,
) -> Int {
  expect width_bins >= 1 && term_ms > 0 && distance_bins >= 0 && cap > 0 && vol_bps >= 0
  let term_days = ( term_ms + day_ms - 1 ) / day_ms
  let rate =
    model.r0 + model.kt * term_days + model.ku * utilisation_bps / 100 + model.kw * 100 / width_bins + model.kd * 100 / (
      1 + distance_bins
    ) + model.kv * vol_bps / 100
  ( cap * rate + bps - 1 ) / bps
}

/// The value of `base` and `quote` amounts in lovelace, at feed prices in
/// lovelace per unit scaled by `scale`; rounded down.
pub fn value(base: Int, quote: Int, base_price: Int, quote_price: Int, scale: Int) -> Int {
  ( base * base_price + quote * quote_price ) / scale
}

/// True when the external price (quote per base, scaled) and the pool's
/// observed price differ by more than `divergence_bps` of the observed price.
pub fn diverged(external: Int, observed: Int, divergence_bps: Int) -> Bool {
  math.abs(external - observed) * bps > divergence_bps * observed
}

// ------------------------------------------------------------------ tests
// The five payout cases the build prompt names (INVARIANTS C-1).

test payout_no_loss() {
  payout(1_000, 1_000, 0, 10_000, 500) == 0 && payout(1_000, 1_200, 0, 10_000, 500) == 0
}

test payout_loss_below_deductible() {
  payout(1_000, 950, 50, 10_000, 500) == 0 && payout(1_000, 951, 50, 10_000, 500) == 0
}

test payout_loss_above_cap() {
  payout(10_000, 1_000, 0, 10_000, 500) == 500
}

test payout_fees_exceed_loss() {
  // Price moved against the position by 300, fees earned 400: no shortfall.
  let hold = 10_000
  let redeem = 10_000 - 300 + 400
  payout(hold, redeem, 0, 10_000, 5_000) == 0
}

test payout_rounding_one_unit() {
  // 1 unit of shortfall at 80% cover rounds down to 0; 2 units to 1.
  payout(1_001, 1_000, 0, 8_000, 500) == 0 && payout(1_002, 1_000, 0, 8_000, 500) == 1
}

test payout_partial_cover() {
  // Shortfall 1_000 less deductible 100 = 900, at 50% = 450.
  payout(5_000, 4_000, 100, 5_000, 10_000) == 450
}

test premium_rises_with_volatility() {
  // 100 bps of volatility adds kv = 10 bps of rate: 1_000 lovelace on 1 ADA.
  and {
    premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 5_000, 100) == premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 5_000, 0) + 1_000,
    premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 5_000, 300) > premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 5_000, 100),
  }
}

fn demo() -> PremiumModel {
  PremiumModel { r0: 100, kt: 5, ku: 1, kw: 2, kd: 1, kv: 10 }
}

test premium_worked_example() {
  // D-31: 10 bins at the price, 7 days, 50% utilisation: 305 bps of the cap.
  premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 5_000, 0) == 30_500
}

test premium_monotonic_term() {
  premium(demo(), 1_000_000, 10, 8 * day_ms, 0, 5_000, 0) > premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 5_000, 0)
}

test premium_monotonic_utilisation() {
  premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 6_000, 0) > premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 5_000, 0)
}

test premium_monotonic_width() {
  premium(demo(), 1_000_000, 5, 7 * day_ms, 0, 5_000, 0) > premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 5_000, 0)
}

test premium_monotonic_distance() {
  premium(demo(), 1_000_000, 10, 7 * day_ms, 0, 5_000, 0) > premium(demo(), 1_000_000, 10, 7 * day_ms, 3, 5_000, 0)
}

test premium_rounding_up() {
  // A part day counts as a day; a fraction of a lovelace rounds up.
  premium(demo(), 1_000_000, 10, 1, 0, 5_000, 0) == premium(demo(), 1_000_000, 10, day_ms, 0, 5_000, 0) && premium(
    demo(),
    1,
    10,
    day_ms,
    0,
    0,
    0,
  ) == 1
}

test diverged_beyond_tolerance() {
  !diverged(1_050, 1_000, 500) && diverged(1_051, 1_000, 500) && diverged(949, 1_000, 500)
}
