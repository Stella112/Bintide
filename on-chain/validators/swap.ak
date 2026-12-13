//// The `swap` withdraw-0 script (DESIGN §6.3, decision D-8). It runs once
//// per swap and checks every bin the swap spends; each bin's `pool_spend`
//// only checks that this script ran (INVARIANTS S-1).
////
//// Invariant IDs refer to docs/INVARIANTS.md.

use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/int
use cardano/address.{Credential}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use bintide/bitmap
use bintide/ladder
use bintide/names
use bintide/reserves
use bintide/types.{
  Bin, BuyBase, Direction, PoolConfig, PoolDatum, PoolState, SellBase,
  SwapRedeemer,
}
use contracts_library/withdraw_zero
use protocol_settings.{Params}
use aiken/fuzz
use bintide/fixtures.{
  bin_input, bin_output, bins_with, pool_input, pool_output, ref, refs,
  swap_ran, user_input,
}
use cardano/address.{Script}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{Transaction as Tx}
use helpers.{
  mock_settings_with_fee, test_settings_policy, test_settings_token_name,
  test_treasury_key,
}

fn pool_datum(output: Output) -> PoolDatum {
  expect InlineDatum(raw) = output.datum
  expect datum: PoolDatum = raw
  datum
}

/// The bins spent by the swap: every input holding a beacon of this pool,
/// with its index, sorted in the swap's direction.
fn spent_bins(
  inputs: List<Input>,
  pool_id: PolicyId,
  direction: Direction,
) -> List<(Int, Input)> {
  let bins =
    list.filter_map(
      inputs,
      fn(input) {
        when dict.to_pairs(assets.tokens(input.output.value, pool_id)) is {
          [Pair(name, 1)] ->
            when names.beacon_index(name) is {
              Some(index) -> Some((index, input))
              None -> None
            }
          _ -> None
        }
      },
    )
  list.sort(
    bins,
    fn(a, b) {
      when direction is {
        BuyBase -> int.compare(a.1st, b.1st)
        SellBase -> int.compare(b.1st, a.1st)
      }
    },
  )
}


/// No bin exists strictly between `from` and `to` (S-3: nothing skipped).
fn none_between(bins: ByteArray, min_index: Int, from: Int, to: Int) -> Bool {
  let step =
    if to > from {
      1
    } else {
      -1
    }
  let next = from + step
  if next == to {
    True
  } else {
    !bitmap.is_set(bins, next - min_index) && none_between(
      bins,
      min_index,
      next,
      to,
    )
  }
}

/// S-2: the pool is paid at least the bin's fixed price after the fee, and
/// rounding favours the pool. P-4, P-7, S-6: the bin continues unchanged
/// except for its base and quote amounts.
///
/// It returns a Bool that every caller uses. (An unused `let` binding is
/// dropped by the compiler, so a check must never hide inside one.)
fn check_bin(
  config: PoolConfig,
  direction: Direction,
  index: Int,
  input: Input,
  output: Output,
  pool_id: PolicyId,
) -> Bool {
  expect Bin { index: datum_index, price_num, total_shares, swept_epoch, .. } =
    pool_datum(input.output)
  let (x0, y0) = reserves.of(input.output.value, config)
  let (x1, y1) = reserves.of(output.value, config)
  let (d_in, d_out) =
    when direction is {
      BuyBase -> (y1 - y0, x0 - x1)
      SellBase -> (x1 - x0, y0 - y1)
    }
  let fee = ( d_in * config.fee_bps + 9_999 ) / 10_000
  let paid_enough =
    when direction is {
      BuyBase -> d_out * price_num <= ( d_in - fee ) * ladder.price_scale
      SellBase -> d_out * ladder.price_scale <= ( d_in - fee ) * price_num
    }
  and {
    datum_index == index,
    d_in >= 0,
    d_out >= 0,
    x1 >= 0,
    y1 >= 0,
    paid_enough,
    pool_datum(output) == Bin {
      index,
      price_num,
      total_shares,
      prev_input: Some(input.output_reference),
      swept_epoch,
    },
    output.address == input.output.address,
    reserves.holds_only_beacon(output.value, pool_id, index),
    reserves.only_pair_changed(input.output.value, output.value, config),
  }
}

