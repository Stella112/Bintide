//// The price observation for one pool (DESIGN §11, decisions D-18 to D-22):
//// a time-weighted price and the depth near the price, created once and
//// updated by anyone under fixed rules. No admin and no pause (D-22).
////
//// Invariant IDs refer to docs/INVARIANTS.md (O-1 to O-6).

use aiken/collection/dict
use aiken/collection/list
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, Transaction as Tx,
  find_input,
}
use bintide/fixtures.{bin_input, bins_with, pool_input, ref, user_output}
use bintide/names
use bintide/observe.{Reading}
use bintide/types.{CreateObservation, Observation, Update, UpdateObservation}

fn observation_datum(output: Output) -> Observation {
  expect InlineDatum(raw) = output.datum
  expect datum: Observation = raw
  datum
}

/// The datum an observation must hold after reading the pool.
fn expected(
  pool_id: PolicyId,
  r: Reading,
  cumulative: Int,
  vol_bps: Int,
) -> Observation {
  Observation {
    pool_id,
    last_update: r.now,
    last_price: r.price,
    cumulative,
    ask_near: r.ask_near,
    ask_far: r.ask_far,
    bid_near: r.bid_near,
    bid_far: r.bid_far,
    vol_bps,
  }
}

validator observation(
  pool_id: PolicyId,
  seed: OutputReference,
  k_near: Int,
  k_far: Int,
  max_window_ms: Int,
) {
  // O-6: created once, by spending the seed, at this validator's own address
  // (mint and spend share one script hash), with no stake credential.
  mint(redeemer: CreateObservation, own_policy: PolicyId, tx: Transaction) {
    let CreateObservation { out_ix } = redeemer
    expect Some(_) = find_input(tx.inputs, seed)
    expect Some(out) = list.at(tx.outputs, out_ix)
    let r = observe.read(tx, pool_id, k_near, k_far, max_window_ms)
    and {
      dict.to_pairs(assets.tokens(tx.mint, own_policy)) == [
        Pair(observe.nft_name, 1),
      ],
      out.address.payment_credential == Script(own_policy),
      out.address.stake_credential == None,
      dict.to_pairs(assets.tokens(out.value, own_policy)) == [
        Pair(observe.nft_name, 1),
      ],
      observation_datum(out) == expected(pool_id, r, 0, 0),
    }
  }

  spend(
    datum: Option<Observation>,
    redeemer: UpdateObservation,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(old) = datum
    let Update { out_ix } = redeemer
    expect Some(own) = find_input(tx.inputs, own_ref)
    expect Script(own_hash) = own.output.address.payment_credential
    // Only the real observation, holding the NFT, can be updated.
    expect assets.quantity_of(own.output.value, own_hash, observe.nft_name) == 1
    expect Some(out) = list.at(tx.outputs, out_ix)
    let r = observe.read(tx, pool_id, k_near, k_far, max_window_ms)
    and {
      // O-5
      old.pool_id == pool_id,
      out.address == own.output.address,
      out.value == own.output.value,
      // O-2: time only moves forward.
      r.now > old.last_update,
      // O-1, O-3, O-4
      observation_datum(out) == expected(
        pool_id,
        r,
        old.cumulative + old.last_price * ( r.now - old.last_update ),
        // D-44: the measured volatility.
        observe.vol_next(old.vol_bps, old.last_price, r.price),
      ),
    }
  }

  else(_) {
    fail
  }
}

// ===================================================================== TESTS
// Each test names the invariant it attacks (docs/INVARIANTS.md, O-1 to O-6),
// against the control `update_accepted`.


const obs_hash: ByteArray =
  #"f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0"

const k_near: Int = 2

const k_far: Int = 10

const window: Int = 300_000

fn obs_address() -> Address {
  address.from_script(obs_hash)
}

fn obs_value() -> Assets {
  assets.from_lovelace(3_000_000) |> assets.add(obs_hash, observe.nft_name, 1)
}

