//// The pool's minting policy and spending validator (DESIGN §3).
////
//// `pool_policy(seed)`: its policy id is the pool id. It mints the pool NFT
//// once, a beacon when a bin is added, and share tokens only alongside the
//// bin they belong to.
////
//// `pool_spend(pool_id, swap_hash, settings_policy, settings_name,
//// stake_hash)`: guards
//// the pool-state UTxO and every bin. It validates adding a bin, deposits and
//// withdrawals. A swap is delegated to the `swap` withdraw-0 script.
////
//// Invariant IDs (P-*, H-*, S-1) refer to docs/INVARIANTS.md.

use aiken/collection/dict
use aiken/collection/list
use aiken/fuzz
use aiken/collection/pairs
use aiken/interval.{Finite, IntervalBound}
use cardano/address.{Address, Inline, Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use bintide/bitmap
use bintide/ladder
use bintide/names
use bintide/reserves
use bintide/types.{
  AddBin, Bin, CreateBin, CreatePool, Deposit, PolicyRedeemer, PoolConfig,
  PoolDatum, PoolState, Shares, SpendRedeemer, Swap, Sweep, Withdraw,
}
use contracts_library/authorization
use protocol_settings
use bintide/fixtures.{
  bin_input, bin_output, bin_rent, bins_with, locked, pool_input,
  pool_output, price, redirected_address, ref, refs, swap_ran, tusd_policy,
  user_address, user_input, user_output,
}
use cardano/transaction.{Transaction as Tx}
use helpers.{test_settings_policy, test_settings_token_name}

// ------------------------------------------------------------------ helpers

/// The inline datum of an output, as a pool datum.
fn pool_datum(output: Output) -> PoolDatum {
  expect InlineDatum(raw) = output.datum
  expect datum: PoolDatum = raw
  datum
}

/// A configuration that can be used safely (checked once, at pool creation).
fn valid_config(c: PoolConfig) -> Bool {
  and {
    c.base != c.quote,
    c.base_price_num > 0,
    c.step_bps > 0,
    c.fee_bps >= 0,
    c.fee_bps < 10_000,
    c.min_index >= -names.index_offset,
    c.max_index < names.index_offset,
    c.min_index <= c.max_index,
    c.min_first_deposit > 0,
    c.locked_shares >= 0,
    c.max_bins_per_swap >= 1,
    c.bin_rent >= 0,
  }
}

fn bin_count(c: PoolConfig) -> Int {
  c.max_index - c.min_index + 1
}

/// The pool-state UTxO among `inputs`, found by the pool NFT, with its datum.
pub fn find_pool_state(
  inputs: List<Input>,
  pool_id: PolicyId,
) -> (Input, PoolConfig, Int, ByteArray) {
  expect Some(input) =
    list.find(
      inputs,
      fn(i) {
        assets.quantity_of(i.output.value, pool_id, names.pool_nft_name) == 1
      },
    )
  expect PoolState { config, active_index, bins, .. } = pool_datum(input.output)
  (input, config, active_index, bins)
}

fn is_paused(tx: Transaction, settings_policy: PolicyId, settings_name: ByteArray) {
  protocol_settings.read(tx, settings_policy, settings_name).pause_protocol
}

// ------------------------------------------------------------ minting policy

validator pool_policy(seed: OutputReference) {
  mint(redeemer: PolicyRedeemer, pool_id: PolicyId, tx: Transaction) {
    let minted = dict.to_pairs(assets.tokens(tx.mint, pool_id))
    when redeemer is {
      // P-1: the pool NFT, exactly once, by spending the seed. P-9: the
      // pool-state address has a script payment credential and no stake
      // credential.
      CreatePool { pool_out_ix } -> {
        expect Some(_) = find_input(tx.inputs, seed)
        expect Some(out) = list.at(tx.outputs, pool_out_ix)
        expect PoolState { config, active_index, bins, prev_input: None } =
          pool_datum(out)
        expect Script(_) = out.address.payment_credential
        and {
          minted == [Pair(names.pool_nft_name, 1)],
          dict.to_pairs(assets.tokens(out.value, pool_id)) == [
            Pair(names.pool_nft_name, 1),
          ],
          out.address.stake_credential == None,
          valid_config(config),
          active_index >= config.min_index,
          active_index <= config.max_index,
          bins == bitmap.empty(bin_count(config)),
        }
      }
      // P-2: one beacon, and the pool-state UTxO is spent; its `AddBin`
      // spend checks the bitmap, the price and the new bin's output.
      CreateBin { index } -> {
        expect _ = find_pool_state(tx.inputs, pool_id)
        minted == [Pair(names.beacon_name(index), 1)]
      }
      // H-1: share tokens only, each alongside the spent bin it belongs to;
      // that bin's `Deposit` or `Withdraw` spend checks the amount.
      Shares ->
        minted != [] && list.all(
          minted,
          fn(entry) {
            let Pair(name, _q) = entry
            expect Some(index) = names.share_index(name)
            list.any(
              tx.inputs,
              fn(i) {
                assets.quantity_of(
                  i.output.value,
                  pool_id,
                  names.beacon_name(index),
                ) == 1
              },
            )
          },
        )
    }
  }

  else(_) {
    fail
  }
}

// -------------------------------------------------------- spending validator

/// D-40, P-10: where a new bin lives. The pool state's payment credential,
/// and the pool's `stake` script as stake credential when the pool stakes
/// (none otherwise). Fixed by the validator's parameters, so nobody chooses
/// or redirects it; every later spend keeps the bin's address.
fn bin_address(pool_address: Address, stake_hash: Option<ByteArray>) -> Address {
  Address {
    payment_credential: pool_address.payment_credential,
    stake_credential: when stake_hash is {
      Some(h) -> Some(Inline(Script(h)))
      None -> None
    },
  }
}

/// D-46: the epoch a POSIX time falls in, from an epoch start and length
/// read from the chain at deployment.
fn epoch_of(t: Int, origin_ms: Int, epoch_ms: Int) -> Int {
  ( t - origin_ms ) / epoch_ms
}

fn lower_bound(tx: Transaction) -> Int {
  expect IntervalBound { bound_type: Finite(lo), .. } = tx.validity_range.lower_bound
  lo
}

fn upper_bound(tx: Transaction) -> Int {
  expect IntervalBound { bound_type: Finite(hi), .. } = tx.validity_range.upper_bound
  hi
}

/// D-49: some bin of this pool spent here (at `addr`, holding its beacon) was
/// last swept before `epoch`.
fn has_stale_bin(
  inputs: List<Input>,
  addr: Address,
  pool_id: PolicyId,
  epoch: Int,
) -> Bool {
  list.any(
    inputs,
    fn(i) {
      if i.output.address == addr {
        when i.output.datum is {
          InlineDatum(raw) -> {
            expect d: PoolDatum = raw
            when d is {
              Bin { index, swept_epoch, .. } ->
                swept_epoch < epoch && assets.quantity_of(
                  i.output.value,
                  pool_id,
                  names.beacon_name(index),
                ) == 1
              _ -> False
            }
          }
          _ -> False
        }
      } else {
        False
      }
    },
  )
}

validator pool_spend(
  pool_id: PolicyId,
  swap_hash: ByteArray,
  settings_policy: PolicyId,
  settings_name: ByteArray,
  stake_hash: Option<ByteArray>,
  epoch_origin_ms: Int,
  epoch_ms: Int,
) {
  spend(
    datum: Option<PoolDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(own) = find_input(tx.inputs, own_ref)
    when redeemer is {
      // S-1: the swap script must run; it checks the whole swap.
      Swap ->
        authorization.is_authorized(
          Script(swap_hash),
          tx.extra_signatories,
          tx.withdrawals,
        )
      AddBin { index, pool_out_ix, bin_out_ix } -> {
        // P-8: only the pool state may be spent this way.
        expect PoolState { config, active_index, bins, .. } = datum
        expect
          assets.quantity_of(own.output.value, pool_id, names.pool_nft_name) == 1
        expect !is_paused(tx, settings_policy, settings_name)
        expect index >= config.min_index && index <= config.max_index
        expect Some(pool_out) = list.at(tx.outputs, pool_out_ix)
        expect Some(bin_out) = list.at(tx.outputs, bin_out_ix)
        and {
          // P-2: the bit must be clear (`bitmap.set` fails otherwise).
          pool_datum(pool_out) == PoolState {
            config,
            active_index,
            bins: bitmap.set(bins, index - config.min_index),
            prev_input: Some(own_ref),
          },
          pool_out.address == own.output.address,
          pool_out.value == own.output.value,
          // P-2: exactly this bin's beacon is minted.
          dict.to_pairs(assets.tokens(tx.mint, pool_id)) == [
            Pair(names.beacon_name(index), 1),
          ],
          // P-3, P-9: the new bin, on the ladder, at the pool address.
          pool_datum(bin_out) == Bin {
            index,
            price_num: ladder.price(config.base_price_num, config.step_bps, index),
            total_shares: 0,
            prev_input: None,
            swept_epoch: 0,
          },
          bin_out.address == bin_address(own.output.address, stake_hash),
          bin_out.value == assets.add(
            assets.from_lovelace(config.bin_rent),
            pool_id,
            names.beacon_name(index),
            1,
          ),
        }
      }
      Deposit { out_ix } -> {
        expect Bin { index, price_num, total_shares, swept_epoch, .. } = datum
        // P-5: a real bin carries its beacon.
        expect reserves.holds_only_beacon(own.output.value, pool_id, index)
        // H-7
        expect !is_paused(tx, settings_policy, settings_name)
        let (_, config, active_index, _) =
          find_pool_state(tx.reference_inputs, pool_id)
        expect Some(out) = list.at(tx.outputs, out_ix)
        let (x0, y0) = reserves.of(own.output.value, config)
        let (x1, y1) = reserves.of(out.value, config)
        let dx = x1 - x0
        let dy = y1 - y0
        let minted =
          assets.quantity_of(tx.mint, pool_id, names.share_name(index))
        let dv = dx * price_num + dy * ladder.price_scale
        // H-2, H-3: shares rounded down; locked shares never minted.
        let (shares, new_total) =
          if total_shares == 0 {
            expect dv >= config.min_first_deposit
            let s = dv / ladder.price_scale
            (s - config.locked_shares, s)
          } else {
            let v0 = x0 * price_num + y0 * ladder.price_scale
            expect v0 > 0
            let s = total_shares * dv / v0
            (s, total_shares + s)
          }
        and {
          dx >= 0,
          dy >= 0,
          dv > 0,
          shares > 0,
          minted == shares,
          // H-5: side rule.
          if index > active_index {
            dy == 0
          } else if index < active_index {
            dx == 0
          } else {
            True
          },
          // K-7 (D-46): in a staking pool, ADA comes in only while the bin's
          // sweep for the current epoch has run; the transaction must expire
          // within that epoch.
          when stake_hash is {
            Some(_) ->
              config.base.policy != "" || dx == 0 || epoch_of(
                upper_bound(tx),
                epoch_origin_ms,
                epoch_ms,
              ) <= swept_epoch
            None -> True
          },
          // P-4, P-7, H-1: the continuing bin.
          pool_datum(out) == Bin {
            index,
            price_num,
            total_shares: new_total,
            prev_input: Some(own_ref),
            swept_epoch,
          },
          out.address == own.output.address,
          reserves.holds_only_beacon(out.value, pool_id, index),
          reserves.only_pair_changed(own.output.value, out.value, config),
        }
      }
      // H-6: Settings are not read, so a pause never blocks a withdrawal.
      Withdraw { out_ix } -> {
        expect Bin { index, price_num, total_shares, swept_epoch, .. } = datum
        expect reserves.holds_only_beacon(own.output.value, pool_id, index)
        let (_, config, _, _) = find_pool_state(tx.reference_inputs, pool_id)
        expect Some(out) = list.at(tx.outputs, out_ix)
        let (x0, y0) = reserves.of(own.output.value, config)
        let (x1, y1) = reserves.of(out.value, config)
        let burned =
          -assets.quantity_of(tx.mint, pool_id, names.share_name(index))
        and {
          burned > 0,
          // H-4: at most the proportional amounts, rounded down.
          x0 - x1 >= 0,
          y0 - y1 >= 0,
          x0 - x1 <= x0 * burned / total_shares,
          y0 - y1 <= y0 * burned / total_shares,
          // P-4, P-7, H-1
          pool_datum(out) == Bin {
            index,
            price_num,
            total_shares: total_shares - burned,
            prev_input: Some(own_ref),
            swept_epoch,
          },
          out.address == own.output.address,
          reserves.holds_only_beacon(out.value, pool_id, index),
          reserves.only_pair_changed(own.output.value, out.value, config),
        }
      }
      // D-40, H-8: only lovelace is added, and only while the pool's `stake`
      // script runs (its withdrawal is present); it checks the amounts.
      Sweep { out_ix } -> {
        expect Some(h) = stake_hash
        expect Bin { index, price_num, total_shares, swept_epoch, .. } = datum
        expect reserves.holds_only_beacon(own.output.value, pool_id, index)
        expect Some(out) = list.at(tx.outputs, out_ix)
        // H-8: without the stake script's withdrawal nothing checks amounts.
        let reward =
          when pairs.get_first(tx.withdrawals, Script(h)) is {
            Some(r) -> r
            None -> -1
          }
        // K-8 (D-46): the sweep stamps the epoch it ran in (the lower bound
        // cannot be later than the real time). A sweep of nothing must stamp
        // at least one bin not yet swept this epoch (D-49: it may re-stamp
        // bins already swept, since K-3 makes it include them).
        let now_epoch = epoch_of(lower_bound(tx), epoch_origin_ms, epoch_ms)
        and {
          reward >= 0,
          now_epoch >= swept_epoch,
          reward > 0 || has_stale_bin(tx.inputs, own.output.address, pool_id, now_epoch),
          pool_datum(out) == Bin {
            index,
            price_num,
            total_shares,
            prev_input: Some(own_ref),
            swept_epoch: now_epoch,
          },
          out.address == own.output.address,
          assets.without_lovelace(out.value) == assets.without_lovelace(own.output.value),
          assets.lovelace_of(out.value) >= assets.lovelace_of(own.output.value),
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// ===================================================================== TESTS
// Each test names the invariant it attacks (docs/INVARIANTS.md). Accept tests
// are controls; the attack is the same transaction with one thing changed.


fn run_policy(redeemer: PolicyRedeemer, t: Tx) -> Bool {
  pool_policy.mint(fixtures.seed, redeemer, fixtures.pool_id, t)
}

fn run_spend(datum: PoolDatum, redeemer: SpendRedeemer, own: OutputReference, t: Tx) -> Bool {
  pool_spend.spend(
    fixtures.pool_id,
    fixtures.swap_hash,
    test_settings_policy,
    test_settings_token_name,
    None,
    0,
    1_000_000,
    Some(datum),
    redeemer,
    own,
    t,
  )
}

fn nft(q: Int) {
  assets.from_asset(fixtures.pool_id, names.pool_nft_name, q)
}

fn beacon(index: Int, q: Int) {
  assets.from_asset(fixtures.pool_id, names.beacon_name(index), q)
}

fn shares(index: Int, q: Int) {
  assets.from_asset(fixtures.pool_id, names.share_name(index), q)
}

// ---------------------------------------------------------------- P-1, P-9

fn create_pool_tx(pool_out: Output, mint) -> Tx {
  fixtures.tx(
    [Input { output_reference: fixtures.seed, output: user_output(assets.from_lovelace(10_000_000)) }],
    [],
    [pool_out],
    mint,
  )
}

test create_pool_accepted() {
  run_policy(CreatePool { pool_out_ix: 0 }, create_pool_tx(pool_output(0, bitmap.empty(401), None), nft(1)))
}

test create_pool_requires_seed() fail {
  let t = Tx { ..create_pool_tx(pool_output(0, bitmap.empty(401), None), nft(1)), inputs: [user_input(1)] }
  run_policy(CreatePool { pool_out_ix: 0 }, t)
}

test create_pool_mints_exactly_one_nft() {
  !run_policy(CreatePool { pool_out_ix: 0 }, create_pool_tx(pool_output(0, bitmap.empty(401), None), nft(2)))
}

test create_pool_with_stake_credential_rejected() {
  let out = Output { ..pool_output(0, bitmap.empty(401), None), address: redirected_address() }
  !run_policy(CreatePool { pool_out_ix: 0 }, create_pool_tx(out, nft(1)))
}

test create_pool_with_bins_already_set_rejected() {
  !run_policy(CreatePool { pool_out_ix: 0 }, create_pool_tx(pool_output(0, bins_with([0]), None), nft(1)))
}

// ------------------------------------------------------- P-2, P-3, P-6, H-7

fn add_bin_tx(_index: Int, pool_out: Output, bin_out: Output, mint, paused: Bool) -> Tx {
  fixtures.tx([pool_input(0, 0, bins_with([0])), user_input(5)], refs(paused, None), [pool_out, bin_out], mint)
}

fn good_add_bin(index: Int, paused: Bool) -> Tx {
  add_bin_tx(
    index,
    pool_output(0, bins_with([0, index]), Some(ref(0))),
    bin_output(index, 0, 0, 0, None),
    beacon(index, 1),
    paused,
  )
}

fn run_add_bin(index: Int, t: Tx) -> Bool {
  run_spend(
    PoolState { config: fixtures.config(), active_index: 0, bins: bins_with([0]), prev_input: None },
    AddBin { index, pool_out_ix: 0, bin_out_ix: 1 },
    ref(0),
    t,
  )
}

test add_bin_accepted() {
  and {
    run_add_bin(3, good_add_bin(3, False)),
    run_policy(CreateBin { index: 3 }, good_add_bin(3, False)),
  }
}

test create_bin_twice_same_index_rejected() fail {
  // Bin 0 already exists: setting its bit again fails.
  run_add_bin(0, add_bin_tx(0, pool_output(0, bins_with([0]), Some(ref(0))), bin_output(0, 0, 0, 0, None), beacon(0, 1), False))
}

test create_bin_out_of_range_rejected() fail {
  run_add_bin(201, good_add_bin(200, False))
}

test create_bin_must_set_bit() {
  !run_add_bin(3, add_bin_tx(3, pool_output(0, bins_with([0]), Some(ref(0))), bin_output(3, 0, 0, 0, None), beacon(3, 1), False))
}

test create_bin_wrong_price_rejected() {
  let wrong = Output { ..bin_output(3, 0, 0, 0, None), datum: InlineDatum(Bin { index: 3, price_num: price(3) + 1, total_shares: 0, prev_input: None, swept_epoch: 0 }) }
  !run_add_bin(3, add_bin_tx(3, pool_output(0, bins_with([0, 3]), Some(ref(0))), wrong, beacon(3, 1), False))
}

test create_bin_with_shares_already_rejected() {
  let wrong = Output { ..bin_output(3, 0, 0, 0, None), datum: InlineDatum(Bin { index: 3, price_num: price(3), total_shares: 5, prev_input: None, swept_epoch: 0 }) }
  !run_add_bin(3, add_bin_tx(3, pool_output(0, bins_with([0, 3]), Some(ref(0))), wrong, beacon(3, 1), False))
}

test create_bin_two_beacons_rejected() {
  let t = add_bin_tx(3, pool_output(0, bins_with([0, 3]), Some(ref(0))), bin_output(3, 0, 0, 0, None), assets.merge(beacon(3, 1), beacon(4, 1)), False)
  and {
    !run_add_bin(3, t),
    !run_policy(CreateBin { index: 3 }, t),
  }
}

test create_bin_while_paused_rejected() fail {
  run_add_bin(3, good_add_bin(3, True))
}

test create_bin_policy_requires_pool_state_spent() fail {
  let t = Tx { ..good_add_bin(3, False), inputs: [user_input(5)] }
  run_policy(CreateBin { index: 3 }, t)
}

test pool_state_config_change_rejected() {
  let changed = Output { ..pool_output(0, bins_with([0, 3]), Some(ref(0))), datum: InlineDatum(PoolState { config: PoolConfig { ..fixtures.config(), fee_bps: 0 }, active_index: 0, bins: bins_with([0, 3]), prev_input: Some(ref(0)) }) }
  !run_add_bin(3, add_bin_tx(3, changed, bin_output(3, 0, 0, 0, None), beacon(3, 1), False))
}

test pool_state_bit_clear_rejected() {
  // The output drops bin 0's bit while adding bin 3.
  !run_add_bin(3, add_bin_tx(3, pool_output(0, bins_with([3]), Some(ref(0))), bin_output(3, 0, 0, 0, None), beacon(3, 1), False))
}

test pool_state_spend_other_redeemer_rejected() fail {
  run_spend(
    PoolState { config: fixtures.config(), active_index: 0, bins: bins_with([0]), prev_input: None },
    Deposit { out_ix: 0 },
    ref(0),
    good_add_bin(3, False),
  )
}

test bin_cannot_be_spent_as_add_bin() fail {
  let t = fixtures.tx([bin_input(1, 0, 0, 0, 0)], refs(False, None), [bin_output(0, 0, 0, 0, Some(ref(1)))], assets.zero)
  run_spend(fixtures.bin_datum(0, 0, None), AddBin { index: 0, pool_out_ix: 0, bin_out_ix: 0 }, ref(1), t)
}

// --------------------------------------------------------------- deposits

/// Bin 1 sits above active bin 0, so it takes base only (a limit order).
fn deposit_tx(bin_in: Input, bin_out: Output, mint, paused: Bool) -> Tx {
  fixtures.tx([bin_in, user_input(5)], refs(paused, Some(pool_input(0, 0, bins_with([0, 1])))), [bin_out], mint)
}

fn run_deposit(index: Int, total: Int, t: Tx) -> Bool {
  run_spend(fixtures.bin_datum(index, total, None), Deposit { out_ix: 0 }, ref(1), t)
}

// First deposit: 25 ADA at price 0.402 is 10.05 tUSD of value, so
// s = 10_050_000 shares, of which 1_000 are locked and 10_049_000 minted.
fn first_deposit(mint_q: Int, total_out: Int) -> Tx {
  deposit_tx(bin_input(1, 1, 0, 0, 0), bin_output(1, total_out, 25_000_000, 0, Some(ref(1))), shares(1, mint_q), False)
}

test limit_order_deposit_above_active_accepted() {
  and {
    run_deposit(1, 0, first_deposit(10_049_000, 10_050_000)),
    run_policy(Shares, first_deposit(10_049_000, 10_050_000)),
  }
}

test first_deposit_mints_locked_shares_rejected() {
  !run_deposit(1, 0, first_deposit(10_050_000, 10_050_000))
}

test mint_more_shares_than_datum_change_rejected() {
  !run_deposit(1, 0, first_deposit(10_049_000, 10_049_000 + locked + 1))
}

test first_deposit_below_minimum_rejected() fail {
  // 24.8 ADA * 0.402 = 9.9696 tUSD of value, below the 10 tUSD minimum.
  run_deposit(1, 0, deposit_tx(bin_input(1, 1, 0, 0, 0), bin_output(1, 9_969_600, 24_800_000, 0, Some(ref(1))), shares(1, 9_968_600), False))
}

test deposit_shares_rounded_down() {
  // 5 ADA into a bin with 25 ADA and 10_050_000 shares: exactly 2_010_000.
  let t = fn(q) { deposit_tx(bin_input(1, 1, 10_050_000, 25_000_000, 0), bin_output(1, 10_050_000 + q, 30_000_000, 0, Some(ref(1))), shares(1, q), False) }
  // 1 lovelace more: 10_050_000 * 402_000_000 / 10_050_000_000_000_000_000 rounds down to 0.
  let one = deposit_tx(bin_input(1, 1, 10_050_000, 25_000_000, 0), bin_output(1, 10_050_000, 25_000_001, 0, Some(ref(1))), assets.zero, False)
  and {
    run_deposit(1, 10_050_000, t(2_010_000)),
    !run_deposit(1, 10_050_000, t(2_010_001)),
    !run_deposit(1, 10_050_000, one),
  }
}

test deposit_zero_shares_rejected() {
  // A donation: value added, no shares minted.
  !run_deposit(1, 10_050_000, deposit_tx(bin_input(1, 1, 10_050_000, 25_000_000, 0), bin_output(1, 10_050_000, 26_000_000, 0, Some(ref(1))), assets.zero, False))
}

test first_deposit_inflation_attack_fails() {
  // After the minimum first deposit, an attacker cannot raise the share
  // price by donating: a deposit must mint exactly floor(T * dV / V) >= 1.
  let donation = deposit_tx(bin_input(1, 1, 10_050_000, 25_000_000, 0), bin_output(1, 10_050_000, 125_000_000, 0, Some(ref(1))), shares(1, 0), False)
  !run_deposit(1, 10_050_000, donation)
}

test deposit_wrong_side_rejected() {
  // Quote into bin 1, which is above the active bin.
  !run_deposit(1, 0, deposit_tx(bin_input(1, 1, 0, 0, 0), bin_output(1, 20_000_000, 0, 20_000_000, Some(ref(1))), shares(1, 19_999_000), False))
}

test deposit_both_assets_at_active_accepted() {
  // Bin 0 is active. 10 ADA * 0.4 + 6 tUSD = 10 tUSD of value: 10_000_000 shares.
  let t = fixtures.tx([bin_input(1, 0, 0, 0, 0), user_input(5)], refs(False, Some(pool_input(0, 0, bins_with([0])))), [bin_output(0, 10_000_000, 10_000_000, 6_000_000, Some(ref(1)))], shares(0, 9_999_000))
  run_spend(fixtures.bin_datum(0, 0, None), Deposit { out_ix: 0 }, ref(1), t)
}

test deposit_while_paused_rejected() fail {
  let t = deposit_tx(bin_input(1, 1, 0, 0, 0), bin_output(1, 10_050_000, 25_000_000, 0, Some(ref(1))), shares(1, 10_049_000), True)
  run_deposit(1, 0, t)
}

test stake_credential_cannot_be_redirected() {
  let out = Output { ..bin_output(1, 10_050_000, 25_000_000, 0, Some(ref(1))), address: redirected_address() }
  !run_deposit(1, 0, deposit_tx(bin_input(1, 1, 0, 0, 0), out, shares(1, 10_049_000), False))
}

test bin_output_wrong_address_rejected() {
  // P-4: the bin's reserves sent to a key address.
  let out = Output { ..bin_output(1, 10_050_000, 25_000_000, 0, Some(ref(1))), address: user_address() }
  !run_deposit(1, 0, deposit_tx(bin_input(1, 1, 0, 0, 0), out, shares(1, 10_049_000), False))
}

test bin_output_extra_pool_token_rejected() {
  let out = Output { ..bin_output(1, 10_050_000, 25_000_000, 0, Some(ref(1))), value: assets.merge(fixtures.bin_value(1, 25_000_000, 0), beacon(2, 1)) }
  !run_deposit(1, 0, deposit_tx(bin_input(1, 1, 0, 0, 0), out, shares(1, 10_049_000), False))
}

test bin_output_changed_price_rejected() {
  let out = Output { ..bin_output(1, 10_050_000, 25_000_000, 0, Some(ref(1))), datum: InlineDatum(Bin { index: 1, price_num: price(1) + 1, total_shares: 10_050_000, prev_input: Some(ref(1)), swept_epoch: 0 }) }
  !run_deposit(1, 0, deposit_tx(bin_input(1, 1, 0, 0, 0), out, shares(1, 10_049_000), False))
}

test double_satisfaction_wrong_prev_input_rejected() {
  !run_deposit(1, 0, deposit_tx(bin_input(1, 1, 0, 0, 0), bin_output(1, 10_050_000, 25_000_000, 0, Some(ref(7))), shares(1, 10_049_000), False))
}

test utxo_without_beacon_not_accepted_as_bin() fail {
  let fake = Input { output_reference: ref(1), output: Output { ..bin_output(1, 0, 0, 0, None), value: assets.from_lovelace(bin_rent) } }
  run_deposit(1, 0, deposit_tx(fake, bin_output(1, 10_050_000, 25_000_000, 0, Some(ref(1))), shares(1, 10_049_000), False))
}

test fake_beacon_from_other_policy_rejected() fail {
  let fake_value = assets.from_lovelace(bin_rent) |> assets.add(tusd_policy, names.beacon_name(1), 1)
  let fake = Input { output_reference: ref(1), output: Output { ..bin_output(1, 0, 0, 0, None), value: fake_value } }
  run_deposit(1, 0, deposit_tx(fake, bin_output(1, 10_050_000, 25_000_000, 0, Some(ref(1))), shares(1, 10_049_000), False))
}

test mint_shares_without_bin_rejected() {
  let t = fixtures.tx([user_input(5)], [], [], shares(1, 100))
  !run_policy(Shares, t)
}

test mint_beacon_through_shares_redeemer_rejected() fail {
  let t = fixtures.tx([bin_input(1, 1, 0, 0, 0)], [], [], beacon(1, 1))
  run_policy(Shares, t)
}

// ------------------------------------------------------------- withdrawals

fn withdraw_tx(x_out: Int, burn: Int, total_out: Int, paused: Bool) -> Tx {
  fixtures.tx(
    [bin_input(1, 1, 10_050_000, 25_000_000, 0), user_input(5)],
    refs(paused, Some(pool_input(0, 0, bins_with([0, 1])))),
    [bin_output(1, total_out, x_out, 0, Some(ref(1)))],
    shares(1, -burn),
  )
}

fn run_withdraw(t: Tx) -> Bool {
  run_spend(fixtures.bin_datum(1, 10_050_000, None), Withdraw { out_ix: 0 }, ref(1), t)
}

test withdraw_proportional_accepted() {
  // Burning 1_005_000 of 10_050_000 shares takes at most 2.5 ADA.
  run_withdraw(withdraw_tx(22_500_000, 1_005_000, 9_045_000, False))
}

test withdraw_more_than_proportional_rejected() {
  !run_withdraw(withdraw_tx(22_499_999, 1_005_000, 9_045_000, False))
}

test withdraw_rounding_one_share() {
  // One share is worth 25_000_000 / 10_050_000 = 2.48 lovelace: 2 at most.
  and {
    run_withdraw(withdraw_tx(24_999_998, 1, 10_049_999, False)),
    !run_withdraw(withdraw_tx(24_999_997, 1, 10_049_999, False)),
  }
}

test withdraw_all_tokens_leaves_locked_shares() {
  // All 10_049_000 tokens: floor(25_000_000 * 10_049_000 / 10_050_000)
  // = 24_997_512 lovelace; the 1_000 locked shares stay in the bin.
  and {
    run_withdraw(withdraw_tx(2_488, 10_049_000, locked, False)),
    !run_withdraw(withdraw_tx(2_487, 10_049_000, locked, False)),
    !run_withdraw(withdraw_tx(0, 10_049_000, 0, False)),
  }
}

test withdraw_while_paused_accepted() {
  run_withdraw(withdraw_tx(22_500_000, 1_005_000, 9_045_000, True))
}

test withdraw_without_burn_rejected() {
  !run_withdraw(withdraw_tx(22_500_000, 0, 10_050_000, False))
}

test withdraw_takes_bin_rent_rejected() {
  let t = withdraw_tx(0, 10_049_000, locked, False)
  let out = Output { ..bin_output(1, locked, 0, 0, Some(ref(1))), value: assets.add(fixtures.bin_value(1, 0, 0), "", "", -1) }
  !run_withdraw(Tx { ..t, outputs: [out] })
}

// ------------------------------------------------------------------- S-1

test swap_without_withdraw_zero_rejected() {
  let t = fixtures.tx([bin_input(1, 0, 0, 0, 0)], [], [], assets.zero)
  and {
    !run_spend(fixtures.bin_datum(0, 0, None), Swap, ref(1), t),
    run_spend(fixtures.bin_datum(0, 0, None), Swap, ref(1), Tx { ..t, withdrawals: swap_ran() }),
  }
}

// ------------------------------------------- staked bins and sweep (D-40)

const stake_hash: ByteArray =
  #"5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a"

fn staked_address() -> Address {
  Address { payment_credential: Script(fixtures.pool_script), stake_credential: Some(Inline(Script(stake_hash))) }
}

fn run_spend_staked(datum: PoolDatum, redeemer: SpendRedeemer, own: OutputReference, t: Tx) -> Bool {
  pool_spend.spend(
    fixtures.pool_id,
    fixtures.swap_hash,
    test_settings_policy,
    test_settings_token_name,
    Some(stake_hash),
    0,
    1_000_000,
    Some(datum),
    redeemer,
    own,
    t,
  )
}

fn add_staked_bin(bin_address: Address) -> Tx {
  add_bin_tx(
    3,
    pool_output(0, bins_with([0, 3]), Some(ref(0))),
    Output { ..bin_output(3, 0, 0, 0, None), address: bin_address },
    beacon(3, 1),
    False,
  )
}

fn run_add_staked(t: Tx) -> Bool {
  run_spend_staked(
    PoolState { config: fixtures.config(), active_index: 0, bins: bins_with([0]), prev_input: None },
    AddBin { index: 3, pool_out_ix: 0, bin_out_ix: 1 },
    ref(0),
    t,
  )
}

test staked_pool_bin_at_staked_address_accepted() {
  run_add_staked(add_staked_bin(staked_address()))
}

test staked_pool_bin_without_stake_credential_rejected() {
  // P-10: the bin must carry the pool's stake script, not none.
  !run_add_staked(add_staked_bin(fixtures.pool_address()))
}

test staked_pool_bin_with_someone_elses_stake_rejected() {
  // P-10: nor a stake credential of the creator's choosing.
  !run_add_staked(add_staked_bin(redirected_address()))
}

test unstaked_pool_bin_at_staked_address_rejected() {
  // A pool without a stake script keeps its bins unstaked, as before.
  !run_add_bin(3, add_staked_bin(staked_address()))
}

/// Bin 1 at the staked address, holding 30 ADA; the sweep adds `gain`.
fn sweep_tx(out: Output, withdraws: Bool) -> Tx {
  let bin_in = Input { output_reference: ref(1), output: Output { ..bin_output(1, 100, 30_000_000, 0, None), address: staked_address() } }
  let t = Tx { ..fixtures.tx([bin_in, user_input(5)], [], [out], assets.zero), validity_range: interval.between(3_100_000, 3_200_000) }
  if withdraws {
    Tx { ..t, withdrawals: [Pair(Script(stake_hash), 1_000_000)] }
  } else {
    t
  }
}

/// Test epochs: origin 0, 1_000_000 ms long; the sweep runs in epoch 3.
fn stamped(d: PoolDatum, e: Int) -> PoolDatum {
  expect Bin { index, price_num, total_shares, prev_input, .. } = d
  Bin { index, price_num, total_shares, prev_input, swept_epoch: e }
}

fn swept(gain: Int) -> Output {
  let o = bin_output(1, 100, 30_000_000 + gain, 0, Some(ref(1)))
  expect InlineDatum(raw) = o.datum
  expect d: PoolDatum = raw
  Output { ..o, address: staked_address(), datum: InlineDatum(stamped(d, 3)) }
}

fn bin1() -> PoolDatum {
  fixtures.bin_datum(1, 100, None)
}

test sweep_adds_lovelace_accepted() {
  run_spend_staked(bin1(), Sweep { out_ix: 0 }, ref(1), sweep_tx(swept(1_000_000), True))
}

test sweep_without_the_stake_script_rejected() {
  // H-8: without the stake withdrawal, nothing checks the amounts.
  !run_spend_staked(bin1(), Sweep { out_ix: 0 }, ref(1), sweep_tx(swept(1_000_000), False))
}

test sweep_taking_lovelace_out_rejected() {
  !run_spend_staked(bin1(), Sweep { out_ix: 0 }, ref(1), sweep_tx(swept(-1), True))
}

test sweep_changing_tusd_rejected() {
  let out = Output { ..swept(1_000_000), value: assets.add(swept(1_000_000).value, fixtures.tusd_policy, "tUSD", 1) }
  !run_spend_staked(bin1(), Sweep { out_ix: 0 }, ref(1), sweep_tx(out, True))
}

test sweep_changing_shares_rejected() {
  let out = Output { ..swept(1_000_000), datum: InlineDatum(stamped(fixtures.bin_datum(1, 101, Some(ref(1))), 3)) }
  !run_spend_staked(bin1(), Sweep { out_ix: 0 }, ref(1), sweep_tx(out, True))
}

test sweep_moving_the_bin_rejected() {
  let out = Output { ..swept(1_000_000), address: redirected_address() }
  !run_spend_staked(bin1(), Sweep { out_ix: 0 }, ref(1), sweep_tx(out, True))
}

test sweep_on_an_unstaked_pool_rejected() fail {
  run_spend(bin1(), Sweep { out_ix: 0 }, ref(1), sweep_tx(swept(1_000_000), True))
}

// ------------------------------- rewards count from the next epoch (D-46)

/// The 5 ADA deposit of `deposit_shares_rounded_down`, into a bin of a
/// staking pool swept in epoch `swept`, valid from `lo` to `hi`.
fn staked_deposit(swept: Int, lo: Int, hi: Int, x_in: Int, y_in: Int) -> (PoolDatum, Tx) {
  let d = stamped(fixtures.bin_datum(1, 10_050_000, None), swept)
  let bin_in = Input { output_reference: ref(1), output: Output { ..bin_output(1, 10_050_000, 25_000_000, 0, None), address: staked_address(), datum: InlineDatum(d) } }
  let out = Output { ..bin_output(1, 12_060_000, 25_000_000 + x_in, y_in, Some(ref(1))), address: staked_address(), datum: InlineDatum(stamped(fixtures.bin_datum(1, 12_060_000, Some(ref(1))), swept)) }
  let t = deposit_tx(bin_in, out, shares(1, 2_010_000), False)
  (d, Tx { ..t, validity_range: interval.between(lo, hi) })
}

fn run_staked_deposit(p: (PoolDatum, Tx)) -> Bool {
  run_spend_staked(p.1st, Deposit { out_ix: 0 }, ref(1), p.2nd)
}

test staked_deposit_after_this_epochs_sweep_accepted() {
  // K-7: swept in epoch 3, the deposit expires within epoch 3.
  run_staked_deposit(staked_deposit(3, 3_100_000, 3_999_999, 5_000_000, 0))
}

test staked_deposit_before_this_epochs_sweep_rejected() {
  // K-7: swept in epoch 2; in epoch 3 the ADA would share epoch 3's sweep.
  !run_staked_deposit(staked_deposit(2, 3_100_000, 3_200_000, 5_000_000, 0))
}

test staked_deposit_valid_into_the_next_epoch_rejected() {
  // K-7: a transaction that could land in epoch 4, before epoch 4's sweep.
  !run_staked_deposit(staked_deposit(3, 3_100_000, 4_000_000, 5_000_000, 0))
}

test staked_deposit_without_an_upper_bound_rejected() fail {
  let (d, t) = staked_deposit(3, 3_100_000, 3_200_000, 5_000_000, 0)
  run_staked_deposit((d, Tx { ..t, validity_range: interval.after(3_100_000) }))
}

test staked_deposit_keeping_the_stamp_required() {
  // The continuing bin must keep the swept epoch; it cannot stamp itself.
  let (d, t) = staked_deposit(2, 3_100_000, 3_200_000, 5_000_000, 0)
  expect [o] = t.outputs
  let restamped = Output { ..o, datum: InlineDatum(stamped(fixtures.bin_datum(1, 12_060_000, Some(ref(1))), 3)) }
  !run_staked_deposit((d, Tx { ..t, outputs: [restamped] }))
}

test unstaked_pool_deposit_needs_no_sweep() {
  // The same deposit in a pool that does not stake: no epoch rule.
  let (_, t) = staked_deposit(0, 3_100_000, 3_200_000, 5_000_000, 0)
  let unstake = fn(o: Output) { Output { ..o, address: fixtures.pool_address() } }
  let t2 = Tx { ..t, inputs: list.map(t.inputs, fn(i) { if i.output_reference == ref(1) { Input { ..i, output: unstake(i.output) } } else { i } }), outputs: list.map(t.outputs, unstake) }
  run_spend(stamped(fixtures.bin_datum(1, 10_050_000, None), 0), Deposit { out_ix: 0 }, ref(1), t2)
}

fn zero_sweep(swept_before: Int) -> Tx {
  let d = stamped(fixtures.bin_datum(1, 100, None), swept_before)
  let bin_in = Input { output_reference: ref(1), output: Output { ..bin_output(1, 100, 30_000_000, 0, None), address: staked_address(), datum: InlineDatum(d) } }
  Tx { ..fixtures.tx([bin_in, user_input(5)], [], [swept(0)], assets.zero), validity_range: interval.between(3_100_000, 3_200_000), withdrawals: [Pair(Script(stake_hash), 0)] }
}

test zero_sweep_stamps_a_stale_bin_accepted() {
  // K-8: nothing to sweep, but the bin was last swept in epoch 2.
  run_spend_staked(stamped(fixtures.bin_datum(1, 100, None), 2), Sweep { out_ix: 0 }, ref(1), zero_sweep(2))
}

test zero_sweep_twice_in_an_epoch_rejected() {
  // K-8: already swept in epoch 3; a second empty sweep only spends the bin.
  !run_spend_staked(stamped(fixtures.bin_datum(1, 100, None), 3), Sweep { out_ix: 0 }, ref(1), zero_sweep(3))
}

test sweep_stamping_a_later_epoch_rejected() {
  // K-8: the stamp is the lower bound's epoch, never one the sweeper picks.
  let t = sweep_tx(swept(1_000_000), True)
  expect [o] = t.outputs
  let ahead = Output { ..o, datum: InlineDatum(stamped(fixtures.bin_datum(1, 100, Some(ref(1))), 4)) }
  !run_spend_staked(bin1(), Sweep { out_ix: 0 }, ref(1), Tx { ..t, outputs: [ahead] })
}

/// A zero sweep of bin 1 (swept in epoch 3) together with bin 2, last swept in
/// `other`.
fn two_bin_sweep(other: Int) -> Tx {
  let t = zero_sweep(3)
  let bin2 = Input { output_reference: ref(2), output: Output { ..bin_output(2, 100, 30_000_000, 0, None), address: staked_address(), datum: InlineDatum(stamped(fixtures.bin_datum(2, 100, None), other)) } }
  Tx { ..t, inputs: [bin2, ..t.inputs] }
}

test zero_sweep_restamps_beside_a_stale_bin_accepted() {
  // D-49: bin 2 is new (never swept), so bin 1 may be swept again with it.
  run_spend_staked(stamped(fixtures.bin_datum(1, 100, None), 3), Sweep { out_ix: 0 }, ref(1), two_bin_sweep(0))
}

test zero_sweep_of_only_swept_bins_rejected() {
  !run_spend_staked(stamped(fixtures.bin_datum(1, 100, None), 3), Sweep { out_ix: 0 }, ref(1), two_bin_sweep(3))
}

// Property: a deposit never costs the holders already in the bin. Whatever the
// bin holds and whatever is added, the validator accepts the floor of the
// proportional shares, refuses one share more, and the value behind each share
// does not fall.

fn deposit_case() -> Fuzzer<(Int, Int, Int, Int, Int)> {
  fuzz.tuple5(
    fuzz.int_between(1_001, 1_000_000_000_000),
    fuzz.int_between(1, 1_000_000_000_000),
    fuzz.int_between(0, 1_000_000_000_000),
    fuzz.int_between(0, 1_000_000_000_000),
    fuzz.int_between(0, 1_000_000_000_000),
  )
}

test deposit_never_lowers_share_value(c via deposit_case()) {
  let (total, x0, y0, dx, dy) = c
  let p = fixtures.price(0)
  let v0 = x0 * p + y0 * 1_000_000_000_000
  let dv = dx * p + dy * 1_000_000_000_000
  let fair = total * dv / v0
  let run =
    fn(minted) {
      let t =
        fixtures.tx(
          [bin_input(1, 0, total, x0, y0), user_input(5)],
          refs(False, Some(pool_input(0, 0, bins_with([0])))),
          [bin_output(0, total + minted, x0 + dx, y0 + dy, Some(ref(1)))],
          shares(0, minted),
        )
      run_spend(fixtures.bin_datum(0, total, None), Deposit { out_ix: 0 }, ref(1), t)
    }
  fuzz.label_when(fair > 0, @"mints", @"too small")
  if fair > 0 {
    let value_per_share_kept = ( v0 + dv ) * total >= v0 * ( total + fair )
    and {
      value_per_share_kept,
      run(fair),
      !run(fair + 1),
    }
  } else {
    !run(0)
  }
}