/// The bin's reserve of the asset the swap takes, after the swap.
fn taken_after(config: PoolConfig, direction: Direction, output: Output) -> Int {
  let (x1, y1) = reserves.of(output.value, config)
  when direction is {
    BuyBase -> x1
    SellBase -> y1
  }
}

/// What the swap paid into its bins, net, in the input asset.
fn total_in(
  config: PoolConfig,
  direction: Direction,
  outputs: List<Output>,
  paired: List<((Int, Input), Int)>,
) -> Int {
  list.foldl(
    paired,
    0,
    fn(entry, acc) {
      let ((_, input), out_ix) = entry
      expect Some(output) = list.at(outputs, out_ix)
      let (x0, y0) = reserves.of(input.output.value, config)
      let (x1, y1) = reserves.of(output.value, config)
      when direction is {
        BuyBase -> acc + y1 - y0
        SellBase -> acc + x1 - x0
      }
    },
  )
}

/// D-39, S-9: the treasury (Settings' `fee_to`) is paid at least the protocol
/// fee, `ceil(paid_in * rate / 10_000)` of the input asset, rate capped at
/// 1%. With a rate of zero nothing is required.
fn protocol_fee_paid(
  settings: Params,
  config: PoolConfig,
  direction: Direction,
  outputs: List<Output>,
  paid_in: Int,
) -> Bool {
  let rate = protocol_settings.fee_bps(settings)
  if rate == 0 {
    True
  } else {
    let owed = ( paid_in * rate + 9_999 ) / 10_000
    let asset =
      when direction is {
        BuyBase -> config.quote
        SellBase -> config.base
      }
    let paid =
      list.foldl(
        outputs,
        0,
        fn(o, acc) {
          if o.address.payment_credential == settings.fee_to {
            acc + assets.quantity_of(o.value, asset.policy, asset.name)
          } else {
            acc
          }
        },
      )
    paid >= owed
  }
}