fn obs_output(d: Observation) -> Output {
  Output {
    address: obs_address(),
    value: obs_value(),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

/// Bins at -11, -10, -2, -1, 0, 1, 2, 3, 10 and 11; active index 0. Those at
/// -11 and 11 are beyond k_far and never counted.
fn bin_refs() -> List<Input> {
  [
    bin_input(11, -11, 1, 0, 99),
    bin_input(12, -10, 1, 0, 4_000_000),
    bin_input(13, -2, 1, 0, 3_000_000),
    bin_input(14, -1, 1, 0, 2_000_000),
    bin_input(15, 0, 1, 5_000_000, 1_000_000),
    bin_input(16, 1, 1, 10_000_000, 0),
    bin_input(17, 2, 1, 20_000_000, 0),
    bin_input(18, 3, 1, 40_000_000, 0),
    bin_input(19, 10, 1, 80_000_000, 0),
    bin_input(20, 11, 1, 160_000_000, 0),
  ]
}

fn the_pool() -> Input {
  pool_input(1, 0, bins_with([-11, -10, -2, -1, 0, 1, 2, 3, 10, 11]))
}

/// The last update: at 1_000_000 ms, when the price was bin -1's.
fn old() -> Observation {
  Observation {
    pool_id: fixtures.pool_id,
    last_update: 1_000_000,
    last_price: fixtures.price(-1),
    cumulative: 5,
    ask_near: 0,
    ask_far: 0,
    bid_near: 0,
    bid_far: 0,
    vol_bps: 40,
  }
}

/// The correct update at 1_060_000 ms: 60_000 ms at 398_009_950_248, the
/// price of bin 0 now, and the depths of the bins within 2 and 10 of it.
fn new() -> Observation {
  Observation {
    pool_id: fixtures.pool_id,
    last_update: 1_060_000,
    last_price: 400_000_000_000,
    cumulative: 23_880_597_014_880_005,
    ask_near: 35_000_000,
    ask_far: 155_000_000,
    bid_near: 6_000_000,
    bid_far: 10_000_000,
    vol_bps: observe.vol_next(40, fixtures.price(-1), 400_000_000_000),
  }
}

fn own_input() -> Input {
  Input { output_reference: ref(50), output: obs_output(old()) }
}

fn update_tx(refs: List<Input>, out: Output, lo: Int, hi: Int) -> Tx {
  Tx {
    ..fixtures.tx([own_input()], refs, [out], assets.zero),
    validity_range: interval.between(lo, hi),
  }
}

fn good_tx() -> Tx {
  update_tx([the_pool(), ..bin_refs()], obs_output(new()), 1_060_000, 1_120_000)
}

fn run_update(d: Observation, t: Tx) -> Bool {
  observation.spend(
    fixtures.pool_id,
    fixtures.seed,
    k_near,
    k_far,
    window,
    Some(d),
    Update { out_ix: 0 },
    ref(50),
    t,
  )
}

test update_accepted() {
  run_update(old(), good_tx())
}

test update_wrong_cumulative_rejected() {
  let t = Tx { ..good_tx(), outputs: [obs_output(Observation { ..new(), cumulative: new().cumulative + 1 })] }
  !run_update(old(), t)
}

test update_wide_interval_rejected() fail {
  // One millisecond wider than the 5 minute window.
  run_update(old(), Tx { ..good_tx(), validity_range: interval.between(1_060_000, 1_360_001) })
}

test update_widest_interval_accepted() {
  run_update(old(), Tx { ..good_tx(), validity_range: interval.between(1_060_000, 1_360_000) })
}

test update_unbounded_interval_rejected() fail {
  run_update(old(), Tx { ..good_tx(), validity_range: interval.after(1_060_000) })
}

test update_time_backwards_rejected() {
  // `now` equal to the last update: no time has passed.
  let at_last = Observation { ..new(), last_update: 1_000_000, cumulative: 5 }
  !run_update(old(), update_tx([the_pool(), ..bin_refs()], obs_output(at_last), 1_000_000, 1_060_000))
}

test update_wrong_price_rejected() {
  let t = Tx { ..good_tx(), outputs: [obs_output(Observation { ..new(), last_price: fixtures.price(1) })] }
  !run_update(old(), t)
}

test update_without_pool_state_rejected() fail {
  run_update(old(), Tx { ..good_tx(), reference_inputs: bin_refs() })
}

test update_missing_bin_rejected() fail {
  // Bin 3 exists but is not referenced.
  let refs = list.filter(bin_refs(), fn(i) { i.output_reference != ref(18) })
  run_update(old(), Tx { ..good_tx(), reference_inputs: [the_pool(), ..refs] })
}

test update_bins_from_other_pool_rejected() fail {
  // Bin 3 replaced by a UTxO with the same reserves and index but another
  // pool's beacon.
  let other = #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"
  let fake =
    Input {
      output_reference: ref(18),
      output: Output {
        ..fixtures.bin_output(3, 1, 40_000_000, 0, None),
        value: assets.from_lovelace(fixtures.bin_rent + 40_000_000)
          |> assets.add(other, names.beacon_name(3), 1),
      },
    }
  let refs = list.map(bin_refs(), fn(i) { if i.output_reference == ref(18) { fake } else { i } })
  run_update(old(), Tx { ..good_tx(), reference_inputs: [the_pool(), ..refs] })
}

test update_ignores_bins_beyond_k_far() {
  // Bins -11 and 11 are not referenced; the update is the same.
  let refs = list.filter(bin_refs(), fn(i) { i.output_reference != ref(11) && i.output_reference != ref(20) })
  run_update(old(), Tx { ..good_tx(), reference_inputs: [the_pool(), ..refs] })
}

test update_wrong_volatility_rejected() {
  let t = Tx { ..good_tx(), outputs: [obs_output(Observation { ..new(), vol_bps: new().vol_bps + 1 })] }
  !run_update(old(), t)
}

test update_volatility_value() {
  // Bin -1 to bin 0 is one 50 bps step: (40 * 7 + 50) / 8 = 41.
  new().vol_bps == 41
}

test update_wrong_depth_rejected() {
  let t = Tx { ..good_tx(), outputs: [obs_output(Observation { ..new(), ask_far: new().ask_far - 1 })] }
  !run_update(old(), t)
}

test update_moves_value_rejected() {
  let out = Output { ..obs_output(new()), value: obs_value() |> assets.add("", "", -1) }
  !run_update(old(), Tx { ..good_tx(), outputs: [out] })
}

test update_redirected_rejected() {
  let out = Output { ..obs_output(new()), address: Address { payment_credential: Script(obs_hash), stake_credential: Some(Inline(VerificationKey(fixtures.user_key))) } }
  !run_update(old(), Tx { ..good_tx(), outputs: [out] })
}

test update_changes_pool_rejected() {
  let other = #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"
  !run_update(Observation { ..old(), pool_id: other }, good_tx())
}

test update_fake_observation_rejected() fail {
  // A UTxO at the observation's address without the NFT.
  let fake = Input { output_reference: ref(50), output: Output { ..obs_output(old()), value: assets.from_lovelace(3_000_000) } }
  run_update(old(), Tx { ..good_tx(), inputs: [fake] })
}

// ------------------------------------------------------------------ create

fn created() -> Observation {
  Observation { ..new(), cumulative: 0, vol_bps: 0 }
}

fn create_tx(inputs: List<Input>, out: Output, minted: Assets) -> Tx {
  Tx {
    ..fixtures.tx(inputs, [the_pool(), ..bin_refs()], [out], minted),
    validity_range: interval.between(1_060_000, 1_120_000),
  }
}

fn seed_input() -> Input {
  Input { output_reference: fixtures.seed, output: user_output(assets.from_lovelace(10_000_000)) }
}

fn nft(q: Int) -> Assets {
  assets.from_asset(obs_hash, observe.nft_name, q)
}

fn run_create(t: Tx) -> Bool {
  observation.mint(
    fixtures.pool_id,
    fixtures.seed,
    k_near,
    k_far,
    window,
    CreateObservation { out_ix: 0 },
    obs_hash,
    t,
  )
}

test create_observation_accepted() {
  run_create(create_tx([seed_input()], obs_output(created()), nft(1)))
}

test create_observation_without_seed_rejected() fail {
  run_create(create_tx([fixtures.user_input(3)], obs_output(created()), nft(1)))
}

test create_observation_nonzero_cumulative_rejected() {
  !run_create(create_tx([seed_input()], obs_output(Observation { ..created(), cumulative: 1 }), nft(1)))
}

test create_observation_two_nfts_rejected() {
  let out = Output { ..obs_output(created()), value: obs_value() |> assets.add(obs_hash, observe.nft_name, 1) }
  !run_create(create_tx([seed_input()], out, nft(2)))
}

test create_observation_with_stake_credential_rejected() {
  let out = Output { ..obs_output(created()), address: Address { payment_credential: Script(obs_hash), stake_credential: Some(Inline(VerificationKey(fixtures.user_key))) } }
  !run_create(create_tx([seed_input()], out, nft(1)))
}

test create_observation_elsewhere_rejected() {
  let out = Output { ..obs_output(created()), address: fixtures.user_address() }
  !run_create(create_tx([seed_input()], out, nft(1)))
}