validator swap(
  pool_id: PolicyId,
  settings_policy: PolicyId,
  settings_name: ByteArray,
) {
  withdraw(redeemer: SwapRedeemer, _account: Credential, tx: Transaction) {
    let SwapRedeemer { direction, pool_out_ix, bin_out_ixs } = redeemer
    // S-8
    let settings = protocol_settings.read(tx, settings_policy, settings_name)
    expect !settings.pause_protocol
    // No pool token is minted or burned in a swap.
    expect dict.is_empty(assets.tokens(tx.mint, pool_id))
    // The pool-state input.
    expect Some(pool_in) =
      list.find(
        tx.inputs,
        fn(i) {
          assets.quantity_of(i.output.value, pool_id, names.pool_nft_name) == 1
        },
      )
    expect PoolState { config, active_index, bins, .. } =
      pool_datum(pool_in.output)
    let spent = spent_bins(tx.inputs, pool_id, direction)
    let count = list.length(spent)
    // S-4
    expect count >= 1 && count <= config.max_bins_per_swap
    expect list.length(bin_out_ixs) == count
    expect Some((first_index, _)) = list.head(spent)
    expect Some((last_index, _)) = list.last(spent)
    // S-3: the first bin is the first existing bin at or beyond the active
    // index in the swap's direction.
    let behind =
      when direction is {
        BuyBase -> {
          expect first_index >= active_index
          active_index - 1
        }
        SellBase -> {
          expect first_index <= active_index
          active_index + 1
        }
      }
    expect none_between(bins, config.min_index, behind, first_index)
    let paired = list.zip(spent, bin_out_ixs)
    expect
      check_bins(config, direction, bins, pool_id, tx.outputs, paired, last_index)
    // S-9: the protocol fee.
    expect
      protocol_fee_paid(
        settings,
        config,
        direction,
        tx.outputs,
        total_in(config, direction, tx.outputs, paired),
      )
    // S-5, P-6, P-7: the pool-state continuing output.
    expect Some(pool_out) = list.at(tx.outputs, pool_out_ix)
    and {
      pool_datum(pool_out) == PoolState {
        config,
        active_index: last_index,
        bins,
        prev_input: Some(pool_in.output_reference),
      },
      pool_out.address == pool_in.output.address,
      pool_out.value == pool_in.output.value,
    }
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

/// Checks each bin in swap order: S-2 per bin, S-3 consecutive existing bins
/// with none skipped, and every bin but the last emptied of the taken asset.
fn check_bins(
  config: PoolConfig,
  direction: Direction,
  bins: ByteArray,
  pool_id: PolicyId,
  outputs: List<Output>,
  paired: List<((Int, Input), Int)>,
  last_index: Int,
) -> Bool {
  when paired is {
    [] -> True
    [((index, input), out_ix), ..rest] -> {
      expect Some(output) = list.at(outputs, out_ix)
      let bin_ok = check_bin(config, direction, index, input, output, pool_id)
      when rest is {
        [] -> bin_ok && index == last_index
        [((next_index, _), _), ..] -> and {
            bin_ok,
            taken_after(config, direction, output) == 0,
            none_between(bins, config.min_index, index, next_index),
            check_bins(
              config,
              direction,
              bins,
              pool_id,
              outputs,
              rest,
              last_index,
            ),
          }
      }
    }
  }
}

// ===================================================================== TESTS
// Each test names the invariant it attacks (docs/INVARIANTS.md). Amounts are
// the exact minimums computed independently with Python integers.

fn run_swap(r: SwapRedeemer, t: Tx) -> Bool {
  swap.withdraw(
    fixtures.pool_id,
    test_settings_policy,
    test_settings_token_name,
    r,
    Script(fixtures.swap_hash),
    t,
  )
}

fn swap_tx(inputs, outputs, paused: Bool) -> Tx {
  Tx { ..fixtures.tx(inputs, refs(paused, None), outputs, assets.zero), withdrawals: swap_ran() }
}

fn buy(outs: List<Int>) -> SwapRedeemer {
  SwapRedeemer { direction: BuyBase, pool_out_ix: 0, bin_out_ixs: outs }
}

// BuyBase from active bin 0 into bin 1, bins 0..2 exist, each holding 10 ADA.
// Bin 0 at 0.4: 10 ADA needs 4_012_037 tUSD. Bin 1 at 0.402: 5 ADA needs
// 2_016_049 tUSD.
fn buy_two(pay0: Int, x0_after: Int, pay1: Int, x1_after: Int) -> Tx {
  let bins = bins_with([0, 1, 2])
  swap_tx(
    [pool_input(0, 0, bins), bin_input(1, 0, 100, 10_000_000, 0), bin_input(2, 1, 100, 10_000_000, 0), user_input(3)],
    [
      pool_output(1, bins, Some(ref(0))),
      bin_output(0, 100, x0_after, pay0, Some(ref(1))),
      bin_output(1, 100, x1_after, pay1, Some(ref(2))),
    ],
    False,
  )
}

test swap_multi_bin_accepted() {
  run_swap(buy([1, 2]), buy_two(4_012_037, 0, 2_016_049, 5_000_000))
}

test swap_underpays_first_bin_by_one_unit_rejected() fail {
  run_swap(buy([1, 2]), buy_two(4_012_036, 0, 2_016_049, 5_000_000))
}

test swap_underpays_last_bin_by_one_unit_rejected() fail {
  run_swap(buy([1, 2]), buy_two(4_012_037, 0, 2_016_048, 5_000_000))
}

fn swap_fee_rounding_one_unit_tx(pay: Int) -> Tx {
  // 1 lovelace at 0.4 is 0.4 tUSD units: with the fee rounded up the pool
  // needs 2 units; 1 is not enough.
    swap_tx(
      [pool_input(0, 0, bins_with([0])), bin_input(1, 0, 100, 10_000_000, 0)],
      [pool_output(0, bins_with([0]), Some(ref(0))), bin_output(0, 100, 9_999_999, pay, Some(ref(1)))],
      False,
    )
}

test swap_fee_rounding_one_unit_accepted() {
  run_swap(buy([1]), swap_fee_rounding_one_unit_tx(2))
}

test swap_fee_rounding_one_unit_short_by_one_rejected() fail {
  run_swap(buy([1]), swap_fee_rounding_one_unit_tx(1))
}

fn swap_largest_amounts_tx(pay: Int) -> Tx {
  // 10^15 lovelace (a billion ADA) needs 401_203_610_832_498 tUSD units.
    swap_tx(
      [pool_input(0, 0, bins_with([0])), bin_input(1, 0, 100, 1_000_000_000_000_000, 0)],
      [pool_output(0, bins_with([0]), Some(ref(0))), bin_output(0, 100, 0, pay, Some(ref(1)))],
      False,
    )
}

test swap_largest_amounts_accepted() {
  run_swap(buy([1]), swap_largest_amounts_tx(401_203_610_832_498))
}

test swap_largest_amounts_short_by_one_rejected() fail {
  run_swap(buy([1]), swap_largest_amounts_tx(401_203_610_832_497))
}

test swap_fee_stays_in_bin() fail {
  // The 0.3% fee is not paid out: the bin keeps every unit paid in, so a
  // bin output holding less quote than was paid is the pool losing the fee.
  run_swap(buy([1, 2]), buy_two(4_000_000, 0, 2_016_049, 5_000_000))
}

// SellBase from active bin 0 (holding 4 tUSD) into bin -1 (holding 5 tUSD).
// Taking all 4 tUSD of bin 0 needs 10_030_091 lovelace; 1 tUSD of bin -1
// at 0.398009950248 needs 2_520_062 lovelace.
fn sell_two(pay: Int) -> Tx {
  let bins = bins_with([-1, 0])
  swap_tx(
    [pool_input(0, 0, bins), bin_input(1, 0, 100, 0, 4_000_000), bin_input(2, -1, 100, 0, 5_000_000)],
    [pool_output(-1, bins, Some(ref(0))), bin_output(0, 100, 10_030_091, 0, Some(ref(1))), bin_output(-1, 100, pay, 4_000_000, Some(ref(2)))],
    False,
  )
}

fn sell() -> SwapRedeemer {
  SwapRedeemer { direction: SellBase, pool_out_ix: 0, bin_out_ixs: [1, 2] }
}

test sell_base_multi_bin_accepted() {
  run_swap(sell(), sell_two(2_520_062))
}

test sell_base_underpays_by_one_unit_rejected() fail {
  run_swap(sell(), sell_two(2_520_061))
}

test swap_skipping_bin_with_liquidity_rejected() fail {
  // Bin 0 keeps 1 lovelace of base while the swap continues into bin 1.
  run_swap(buy([1, 2]), buy_two(4_012_037, 1, 2_016_049, 5_000_000))
}

test swap_skipping_existing_bin_rejected() fail {
  // Bins 0, 1, 2 exist; the swap spends 0 and 2.
  let bins = bins_with([0, 1, 2])
  let t =
    swap_tx(
      [pool_input(0, 0, bins), bin_input(1, 0, 100, 10_000_000, 0), bin_input(2, 2, 100, 10_000_000, 0)],
      [pool_output(2, bins, Some(ref(0))), bin_output(0, 100, 0, 4_012_037, Some(ref(1))), bin_output(2, 100, 0, 4_052_257, Some(ref(2)))],
      False,
    )
  run_swap(buy([1, 2]), t)
}

test swap_over_missing_index_accepted() {
  // Bins 0, 1, 4 exist; indices 2 and 3 have no bin, so the swap steps over
  // them. All of bin 0 and 1, then 3 ADA of bin 4.
  let bins = bins_with([0, 1, 4])
  let t =
    swap_tx(
      [pool_input(0, 0, bins), bin_input(1, 0, 100, 10_000_000, 0), bin_input(2, 1, 100, 10_000_000, 0), bin_input(3, 4, 100, 10_000_000, 0)],
      [
        pool_output(4, bins, Some(ref(0))),
        bin_output(0, 100, 0, 4_012_037, Some(ref(1))),
        bin_output(1, 100, 0, 4_032_097, Some(ref(2))),
        bin_output(4, 100, 7_000_000, 1_227_865, Some(ref(3))),
      ],
      False,
    )
  run_swap(buy([1, 2, 3]), t)
}

test swap_not_starting_at_active_rejected() fail {
  // Bin 0 is active and holds base, but the swap starts at bin 1.
  let bins = bins_with([0, 1, 2])
  let t =
    swap_tx(
      [pool_input(0, 0, bins), bin_input(2, 1, 100, 10_000_000, 0)],
      [pool_output(1, bins, Some(ref(0))), bin_output(1, 100, 5_000_000, 2_016_049, Some(ref(2)))],
      False,
    )
  run_swap(buy([1]), t)
}

test swap_starting_below_active_rejected() fail {
  // A BuyBase swap may not start below the active bin.
  let bins = bins_with([-1, 0])
  let t =
    swap_tx(
      [pool_input(0, 0, bins), bin_input(2, -1, 100, 10_000_000, 0)],
      [pool_output(-1, bins, Some(ref(0))), bin_output(-1, 100, 5_000_000, 2_000_000, Some(ref(2)))],
      False,
    )
  run_swap(buy([1]), t)
}

// Bins 0..n-1 are empty of base except the last; the swap moves the price
// through them without trading.
fn walk(n: Int) -> (Tx, SwapRedeemer) {
  let indices = list.range(0, n - 1)
  let bins = bins_with(list.range(0, 6))
  let bin_ins =
    list.map(indices, fn(i) { bin_input(i + 1, i, 100, if i == n - 1 { 1_000_000 } else { 0 }, 0) })
  let bin_outs =
    list.map(indices, fn(i) { bin_output(i, 100, if i == n - 1 { 1_000_000 } else { 0 }, 0, Some(ref(i + 1))) })
  (
    swap_tx([pool_input(0, 0, bins), ..bin_ins], [pool_output(n - 1, bins, Some(ref(0))), ..bin_outs], False),
    buy(list.range(1, n)),
  )
}

test swap_over_bin_cap_rejected() fail {
  // The test configuration caps a swap at 5 bins.
  let (t, r) = walk(6)
  run_swap(r, t)
}

test swap_at_bin_cap_accepted() {
  let (t, r) = walk(5)
  run_swap(r, t)
}

test swap_wrong_new_active_rejected() fail {
  let t = buy_two(4_012_037, 0, 2_016_049, 5_000_000)
  let wrong = Tx { ..t, outputs: [pool_output(0, bins_with([0, 1, 2]), Some(ref(0))), ..list.drop(t.outputs, 1)] }
  run_swap(buy([1, 2]), wrong)
}

test swap_takes_bin_rent_rejected() fail {
  // Bin 1 pays out 1 lovelace of its rent on top of its 10 ADA.
  run_swap(buy([1, 2]), buy_two(4_012_037, 0, 4_032_098, -1))
}

test swap_changes_other_asset_rejected() fail {
  let t = buy_two(4_012_037, 0, 2_016_049, 5_000_000)
  let extra = Output { ..bin_output(1, 100, 5_000_000, 2_016_049, Some(ref(2))), value: assets.add(fixtures.bin_value(1, 5_000_000, 2_016_049), #"abcd", "junk", 1) }
  run_swap(buy([1, 2]), Tx { ..t, outputs: [pool_output(1, bins_with([0, 1, 2]), Some(ref(0))), bin_output(0, 100, 0, 4_012_037, Some(ref(1))), extra] })
}

test swap_zero_amount_rejected() fail {
  // A zero trade cannot move the price past a bin that still holds base.
  run_swap(buy([1, 2]), buy_two(0, 10_000_000, 0, 10_000_000))
}

test swap_while_paused_rejected() fail {
  let t = buy_two(4_012_037, 0, 2_016_049, 5_000_000)
  run_swap(buy([1, 2]), Tx { ..t, reference_inputs: refs(True, None) })
}

test double_satisfaction_two_bins_one_output_rejected() fail {
  // Both bins point at the same output.
  run_swap(buy([1, 1]), buy_two(4_012_037, 0, 2_016_049, 5_000_000))
}

test swap_wrong_prev_input_rejected() fail {
  let t = buy_two(4_012_037, 0, 2_016_049, 5_000_000)
  let swapped = Tx { ..t, outputs: [pool_output(1, bins_with([0, 1, 2]), Some(ref(0))), bin_output(0, 100, 0, 4_012_037, Some(ref(2))), bin_output(1, 100, 5_000_000, 2_016_049, Some(ref(1)))] }
  run_swap(buy([1, 2]), swapped)
}

test swap_with_mint_rejected() fail {
  let t = buy_two(4_012_037, 0, 2_016_049, 5_000_000)
  run_swap(buy([1, 2]), Tx { ..t, mint: assets.from_asset(fixtures.pool_id, names.share_name(0), 1) })
}

test swap_bin_output_redirected_rejected() fail {
  let t = buy_two(4_012_037, 0, 2_016_049, 5_000_000)
  let moved = Output { ..bin_output(1, 100, 5_000_000, 2_016_049, Some(ref(2))), address: fixtures.redirected_address() }
  run_swap(buy([1, 2]), Tx { ..t, outputs: [pool_output(1, bins_with([0, 1, 2]), Some(ref(0))), bin_output(0, 100, 0, 4_012_037, Some(ref(1))), moved] })
}

test swap_changes_shares_rejected() fail {
  let t = buy_two(4_012_037, 0, 2_016_049, 5_000_000)
  run_swap(buy([1, 2]), Tx { ..t, outputs: [pool_output(1, bins_with([0, 1, 2]), Some(ref(0))), bin_output(0, 99, 0, 4_012_037, Some(ref(1))), bin_output(1, 100, 5_000_000, 2_016_049, Some(ref(2)))] })
}

test swap_accepts_registration_only() {
  and {
    swap.publish(fixtures.pool_id, test_settings_policy, test_settings_token_name, Void, RegisterCredential { credential: Script(fixtures.swap_hash), deposit: Never }, fixtures.tx([], [], [], assets.zero)),
    !swap.publish(fixtures.pool_id, test_settings_policy, test_settings_token_name, Void, UnregisterCredential { credential: Script(fixtures.swap_hash), refund: Never }, fixtures.tx([], [], [], assets.zero)),
  }
}

// ------------------------------------------------------- property tests (S-7)
// Random single-bin trades against `check_bin`, the rule every bin of a swap
// must pass. Bins anywhere on the demo ladder, both directions, reserves up
// to 10^15 units, and payments around the bin's price.

type SwapCase {
  buy: Bool,
  index: Int,
  reserve: Int,
  d_out: Int,
  d_in: Int,
}

fn bin_value_at(price_num: Int, x: Int, y: Int) -> Int {
  x * price_num + y * ladder.price_scale
}

fn net_needed(buy: Bool, d_out: Int, price_num: Int) -> Int {
  // ceil(d_out * price / scale) for BuyBase, ceil(d_out * scale / price) for SellBase
  if buy {
    ( d_out * price_num + ladder.price_scale - 1 ) / ladder.price_scale
  } else {
    ( d_out * ladder.price_scale + price_num - 1 ) / price_num
  }
}

fn swap_case() -> Fuzzer<SwapCase> {
  let buy <- fuzz.and_then(fuzz.bool())
  let index <- fuzz.and_then(fuzz.int_between(-200, 200))
  let reserve <- fuzz.and_then(fuzz.int_between(1, 1_000_000_000_000_000))
  let d_out <- fuzz.and_then(fuzz.int_between(0, reserve))
  let fair = net_needed(buy, d_out, fixtures.price(index))
  let spread = fair / 100 + 5
  let low =
    if fair - spread < 0 {
      0
    } else {
      fair - spread
    }
  let d_in <- fuzz.map(fuzz.int_between(low, fair + spread))
  SwapCase { buy, index, reserve, d_out, d_in }
}

/// Runs `check_bin` on the case's trade; returns whether it was accepted and
/// the bin's value at its price before and after.
fn run_case(c: SwapCase, d_in: Int) -> (Bool, Int, Int) {
  let p = fixtures.price(c.index)
  let (x0, y0, x1, y1) =
    if c.buy {
      (c.reserve, 0, c.reserve - c.d_out, d_in)
    } else {
      (0, c.reserve, d_in, c.reserve - c.d_out)
    }
  let input = bin_input(1, c.index, 100, x0, y0)
  let output = bin_output(c.index, 100, x1, y1, Some(ref(1)))
  let direction =
    if c.buy {
      BuyBase
    } else {
      SellBase
    }
  (
    check_bin(fixtures.config(), direction, c.index, input, output, fixtures.pool_id),
    bin_value_at(p, x0, y0),
    bin_value_at(p, x1, y1),
  )
}

fn pays_enough(d: Int, net: Int, fee_bps: Int) -> Bool {
  d - ( d * fee_bps + 9_999 ) / 10_000 >= net
}

fn step_up(d: Int, net: Int, fee_bps: Int) -> Int {
  if pays_enough(d, net, fee_bps) {
    d
  } else {
    step_up(d + 1, net, fee_bps)
  }
}

fn step_down(d: Int, net: Int, fee_bps: Int) -> Int {
  if d > 0 && pays_enough(d - 1, net, fee_bps) {
    step_down(d - 1, net, fee_bps)
  } else {
    d
  }
}

/// The least payment `check_bin` should accept, from the fee rule
/// `fee = ceil(d_in * fee_bps / 10000)`, found independently of `check_bin`.
fn min_payment(c: SwapCase) -> Int {
  let fee_bps = fixtures.config().fee_bps
  let net = net_needed(c.buy, c.d_out, fixtures.price(c.index))
  step_down(step_up(net * 10_000 / ( 10_000 - fee_bps ), net, fee_bps), net, fee_bps)
}

test swap_never_loses_value(c via swap_case()) {
  let (accepted, before, after) = run_case(c, c.d_in)
  fuzz.label_when(accepted, @"accepted", @"rejected")
  if accepted {
    after >= before
  } else {
    True
  }
}

test swap_minimum_payment_is_exact(c via swap_case()) {
  let m = min_payment(c)
  let (accepted, before, after) = run_case(c, m)
  let (short_accepted, _, _) =
    if m > 0 {
      run_case(c, m - 1)
    } else {
      (False, 0, 0)
    }
  and {
    accepted,
    after >= before,
    !short_accepted,
  }
}

// ------------------------------------------------- protocol fee (D-39, S-9)
// buy_two pays 4_012_037 + 2_016_049 = 6_028_086 tUSD into the bins; at
// 30 bps the treasury is owed ceil(18_084.258) = 18_085 tUSD. sell_two pays
// 10_030_091 + 2_520_062 lovelace: ceil(37_650.459) = 37_651 lovelace.

fn treasury_output(value: assets.Assets, key: ByteArray) -> Output {
  Output { ..fixtures.user_output(value), address: address.from_verification_key(key) }
}

fn with_fee(t: Tx, bps: Int, extra: List<Output>) -> Tx {
  Tx {
    ..t,
    reference_inputs: [mock_settings_with_fee(False, bps)],
    outputs: list.concat(t.outputs, extra),
  }
}

fn tusd_out(q: Int) -> assets.Assets {
  assets.from_lovelace(2_000_000) |> assets.add(fixtures.tusd_policy, "tUSD", q)
}

fn buy_ok() -> Tx {
  buy_two(4_012_037, 0, 2_016_049, 5_000_000)
}

test protocol_fee_paid_exactly_accepted() {
  run_swap(buy([1, 2]), with_fee(buy_ok(), 30, [treasury_output(tusd_out(18_085), test_treasury_key)]))
}

test protocol_fee_short_by_one_rejected() fail {
  run_swap(buy([1, 2]), with_fee(buy_ok(), 30, [treasury_output(tusd_out(18_084), test_treasury_key)]))
}

test protocol_fee_missing_rejected() fail {
  run_swap(buy([1, 2]), with_fee(buy_ok(), 30, []))
}

test protocol_fee_to_another_key_rejected() fail {
  run_swap(buy([1, 2]), with_fee(buy_ok(), 30, [treasury_output(tusd_out(18_085), fixtures.user_key)]))
}

test protocol_fee_in_the_wrong_asset_rejected() fail {
  // A BuyBase swap's input is tUSD; ADA to the treasury does not count.
  run_swap(buy([1, 2]), with_fee(buy_ok(), 30, [treasury_output(assets.from_lovelace(100_000_000), test_treasury_key)]))
}

test protocol_fee_split_over_outputs_accepted() {
  run_swap(
    buy([1, 2]),
    with_fee(buy_ok(), 30, [treasury_output(tusd_out(10_000), test_treasury_key), treasury_output(tusd_out(8_085), test_treasury_key)]),
  )
}

test protocol_fee_rate_capped_at_one_percent() {
  // Settings says 100%; the swap owes 1%: ceil(60_280.86) = 60_281 tUSD.
  run_swap(buy([1, 2]), with_fee(buy_ok(), 10_000, [treasury_output(tusd_out(60_281), test_treasury_key)]))
}

test protocol_fee_sell_side_in_lovelace_accepted() {
  run_swap(sell(), with_fee(sell_two(2_520_062), 30, [treasury_output(assets.from_lovelace(37_651), test_treasury_key)]))
}

test protocol_fee_sell_side_short_rejected() fail {
  run_swap(sell(), with_fee(sell_two(2_520_062), 30, [treasury_output(assets.from_lovelace(37_650), test_treasury_key)]))
}

test protocol_fee_zero_rate_needs_nothing() {
  run_swap(buy([1, 2]), with_fee(buy_ok(), 0, []))
}

// Value in the bin is conserved across any sequence of swaps: whatever the
// order and size of trades, the bin's value at its price never falls, and it
// holds exactly what it started with plus what was paid in, less what was
// paid out.

fn trades() -> Fuzzer<List<(Bool, Int, Int)>> {
  fuzz.list_between(
    fuzz.tuple3(fuzz.bool(), fuzz.int_between(0, 100), fuzz.int_between(0, 1_000)),
    1,
    8,
  )
}

fn replay(index: Int, x: Int, y: Int, rest: List<(Bool, Int, Int)>) -> Bool {
  when rest is {
    [] -> True
    [(buy, percent, extra), ..more] -> {
      let held =
        if buy {
          x
        } else {
          y
        }
      let d_out = held * percent / 100
      let d_in =
        min_payment(SwapCase { buy, index, reserve: held, d_out, d_in: 0 }) + extra
      let (x1, y1) =
        if buy {
          (x - d_out, y + d_in)
        } else {
          (x + d_in, y - d_out)
        }
      let direction =
        if buy {
          BuyBase
        } else {
          SellBase
        }
      let p = fixtures.price(index)
      expect
        check_bin(
          fixtures.config(),
          direction,
          index,
          bin_input(1, index, 100, x, y),
          bin_output(index, 100, x1, y1, Some(ref(1))),
          fixtures.pool_id,
        )
      expect bin_value_at(p, x1, y1) >= bin_value_at(p, x, y)
      replay(index, x1, y1, more)
    }
  }
}

test bin_value_is_conserved_across_any_sequence_of_swaps(
  c via fuzz.tuple3(
    fuzz.int_between(-200, 200),
    fuzz.int_between(0, 1_000_000_000_000),
    trades(),
  ),
) {
  let (index, start, steps) = c
  replay(index, start, start, steps)
}
