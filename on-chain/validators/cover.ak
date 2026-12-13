//// Range Cover: on-chain parametric cover for BinTide positions (DESIGN §13,
//// decisions D-28 to D-33). Not insurance, not audited.
////
//// One validator holds the cover pool (underwriter capital) and every policy
//// (locked share tokens), told apart by datum. Its mint handler mints the
//// cover-pool NFT once, and underwriter shares and policy NFTs only while the
//// cover pool is spent; each cover-pool spend path fixes exactly what is
//// minted. Invariant IDs refer to docs/INVARIANTS.md (V-1 to V-11).

use aiken/collection/dict
use aiken/collection/pairs
use aiken/interval
use aiken/collection/list
use aiken/crypto
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, Transaction as Tx,
  Withdraw, find_input, placeholder,
}
use bintide/cover_math.{PremiumModel}
use bintide/fixtures.{bin_input, bins_with, pool_input, ref, user_address, user_key}
use bintide/names
use bintide/observe
use bintide/price_source.{PriceFeed}
use bintide/pyth.{PythState}
use bintide/reserves
use protocol_settings.{CoverTerms}
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting
use helpers.{
  mock_settings_full, mock_settings_input, test_cover_terms,
  test_settings_policy, test_settings_token_name,
}
use bintide/types.{
  Active, Bin, CoverDatum, CoverDelegated, CoverMint, CoverParams, CoverPool,
  CoveredBin, CreateCoverPool, Held, HoldPolicy, Observation, Policy, PoolConfig,
  PoolDatum, SettlePolicy, SweepRewards, Underwrite, UnderwriterDeposit,
  UnderwriterWithdraw, PythSource,
}

/// The cover pool's NFT, "C".
pub const pool_nft: ByteArray = #"43"

/// Underwriter shares, "U".
pub const underwriter_name: ByteArray = #"55"

/// Lovelace the cover pool keeps as its rent; capital is the rest.
pub const pool_rent: Int = 2_000_000

/// Underwriter shares locked by the first deposit, never minted.
pub const locked_shares: Int = 1_000

const scale: Int = 1_000_000_000_000

/// A policy's NFT: "P" ++ blake2b_224 of the spent cover-pool reference, so
/// every purchase mints a different name.
pub fn policy_name(pool_ref: OutputReference) -> ByteArray {
  bytearray.push(
    crypto.blake2b_224(
      bytearray.concat(
        pool_ref.transaction_id,
        bytearray.from_int_big_endian(pool_ref.output_index, 2),
      ),
    ),
    0x50,
  )
}

fn cover_datum(output: Output) -> CoverDatum {
  expect InlineDatum(raw) = output.datum
  expect d: CoverDatum = raw
  d
}

fn own_mint(tx: Transaction, own_hash: PolicyId) -> Pairs<ByteArray, Int> {
  dict.to_pairs(assets.tokens(tx.mint, own_hash))
}

/// What `positions` redeem now, read from the referenced bins of this pool
/// (rounded down, as a withdrawal is). A missing bin fails.
fn redeem(
  refs: List<Input>,
  pool_id: PolicyId,
  config: PoolConfig,
  positions: List<CoveredBin>,
) -> (Int, Int) {
  list.foldl(
    positions,
    (0, 0),
    fn(p, acc) {
      let beacon = names.beacon_name(p.index)
      expect Some(bin) =
        list.find(refs, fn(i) { assets.quantity_of(i.output.value, pool_id, beacon) == 1 })
      expect InlineDatum(raw) = bin.output.datum
      expect datum: PoolDatum = raw
      expect Bin { total_shares, .. } = datum
      expect total_shares > 0
      let (x, y) = reserves.of(bin.output.value, config)
      (acc.1st + x * p.shares / total_shares, acc.2nd + y * p.shares / total_shares)
    },
  )
}

/// Positions are non-empty, strictly ascending by index, each with shares.
fn valid_positions(positions: List<CoveredBin>) -> Bool {
  when positions is {
    [] -> False
    [first, ..rest] -> {
      let (ok, _) =
        list.foldl(
          rest,
          (first.shares > 0, first.index),
          fn(p, acc) { (acc.1st && p.shares > 0 && p.index > acc.2nd, p.index) },
        )
      ok
    }
  }
}

/// The share tokens of `positions`, plus `extra`.
fn locked_value(pool_id: PolicyId, positions: List<CoveredBin>, extra: Assets) -> Assets {
  list.foldl(positions, extra, fn(p, acc) { assets.add(acc, pool_id, names.share_name(p.index), p.shares) })
}

/// The divergence rule (V-5): the external price against the pool's
/// observation, and the observed depth against the floor.
fn blocked(p: CoverParams, refs: List<Input>, base_price: Int, quote_price: Int) -> Bool {
  let obs = observation_of(p, refs)
  let external = base_price * scale / quote_price
  or {
    cover_math.diverged(external, obs.last_price, p.divergence_bps),
    cover_math.value(obs.ask_far, obs.bid_far, base_price, quote_price, scale) < p.depth_floor,
  }
}

/// This pool's observation among the reference inputs, found by its NFT.
fn observation_of(p: CoverParams, refs: List<Input>) -> Observation {
  expect Some(obs_in) =
    list.find(
      refs,
      fn(i) { assets.quantity_of(i.output.value, p.observation_hash, observe.nft_name) == 1 },
    )
  expect InlineDatum(raw) = obs_in.output.datum
  expect obs: Observation = raw
  expect obs.pool_id == p.pool_id
  obs
}

/// The cover pool's continuing output: same address, only its lovelace
/// changed by `delta`, and the new datum.
fn pool_continues(own: Input, out: Output, delta: Int, datum: CoverDatum) -> Bool {
  and {
    out.address == own.output.address,
    out.value == assets.add(own.output.value, "", "", delta),
    cover_datum(out) == datum,
  }
}

/// Streamed payout (D-38): an output at the contracts library's linear vesting
/// script, holding at least the payout, whose datum releases exactly the
/// payout in ADA to the owner from `now` over `vest_ms`. The owner is also the
/// locker, so whatever is left after the schedule can only go back to them.
fn vested(outputs: List<Output>, p: CoverParams, owner: ByteArray, pay: Int, now: Int) -> Bool {
  let datum =
    VestingDatum {
      beneficiary: VerificationKey(owner),
      locker: VerificationKey(owner),
      vesting: [VestedAsset { policy: "", name: "", total: pay }],
      start_time: now,
      end_time: now + p.vest_ms,
      recovery_time: now + p.vest_ms + 1,
    }
  let addr = Address { payment_credential: Script(p.vesting_hash), stake_credential: None }
  list.any(
    outputs,
    fn(o) {
      and {
        o.address == addr,
        o.datum == InlineDatum(datum),
        assets.lovelace_of(o.value) >= pay,
      }
    },
  )
}

/// Both assets' prices from the policy's source (D-54).
fn prices(tx: Transaction, p: CoverParams, feed_ix: Int, now: Int) -> (Int, Int) {
  when p.pyth is {
    Some(source) ->
      price_source.read_pyth(tx, source, now, p.max_price_age_ms)
    None ->
      price_source.read(
        tx.reference_inputs,
        feed_ix,
        p.feed_key,
        p.pool_id,
        now,
        p.max_price_age_ms,
      )
  }
}

/// The capital that may back cover: all but the held-back share.
fn backing(capital: Int, reserve_bps: Int) -> Int {
  capital * ( cover_math.bps - reserve_bps ) / cover_math.bps
}

validator cover(seed: OutputReference, p: CoverParams) {
  mint(redeemer: CoverMint, own_policy: PolicyId, tx: Transaction) {
    when redeemer is {
      CreateCoverPool { out_ix } -> {
        expect Some(_) = find_input(tx.inputs, seed)
        expect Some(out) = list.at(tx.outputs, out_ix)
        and {
          own_mint(tx, own_policy) == [Pair(pool_nft, 1)],
          out.address.payment_credential == Script(own_policy),
          // D-45: no stake credential, or a script one (the deployment's
          // `cover_stake`, which the SDK checks); never a key's.
          when out.address.stake_credential is {
            None -> True
            Some(Inline(Script(_))) -> True
            _ -> False
          },
          out.value == ( assets.from_lovelace(pool_rent) |> assets.add(own_policy, pool_nft, 1) ),
          cover_datum(out) == CoverPool { total_shares: 0, reserved: 0, period: 0, sold: 0 },
        }
      }
      CoverDelegated ->
        list.any(tx.inputs, fn(i) { assets.quantity_of(i.output.value, own_policy, pool_nft) == 1 })
    }
  }

  spend(
    datum: Option<CoverDatum>,
    redeemer: types.CoverAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(d) = datum
    expect Some(own) = find_input(tx.inputs, own_ref)
    expect Script(own_hash) = own.output.address.payment_credential
    when d is {
      CoverPool { total_shares, reserved, period, sold } -> {
        // Only the real cover pool, holding the NFT.
        expect assets.quantity_of(own.output.value, own_hash, pool_nft) == 1
        let capital = assets.lovelace_of(own.output.value) - pool_rent
        when redeemer is {
          UnderwriterDeposit { pool_out } -> {
            // V-10: shares rounded down; the first deposit locks some.
            expect Some(out) = list.at(tx.outputs, pool_out)
            let delta = assets.lovelace_of(out.value) - assets.lovelace_of(own.output.value)
            let (minted, new_total) =
              if total_shares == 0 {
                (delta - locked_shares, delta)
              } else {
                let m = delta * total_shares / capital
                (m, total_shares + m)
              }
            and {
              minted > 0,
              own_mint(tx, own_hash) == [Pair(underwriter_name, minted)],
              pool_continues(own, out, delta, CoverPool { total_shares: new_total, reserved, period, sold }),
            }
          }
          // D-45, V-12: only lovelace comes in, while the withdrawal of the
          // cover pool's own stake credential runs (`cover_stake` checks it
          // is the whole reward). Nothing is minted.
          SweepRewards { pool_out } -> {
            expect Some(Inline(Script(h))) = own.output.address.stake_credential
            expect Some(out) = list.at(tx.outputs, pool_out)
            let delta = assets.lovelace_of(out.value) - assets.lovelace_of(own.output.value)
            and {
              pairs.has_key(tx.withdrawals, Script(h)),
              delta > 0,
              own_mint(tx, own_hash) == [],
              pool_continues(own, out, delta, d),
            }
          }
          UnderwriterWithdraw { pool_out } -> {
            // V-7: capital backing active policies cannot leave, nor the
            // held-back share above it.
            expect Some(out) = list.at(tx.outputs, pool_out)
            expect [Pair(name, burnt)] = own_mint(tx, own_hash)
            let s = -burnt
            let paid = s * capital / total_shares
            and {
              name == underwriter_name,
              s > 0,
              backing(capital - paid, p.reserve_bps) >= reserved,
              pool_continues(own, out, -paid, CoverPool { total_shares: total_shares - s, reserved, period, sold }),
            }
          }
          Underwrite { pool_out, policy_out } -> {
            expect Some(out) = list.at(tx.outputs, pool_out)
            expect Some(pol_out) = list.at(tx.outputs, policy_out)
            expect Policy {
              positions,
              entry_base,
              entry_quote,
              cap,
              cover_bps,
              deductible,
              term_end,
              premium,
              rule_version,
              state,
              ..
            } = cover_datum(pol_out)
            let now = observe.now(tx, p.max_window_ms)
            let name = policy_name(own_ref)
            let (config, active, _) = observe.pool_state(tx.reference_inputs, p.pool_id)
            // V-11: the entry is what the shares redeem now.
            let (rb, rq) = redeem(tx.reference_inputs, p.pool_id, config, positions)
            expect valid_positions(positions)
            expect Some(first) = list.head(positions)
            expect Some(last) = list.last(positions)
            let distance =
              if active < first.index {
                first.index - active
              } else if active > last.index {
                active - last.index
              } else {
                0
              }
            let new_reserved = reserved + cap
            // The per-term cap: cover sold in this period, a new period
            // starting from this purchase alone.
            let this_period =
              if p.period_ms > 0 {
                now / p.period_ms
              } else {
                0
              }
            let new_sold =
              if this_period == period {
                sold + cap
              } else {
                cap
              }
            expect capital > 0
            // Premium weights and limits from Settings (delayed changes).
            let terms =
              protocol_settings.read(tx, p.settings_policy, p.settings_name).cover
            // V-8: at least the premium formula's result.
            let min_premium =
              cover_math.premium(
                PremiumModel {
                  r0: terms.r0,
                  kt: terms.kt,
                  ku: terms.ku,
                  kw: terms.kw,
                  kd: terms.kd,
                  kv: terms.kv,
                },
                cap,
                last.index - first.index + 1,
                term_end - now,
                distance,
                new_reserved * cover_math.bps / capital,
                // D-44: the pool's measured volatility.
                observation_of(p, tx.reference_inputs).vol_bps,
              )
            and {
              // V-3: exactly one new policy NFT, locked with the shares (V-2).
              own_mint(tx, own_hash) == [Pair(name, 1)],
              pol_out.address == own.output.address,
              assets.without_lovelace(pol_out.value) == locked_value(
                p.pool_id,
                positions,
                assets.from_asset(own_hash, name, 1),
              ),
              entry_base == rb,
              entry_quote == rq,
              cap > 0,
              cover_bps > 0,
              cover_bps <= cover_math.bps,
              deductible >= 0,
              term_end > now,
              term_end - now <= p.max_term_ms,
              rule_version == cover_math.rule_version,
              state == Active,
              premium >= min_premium,
              new_reserved <= backing(capital + premium, p.reserve_bps),
              new_reserved <= terms.max_total_cover,
              p.period_ms == 0 || new_sold <= terms.max_cover_per_period,
              pool_continues(
                own,
                out,
                premium,
                CoverPool { total_shares, reserved: new_reserved, period: this_period, sold: new_sold },
              ),
            }
          }
          SettlePolicy { .. } -> {
            // The policy's own spend checks the settlement (V-4, V-9); here:
            // exactly one policy settles, and its NFT is burnt.
            expect [policy_in] =
              list.filter(
                tx.inputs,
                fn(i) {
                  i.output.address.payment_credential == Script(own_hash) && i.output_reference != own_ref
                },
              )
            expect [Pair(name, -1)] = own_mint(tx, own_hash)
            assets.quantity_of(policy_in.output.value, own_hash, name) == 1
          }
          _ -> False
        }
      }
      Policy {
        owner,
        positions,
        entry_base,
        entry_quote,
        cap,
        cover_bps,
        deductible,
        term_end,
        state,
        ..
      } -> {
        // Only a real policy: it holds exactly one policy NFT.
        expect [Pair(name, 1)] = dict.to_pairs(assets.tokens(own.output.value, own_hash))
        let now = observe.now(tx, p.max_window_ms)
        // V-6: the owner at any time; anyone after the term.
        expect now >= term_end || list.has(tx.extra_signatories, owner)
        when redeemer is {
          SettlePolicy { pool_out, owner_out, feed_ix } -> {
            let (pb, pq) =
              prices(tx, p, feed_ix, now)
            let condition = blocked(p, tx.reference_inputs, pb, pq)
            // V-5: settle when clear, or once a hold's grace has passed.
            expect when state is {
                Active -> !condition
                Held { since } -> !condition || now >= since + p.grace_ms
              }
            let (config, _, _) = observe.pool_state(tx.reference_inputs, p.pool_id)
            let (rb, rq) = redeem(tx.reference_inputs, p.pool_id, config, positions)
            let pay =
              cover_math.payout(
                cover_math.value(entry_base, entry_quote, pb, pq, scale),
                cover_math.value(rb, rq, pb, pq, scale),
                deductible,
                cover_bps,
                cap,
              )
            expect Some(pool_in) =
              list.find(tx.inputs, fn(i) { assets.quantity_of(i.output.value, own_hash, pool_nft) == 1 })
            expect CoverPool { total_shares, reserved, period, sold } = cover_datum(pool_in.output)
            expect Some(pool_o) = list.at(tx.outputs, pool_out)
            expect Some(to_owner) = list.at(tx.outputs, owner_out)
            and {
              // V-6: burnt, so it settles once.
              own_mint(tx, own_hash) == [Pair(name, -1)],
              // V-4: the cover pool pays exactly the formula's payout.
              pool_continues(pool_in, pool_o, -pay, CoverPool { total_shares, reserved: reserved - cap, period, sold }),
              // The shares go to the owner; the payout too, or into vesting
              // for the owner when it is large enough (D-38).
              to_owner.address.payment_credential == VerificationKey(owner),
              if p.vest_ms > 0 && pay > 0 && pay >= p.vest_min {
                vested(tx.outputs, p, owner, pay, now)
              } else {
                assets.lovelace_of(to_owner.value) >= pay
              },
              list.all(
                positions,
                fn(c) { assets.quantity_of(to_owner.value, p.pool_id, names.share_name(c.index)) >= c.shares },
              ),
            }
          }
          HoldPolicy { policy_out, feed_ix } -> {
            let (pb, pq) =
              prices(tx, p, feed_ix, now)
            expect Some(out) = list.at(tx.outputs, policy_out)
            and {
              state == Active,
              blocked(p, tx.reference_inputs, pb, pq),
              own_mint(tx, own_hash) == [],
              out.address == own.output.address,
              out.value == own.output.value,
              cover_datum(out) == Policy {
                owner,
                positions,
                entry_base,
                entry_quote,
                cap,
                cover_bps,
                deductible,
                term_end,
                premium: when cover_datum(own.output) is {
                  Policy { premium, .. } -> premium
                  _ -> fail
                },
                rule_version: cover_math.rule_version,
                state: Held { since: now },
              },
            }
          }
          _ -> False
        }
      }
    }
  }

  else(_) {
    fail
  }
}


// ===================================================================== TESTS
// Attempts to break the cover contract, each against a passing control.
// Invariant IDs refer to docs/INVARIANTS.md (V-1 to V-11). Signatures are by a
// throwaway TESTNET FIXTURE test key generated for these tests.


const cover_hash: ByteArray =
  #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

const obs_hash: ByteArray =
  #"f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0"

/// TESTNET FIXTURE: the public half of the throwaway test feed key.
const test_feed_key: ByteArray = #"69c9b56cfadb4fbae504767543903e966a8f89bafe9a86c6ac04c5fa5a192eb7"

const t_buy: Int = 1_000_000_000

const term_end: Int = 1_604_800_000

const t_settle: Int = 1_100_000_000

fn params() -> CoverParams {
  CoverParams {
    pool_id: fixtures.pool_id,
    observation_hash: obs_hash,
    feed_key: test_feed_key,
    max_price_age_ms: 600_000,
    max_window_ms: 300_000,
    settings_policy: test_settings_policy,
    settings_name: test_settings_token_name,
    reserve_bps: 0,
    max_term_ms: 2_592_000_000,
    divergence_bps: 500,
    depth_floor: 10_000_000,
    grace_ms: 3_600_000,
    period_ms: 0,
    vesting_hash: vest_hash,
    vest_ms: 0,
    vest_min: 0,
    pyth: None,
  }
}

const vest_hash: ByteArray =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

fn cover_address() -> Address {
  address.from_script(cover_hash)
}

fn nft(name: ByteArray, q: Int) -> Assets {
  assets.from_asset(cover_hash, name, q)
}

fn pool_value(capital: Int) -> Assets {
  assets.from_lovelace(pool_rent + capital) |> assets.add(cover_hash, pool_nft, 1)
}

fn cover_pool_output(capital: Int, total: Int, reserved: Int) -> Output {
  Output {
    address: cover_address(),
    value: pool_value(capital),
    datum: InlineDatum(CoverPool { total_shares: total, reserved, period: 0, sold: 0 }),
    reference_script: None,
  }
}

fn cover_pool_input(capital: Int, total: Int, reserved: Int) -> Input {
  Input { output_reference: ref(60), output: cover_pool_output(capital, total, reserved) }
}

fn pname() -> ByteArray {
  policy_name(ref(60))
}

const shares: Int = 3_999_000

fn shares_value() -> Assets {
  assets.from_asset(fixtures.pool_id, names.share_name(0), shares)
}

fn policy(cap: Int, state: types.PolicyState) -> CoverDatum {
  policy_with(cap, state, 9_997_500, 220_000)
}

fn policy_with(cap: Int, state: types.PolicyState, entry_base: Int, premium: Int) -> CoverDatum {
  Policy {
    owner: user_key,
    positions: [CoveredBin { index: 0, shares }],
    // 10 ADA bin, 4_000_000 shares: 3_999_000 of them redeem 9_997_500.
    entry_base,
    entry_quote: 0,
    cap,
    cover_bps: 8_000,
    deductible: 100_000,
    term_end,
    premium,
    rule_version: 1,
    state,
  }
}

fn policy_output(d: CoverDatum) -> Output {
  Output {
    address: cover_address(),
    value: assets.from_lovelace(2_000_000) |> assets.merge(shares_value()) |> assets.merge(nft(pname(), 1)),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn window(lo: Int) -> interval.Interval {
  interval.between(lo, lo + 60_000)
}

// ------------------------------------------------------------------- buy

fn buy_refs() -> List<Input> {
  [pool_input(1, 0, bins_with([0])), bin_input(11, 0, 4_000_000, 10_000_000, 0), observation(1_000_000_000), mock_settings_input(False)]
}

/// `t` under Settings holding other cover terms.
fn with_terms(t: Tx, terms: CoverTerms) -> Tx {
  Tx {
    ..t,
    reference_inputs: list.concat(
      list.filter(t.reference_inputs, fn(i) { i != mock_settings_input(False) }),
      [mock_settings_full(False, 0, terms)],
    ),
  }
}

fn buy_tx(pol: CoverDatum, pol_value: Assets, premium: Int, minted: Assets) -> Tx {
  Tx {
    ..placeholder,
    inputs: [cover_pool_input(100_000_000, 100_000_000, 0), fixtures.user_input(3)],
    reference_inputs: buy_refs(),
    outputs: [
      // The purchase is the period's first sale: sold becomes its cap.
      Output {
        ..cover_pool_output(100_000_000 + premium, 100_000_000, 5_000_000),
        datum: InlineDatum(CoverPool { total_shares: 100_000_000, reserved: 5_000_000, period: 0, sold: 5_000_000 }),
      },
      Output { ..policy_output(pol), value: pol_value },
    ],
    mint: minted,
    validity_range: window(t_buy),
  }
}

fn good_buy() -> Tx {
  buy_tx(policy(5_000_000, Active), policy_output(policy(5_000_000, Active)).value, 220_000, nft(pname(), 1))
}

fn run_buy(p: CoverParams, t: Tx) -> Bool {
  cover.spend(
    fixtures.seed,
    p,
    Some(CoverPool { total_shares: 100_000_000, reserved: 0, period: 0, sold: 0 }),
    Underwrite { pool_out: 0, policy_out: 1 },
    ref(60),
    t,
  )
}

test buy_accepted() {
  // 440 bps: 100 + 5 * 7 days + 500 / 100 + 200 / 1 bin + 100 / (1 + 0).
  and {
    cover_math.premium(PremiumModel { r0: 100, kt: 5, ku: 1, kw: 2, kd: 1, kv: 10 }, 5_000_000, 1, term_end - t_buy, 0, 500, 0) == 220_000,
    run_buy(params(), good_buy()),
    cover.mint(fixtures.seed, params(), CoverDelegated, cover_hash, good_buy()),
  }
}

test entry_inflated_rejected() {
  // V-11: claiming 1 lovelace more starting value than the shares redeem.
  let pol = policy_with(5_000_000, Active, 9_997_501, 220_000)
  !run_buy(params(), buy_tx(pol, policy_output(pol).value, 220_000, nft(pname(), 1)))
}

test premium_below_formula_rejected() {
  // V-8: one lovelace under the formula.
  let pol = policy_with(5_000_000, Active, 9_997_500, 219_999)
  !run_buy(params(), buy_tx(pol, policy_output(pol).value, 219_999, nft(pname(), 1)))
}

test cover_over_capacity_rejected() {
  // V-8: the cover pool's total cover cap.
  !run_buy(params(), with_terms(good_buy(), CoverTerms { ..test_cover_terms, max_total_cover: 4_999_999 }))
}

test premium_weights_come_from_settings() {
  // A dearer rate in Settings: the same premium is now below the formula.
  !run_buy(params(), with_terms(good_buy(), CoverTerms { ..test_cover_terms, r0: 101 }))
}

test buy_without_settings_rejected() fail {
  let t = good_buy()
  run_buy(params(), Tx { ..t, reference_inputs: list.filter(t.reference_inputs, fn(i) { i != mock_settings_input(False) }) })
}

test held_back_reserve_limits_cover() {
  // 100 ADA capital, 95% held back: 5.011 ADA may back 5 ADA of cover ...
  let ok = run_buy(CoverParams { ..params(), reserve_bps: 9_500 }, good_buy())
  // ... but not with 99% held back.
  let too_much = run_buy(CoverParams { ..params(), reserve_bps: 9_900 }, good_buy())
  ok && !too_much
}

test term_longer_than_the_maximum_rejected() {
  !run_buy(CoverParams { ..params(), max_term_ms: term_end - t_buy - 1 }, good_buy())
}

test two_policy_nfts_rejected() {
  // V-3
  let pol = policy(5_000_000, Active)
  let v = policy_output(pol).value |> assets.merge(nft(pname(), 1))
  !run_buy(params(), buy_tx(pol, v, 220_000, nft(pname(), 2)))
}

test same_shares_two_policies_rejected() {
  // V-3: a policy that claims shares it does not lock (already locked in
  // another policy) is refused: the shares must be in the policy's own value.
  let pol = policy(5_000_000, Active)
  let v = assets.from_lovelace(2_000_000) |> assets.merge(nft(pname(), 1))
  !run_buy(params(), buy_tx(pol, v, 220_000, nft(pname(), 1)))
}

test buy_without_cover_pool_cannot_mint() {
  // The mint handler refuses policy NFTs and shares unless the cover pool is spent.
  !cover.mint(fixtures.seed, params(), CoverDelegated, cover_hash, Tx { ..good_buy(), inputs: [fixtures.user_input(3)] })
}

// ---------------------------------------------------------------- settle

/// The settlement after a swap sold bin 0's ADA for 4_012_037 tUSD, with ADA
/// now at 0.5 tUSD: 1 tUSD unit = 2 lovelace in the feed.
fn feed(pair_id: ByteArray, quote_price: Int, timestamp: Int, signature: ByteArray) -> Input {
  Input {
    output_reference: ref(80),
    output: Output {
      address: user_address(),
      value: assets.from_lovelace(2_000_000),
      datum: InlineDatum(PriceFeed { pair_id, base_price: 1_000_000_000_000, quote_price, timestamp, signature }),
      reference_script: None,
    },
  }
}

fn settle_feed() -> Input {
  feed(fixtures.pool_id, 2_000_000_000_000, 1_099_990_000, #"f3e481d7600716b21a8e74553f1e9b2851c63b0d9de51ffbe10ba7bf9f1109e4f1efd11042cf20d4eb16f6d6b004a5f07c73119d166e1354bbfef30c542b2208")
}

fn observation(ask_far: Int) -> Input {
  Input {
    output_reference: ref(81),
    output: Output {
      address: address.from_script(obs_hash),
      value: assets.from_lovelace(3_000_000) |> assets.add(obs_hash, observe.nft_name, 1),
      datum: InlineDatum(
        Observation {
          pool_id: fixtures.pool_id,
          last_update: 1_099_000_000,
          last_price: 500_000_000_000,
          cumulative: 0,
          ask_near: 0,
          ask_far,
          bid_near: 0,
          bid_far: 0,
          vol_bps: 0,
        },
      ),
      reference_script: None,
    },
  }
}

fn settle_refs(f: Input, ask_far: Int) -> List<Input> {
  [
    pool_input(1, 1, bins_with([0, 1])),
    bin_input(11, 0, 4_000_000, 0, 4_012_037),
    f,
    observation(ask_far),
  ]
}

fn policy_input(d: CoverDatum) -> Input {
  Input { output_reference: ref(70), output: policy_output(d) }
}

fn owner_output(pay: Int, with_shares: Bool) -> Output {
  Output {
    address: user_address(),
    value: if with_shares {
      assets.from_lovelace(2_000_000 + pay) |> assets.merge(shares_value())
    } else {
      assets.from_lovelace(2_000_000 + pay)
    },
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn settle_tx(d: CoverDatum, cap: Int, f: Input, pay: Int, lo: Int, signers: List<ByteArray>) -> Tx {
  Tx {
    ..placeholder,
    inputs: [cover_pool_input(100_220_000, 100_000_000, cap), policy_input(d)],
    reference_inputs: settle_refs(f, 50_000_000),
    outputs: [cover_pool_output(100_220_000 - pay, 100_000_000, 0), owner_output(pay, True)],
    mint: nft(pname(), -1),
    validity_range: window(lo),
    extra_signatories: signers,
  }
}

fn run_settle(d: CoverDatum, t: Tx) -> Bool {
  cover.spend(fixtures.seed, params(), Some(d), SettlePolicy { pool_out: 0, owner_out: 1, feed_ix: 2 }, ref(70), t)
}

fn active() -> CoverDatum {
  policy(5_000_000, Active)
}

/// hold 9_997_500; redeem 4_011_033 tUSD * 2 = 8_022_066 lovelace;
/// (1_975_434 - 100_000) * 80% = 1_500_347.
const expected_pay: Int = 1_500_347

fn good_settle() -> Tx {
  settle_tx(active(), 5_000_000, settle_feed(), expected_pay, t_settle, [user_key])
}

test payout_exact_accepted() {
  and {
    run_settle(active(), good_settle()),
    cover.spend(
      fixtures.seed,
      params(),
      Some(CoverPool { total_shares: 100_000_000, reserved: 5_000_000, period: 0, sold: 0 }),
      SettlePolicy { pool_out: 0, owner_out: 1, feed_ix: 2 },
      ref(60),
      good_settle(),
    ),
    cover.mint(fixtures.seed, params(), CoverDelegated, cover_hash, good_settle()),
  }
}

test settle_returns_shares_to_owner() {
  // V-2: the same settlement, with the owner's output lacking the shares, fails.
  let t = good_settle()
  run_settle(active(), t) && !run_settle(
    active(),
    Tx { ..t, outputs: [cover_pool_output(100_220_000 - expected_pay, 100_000_000, 0), owner_output(expected_pay, False)] },
  )
}

test payout_above_formula_rejected() {
  // V-4: one lovelace more than the formula.
  !run_settle(active(), settle_tx(active(), 5_000_000, settle_feed(), expected_pay + 1, t_settle, [user_key]))
}

test payout_above_cap_rejected() {
  // V-4: with a 1 ADA cap the payout is the cap, never the formula's 1_500_347.
  let capped = policy(1_000_000, Active)
  and {
    !run_settle(capped, settle_tx(capped, 1_000_000, settle_feed(), expected_pay, t_settle, [user_key])),
    run_settle(capped, settle_tx(capped, 1_000_000, settle_feed(), 1_000_000, t_settle, [user_key])),
  }
}

test locked_shares_cannot_be_withdrawn() fail {
  // V-2: the policy UTxO answers only to Settle and Hold.
  cover.spend(fixtures.seed, params(), Some(active()), UnderwriterWithdraw { pool_out: 0 }, ref(70), good_settle())
}

test settle_twice_rejected() {
  // V-6: a settlement that keeps the NFT (so the policy could settle again) fails.
  !run_settle(active(), Tx { ..good_settle(), mint: assets.zero })
}

test price_stale_rejected() fail {
  // V-1: a valid signature on a price 600_001 ms older than the window.
  run_settle(
    active(),
    settle_tx(active(), 5_000_000, feed(fixtures.pool_id, 2_000_000_000_000, 1_099_399_999, #"4fa028a20cd7526457461a4ddd45d81071cb8fe71d4ced90e52b75c2739943edbe8f0c19f9df8a81f0a40a5afa0925cf5c58e39999b4e89350312156362d0e0e"), expected_pay, t_settle, [user_key]),
  )
}

test price_bad_signature_rejected() fail {
  // V-1: the settle price with the diverged price's signature.
  run_settle(
    active(),
    settle_tx(active(), 5_000_000, feed(fixtures.pool_id, 2_000_000_000_000, 1_099_990_000, #"c2285f20ff88777977550780ee87473de5ee66574776364d17be8369f38caf1faccffa04d8ee528da7a28068bf73885c196eda7ed1aab05c0405795593dcca0e"), expected_pay, t_settle, [user_key]),
  )
}

test price_wrong_pair_rejected() fail {
  // V-1: a validly signed price for another pair.
  let other = #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"
  run_settle(active(), settle_tx(active(), 5_000_000, feed(other, 2_000_000_000_000, 1_099_990_000, #"d8be16400abf1a3b0635ecf1f31ddfb4e115b5d2324b91c6406c2c2a21a59573a9336d5b5de1a0d7e1931090e5fdb9d5cd00277d51997a6e80db7037e0fc0806"), expected_pay, t_settle, [user_key]))
}

test price_unbounded_interval_rejected() fail {
  run_settle(active(), Tx { ..good_settle(), validity_range: interval.after(t_settle) })
}

test settle_before_term_by_stranger_rejected() fail {
  // V-6: before the term, only the owner may settle.
  run_settle(active(), settle_tx(active(), 5_000_000, settle_feed(), expected_pay, t_settle, []))
}

fn after_term() -> Tx {
  settle_tx(active(), 5_000_000, feed(fixtures.pool_id, 2_000_000_000_000, 1_604_800_500, #"485b49f864ae9a612f57b0c378b1a830467b5334dcefde49e27e904206cbac155f40d4c982c6164ffcc7668099218fba27ed66b7ed3a0cae446b21932a36cd01"), expected_pay, term_end + 1_000, [])
}

test settle_after_term_by_anyone_pays_owner() {
  // V-6: no signature after the term; the payout still goes to the owner.
  and {
    run_settle(active(), after_term()),
    !run_settle(
      active(),
      Tx { ..after_term(), outputs: [cover_pool_output(100_220_000 - expected_pay, 100_000_000, 0), Output { ..owner_output(expected_pay, True), address: fixtures.pool_address() }] },
    ),
  }
}

test settle_needs_no_underwriter_signature() {
  // V-9: the cover pool's side of a settlement checks no key at all.
  cover.spend(
    fixtures.seed,
    params(),
    Some(CoverPool { total_shares: 100_000_000, reserved: 5_000_000, period: 0, sold: 0 }),
    SettlePolicy { pool_out: 0, owner_out: 1, feed_ix: 2 },
    ref(60),
    after_term(),
  )
}

test settle_while_paused_accepted() {
  // V-9: a paused Settings instance in the transaction changes nothing.
  let t = good_settle()
  let refs = list.concat(t.reference_inputs, [mock_settings_input(True)])
  run_settle(active(), Tx { ..t, reference_inputs: refs })
}

// ------------------------------------------------------------------ hold

fn diverged_feed() -> Input {
  // ADA at 0.4 tUSD externally, the pool observed at 0.5: 20% apart.
  feed(fixtures.pool_id, 2_500_000_000_000, 1_099_990_000, #"c2285f20ff88777977550780ee87473de5ee66574776364d17be8369f38caf1faccffa04d8ee528da7a28068bf73885c196eda7ed1aab05c0405795593dcca0e")
}

fn hold_tx(f: Input, ask_far: Int) -> Tx {
  Tx {
    ..placeholder,
    inputs: [policy_input(active())],
    reference_inputs: settle_refs(f, ask_far),
    outputs: [policy_output(policy(5_000_000, Held { since: t_settle }))],
    validity_range: window(t_settle),
    extra_signatories: [user_key],
  }
}

fn run_hold(t: Tx) -> Bool {
  cover.spend(fixtures.seed, params(), Some(active()), HoldPolicy { policy_out: 0, feed_ix: 2 }, ref(70), t)
}

test divergence_holds() {
  // V-5: diverged, the policy can be held, and cannot be paid.
  and {
    run_hold(hold_tx(diverged_feed(), 50_000_000)),
    !run_hold(hold_tx(settle_feed(), 50_000_000)),
  }
}

test diverged_settle_rejected() fail {
  run_settle(active(), settle_tx(active(), 5_000_000, diverged_feed(), expected_pay, t_settle, [user_key]))
}

test low_depth_holds() {
  // V-5: 9_999_999 lovelace of depth, under the 10 ADA floor.
  run_hold(hold_tx(settle_feed(), 9_999_999)) && !run_hold(hold_tx(settle_feed(), 10_000_000))
}

test held_settles_when_clear() {
  let held = policy(5_000_000, Held { since: 1_099_000_000 })
  run_settle(held, settle_tx(held, 5_000_000, settle_feed(), expected_pay, t_settle, [user_key]))
}

test held_payout_before_grace_rejected() fail {
  let held = policy(5_000_000, Held { since: 1_099_000_000 })
  run_settle(held, settle_tx(held, 5_000_000, diverged_feed(), expected_pay, t_settle, [user_key]))
}

test held_settles_after_grace() {
  // Held at t_settle; 1 hour later, still diverged (ADA at 0.5556 externally),
  // it settles at the external price: redeem 4_011_033 * 1.8 = 7_219_859,
  // (9_997_500 - 7_219_859 - 100_000) * 80% = 2_142_112.
  let held = policy(5_000_000, Held { since: t_settle })
  let late = feed(fixtures.pool_id, 1_800_000_000_000, 1_103_999_000, #"4454664199be98f47499f19f5427c9ac34dfc80287ee7b4f73c85cc7705596512f4ca3199cc8054ba91763056df03815d0363161106d522249b4922a87a8c80c")
  run_settle(held, settle_tx(held, 5_000_000, late, 2_142_112, t_settle + 4_000_000, [user_key]))
}

// ------------------------------------------------------------ underwriters

fn uw_tx(capital: Int, total: Int, reserved: Int, delta: Int, new_total: Int, minted: Int) -> Tx {
  Tx {
    ..placeholder,
    inputs: [cover_pool_input(capital, total, reserved)],
    outputs: [cover_pool_output(capital + delta, new_total, reserved)],
    mint: assets.from_asset(cover_hash, underwriter_name, minted),
  }
}

fn run_uw(action: types.CoverAction, total: Int, reserved: Int, t: Tx) -> Bool {
  cover.spend(fixtures.seed, params(), Some(CoverPool { total_shares: total, reserved, period: 0, sold: 0 }), action, ref(60), t)
}

test underwriter_deposit_shares_rounded_down() {
  // V-10: 10 ADA into 100.22 ADA of capital and 100M shares: 9_978_048.29.
  and {
    run_uw(UnderwriterDeposit { pool_out: 0 }, 100_000_000, 0, uw_tx(100_220_000, 100_000_000, 0, 10_000_000, 109_978_048, 9_978_048)),
    !run_uw(UnderwriterDeposit { pool_out: 0 }, 100_000_000, 0, uw_tx(100_220_000, 100_000_000, 0, 10_000_000, 109_978_049, 9_978_049)),
  }
}

test underwriter_first_deposit_locks_shares() {
  run_uw(UnderwriterDeposit { pool_out: 0 }, 0, 0, uw_tx(0, 0, 0, 50_000_000, 50_000_000, 49_999_000))
}

test underwriter_mint_without_deposit_rejected() {
  !run_uw(UnderwriterDeposit { pool_out: 0 }, 100_000_000, 0, uw_tx(100_000_000, 100_000_000, 0, 0, 100_000_001, 1))
}

test withdraw_reserved_capital_rejected() {
  // V-7: 95 ADA backs policies; taking 10 of 100 would leave 90.
  !run_uw(UnderwriterWithdraw { pool_out: 0 }, 100_000_000, 95_000_000, uw_tx(100_000_000, 100_000_000, 95_000_000, -10_000_000, 90_000_000, -10_000_000))
}

test withdraw_free_capital_accepted() {
  run_uw(UnderwriterWithdraw { pool_out: 0 }, 100_000_000, 95_000_000, uw_tx(100_000_000, 100_000_000, 95_000_000, -5_000_000, 95_000_000, -5_000_000))
}

// ---------------------------------------------------------------- create

fn create_tx(inputs: List<Input>) -> Tx {
  Tx {
    ..placeholder,
    inputs,
    outputs: [cover_pool_output(0, 0, 0)],
    mint: nft(pool_nft, 1),
  }
}

test create_cover_pool_accepted() {
  let seed_in = Input { output_reference: fixtures.seed, output: fixtures.user_output(assets.from_lovelace(10_000_000)) }
  cover.mint(fixtures.seed, params(), CreateCoverPool { out_ix: 0 }, cover_hash, create_tx([seed_in]))
}

test create_cover_pool_without_seed_rejected() fail {
  cover.mint(fixtures.seed, params(), CreateCoverPool { out_ix: 0 }, cover_hash, create_tx([fixtures.user_input(3)]))
}


// ------------------------------------------------------ per-term cap (D-38)

const day: Int = 86_400_000

fn capped_params() -> CoverParams {
  CoverParams { ..params(), period_ms: day }
}

/// The buy transaction with the cover pool's period and sold before and after.
fn buy_with(period_in: Int, sold_in: Int, sold_out: Int) -> (CoverDatum, Tx) {
  let t = good_buy()
  expect [pool_o, pol_o] = t.outputs
  (
    CoverPool { total_shares: 100_000_000, reserved: 0, period: period_in, sold: sold_in },
    Tx {
      ..t,
      outputs: [
        Output { ..pool_o, datum: InlineDatum(CoverPool { total_shares: 100_000_000, reserved: 5_000_000, period: t_buy / day, sold: sold_out }) },
        pol_o,
      ],
    },
  )
}

fn run_buy_from(p: CoverParams, d: CoverDatum, t: Tx) -> Bool {
  let capped = with_terms(t, CoverTerms { ..test_cover_terms, max_cover_per_period: 6_000_000 })
  cover.spend(fixtures.seed, p, Some(d), Underwrite { pool_out: 0, policy_out: 1 }, ref(60), capped)
}

test per_term_cap_first_sale_of_period_accepted() {
  let (d, t) = buy_with(t_buy / day, 0, 5_000_000)
  run_buy_from(capped_params(), d, t)
}

test per_term_cap_exceeded_rejected() {
  // 2 ADA already sold this period; 5 more would be 7 > 6.
  let (d, t) = buy_with(t_buy / day, 2_000_000, 7_000_000)
  !run_buy_from(capped_params(), d, t)
}

test per_term_cap_new_period_starts_from_zero() {
  // Last period sold out; this purchase opens a new period.
  let (d, t) = buy_with(t_buy / day - 1, 6_000_000, 5_000_000)
  run_buy_from(capped_params(), d, t)
}

test per_term_cap_sold_must_be_recorded() {
  // The same purchase, but the cover pool's datum understates what was sold.
  let (d, t) = buy_with(t_buy / day, 0, 0)
  !run_buy_from(capped_params(), d, t)
}

// ---------------------------------------------- streamed payouts (D-38)

const vest_ms: Int = 30 * 86_400_000

fn vesting_params() -> CoverParams {
  CoverParams { ..params(), vest_ms, vest_min: 1_000_000 }
}

fn vesting_output(pay: Int, owner: ByteArray, start: Int, length: Int, hash: ByteArray) -> Output {
  Output {
    address: address.from_script(hash),
    value: assets.from_lovelace(pay),
    datum: InlineDatum(
      VestingDatum {
        beneficiary: VerificationKey(owner),
        locker: VerificationKey(owner),
        vesting: [VestedAsset { policy: "", name: "", total: pay }],
        start_time: start,
        end_time: start + length,
        recovery_time: start + length + 1,
      },
    ),
    reference_script: None,
  }
}

/// The good settlement, with the payout sent to vesting: the owner gets the
/// shares (and the minimum ADA), the vesting output gets the payout.
fn vested_settle(v: Output) -> Tx {
  let t = good_settle()
  expect [pool_o, _] = t.outputs
  Tx { ..t, outputs: [pool_o, owner_output(0, True), v] }
}

fn run_vested(t: Tx) -> Bool {
  cover.spend(fixtures.seed, vesting_params(), Some(active()), SettlePolicy { pool_out: 0, owner_out: 1, feed_ix: 2 }, ref(70), t)
}

test payout_streamed_through_vesting_accepted() {
  run_vested(vested_settle(vesting_output(expected_pay, user_key, t_settle, vest_ms, vest_hash)))
}

test payout_paid_directly_when_it_must_vest_rejected() {
  // The pre-vesting settlement: the payout in the owner's output.
  !run_vested(good_settle())
}

test payout_vesting_too_short_rejected() {
  !run_vested(vested_settle(vesting_output(expected_pay, user_key, t_settle, vest_ms - 1, vest_hash)))
}

test payout_vesting_to_someone_else_rejected() {
  !run_vested(vested_settle(vesting_output(expected_pay, #"99999999999999999999999999999999999999999999999999999999", t_settle, vest_ms, vest_hash)))
}

test payout_vesting_at_another_script_rejected() {
  !run_vested(vested_settle(vesting_output(expected_pay, user_key, t_settle, vest_ms, #"5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f")))
}

test payout_vesting_short_of_payout_rejected() {
  let v = vesting_output(expected_pay, user_key, t_settle, vest_ms, vest_hash)
  !run_vested(vested_settle(Output { ..v, value: assets.from_lovelace(expected_pay - 1) }))
}

test payout_below_vest_min_paid_directly() {
  // Under the minimum, the payout goes straight to the owner, as before.
  cover.spend(
    fixtures.seed,
    CoverParams { ..vesting_params(), vest_min: expected_pay + 1 },
    Some(active()),
    SettlePolicy { pool_out: 0, owner_out: 1, feed_ix: 2 },
    ref(70),
    good_settle(),
  )
}


// -------------------------------------------- measured volatility (D-44)

fn with_vol(i: Input, vol: Int) -> Input {
  expect InlineDatum(raw) = i.output.datum
  expect o: Observation = raw
  Input { ..i, output: Output { ..i.output, datum: InlineDatum(Observation { ..o, vol_bps: vol }) } }
}

fn vol_buy(vol: Int, premium: Int) -> Tx {
  let pol = policy_with(5_000_000, Active, 9_997_500, premium)
  let t = buy_tx(pol, policy_output(pol).value, premium, nft(pname(), 1))
  Tx {
    ..t,
    reference_inputs: list.map(t.reference_inputs, fn(i) { if i.output_reference == ref(81) { with_vol(i, vol) } else { i } }),
  }
}

test premium_includes_volatility() {
  // V-8, D-44: 100 bps of measured volatility adds kv = 10 bps: 5_000 more.
  and {
    run_buy(params(), vol_buy(100, 225_000)),
    !run_buy(params(), vol_buy(100, 224_999)),
  }
}

test buy_without_observation_rejected() fail {
  // D-44: the premium needs the pool's observation.
  let t = good_buy()
  run_buy(params(), Tx { ..t, reference_inputs: list.filter(t.reference_inputs, fn(i) { i.output_reference != ref(81) }) })
}

// ------------------------------------------- staked cover capital (D-45)

const cstake_hash: ByteArray =
  #"5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"

fn staked_cover_address() -> Address {
  Address { payment_credential: Script(cover_hash), stake_credential: Some(Inline(Script(cstake_hash))) }
}

fn sweep_cover_tx(gain: Int, withdrawn: Bool, minted: Assets, d_out: CoverDatum) -> Tx {
  let input = Input { output_reference: ref(60), output: Output { ..cover_pool_output(100_000_000, 100_000_000, 5_000_000), address: staked_cover_address() } }
  let out = Output { ..cover_pool_output(100_000_000 + gain, 100_000_000, 5_000_000), address: staked_cover_address(), datum: InlineDatum(d_out) }
  Tx {
    ..placeholder,
    inputs: [input],
    outputs: [out],
    mint: minted,
    withdrawals: if withdrawn {
      [Pair(Script(cstake_hash), gain)]
    } else {
      []
    },
  }
}

fn run_sweep_cover(t: Tx) -> Bool {
  cover.spend(fixtures.seed, params(), Some(CoverPool { total_shares: 100_000_000, reserved: 5_000_000, period: 0, sold: 0 }), SweepRewards { pool_out: 0 }, ref(60), t)
}

fn same_pool() -> CoverDatum {
  CoverPool { total_shares: 100_000_000, reserved: 5_000_000, period: 0, sold: 0 }
}

test cover_sweep_accepted() {
  run_sweep_cover(sweep_cover_tx(3_000_000, True, assets.zero, same_pool()))
}

test cover_sweep_without_withdrawal_rejected() {
  // D-45: the stake script must run.
  !run_sweep_cover(sweep_cover_tx(3_000_000, False, assets.zero, same_pool()))
}

test cover_sweep_changing_shares_rejected() {
  !run_sweep_cover(sweep_cover_tx(3_000_000, True, assets.zero, CoverPool { total_shares: 90_000_000, reserved: 5_000_000, period: 0, sold: 0 }))
}

test cover_sweep_releasing_reserve_rejected() {
  !run_sweep_cover(sweep_cover_tx(3_000_000, True, assets.zero, CoverPool { total_shares: 100_000_000, reserved: 0, period: 0, sold: 0 }))
}

test cover_sweep_minting_rejected() {
  !run_sweep_cover(sweep_cover_tx(3_000_000, True, assets.from_asset(cover_hash, underwriter_name, 1), same_pool()))
}

test cover_sweep_taking_capital_rejected() {
  !run_sweep_cover(sweep_cover_tx(-1, True, assets.zero, same_pool()))
}

test cover_sweep_unstaked_pool_rejected() fail {
  let t = sweep_cover_tx(3_000_000, True, assets.zero, same_pool())
  expect [i] = t.inputs
  run_sweep_cover(Tx { ..t, inputs: [Input { ..i, output: Output { ..i.output, address: cover_address() } }] })
}

test create_staked_cover_pool_accepted() {
  let seed_in = Input { output_reference: fixtures.seed, output: fixtures.user_output(assets.from_lovelace(10_000_000)) }
  let t = create_tx([seed_in])
  expect [o] = t.outputs
  cover.mint(fixtures.seed, params(), CreateCoverPool { out_ix: 0 }, cover_hash, Tx { ..t, outputs: [Output { ..o, address: staked_cover_address() }] })
}

test create_cover_pool_staked_to_a_key_rejected() {
  // D-45: a key's stake credential would take the rewards of the capital.
  let seed_in = Input { output_reference: fixtures.seed, output: fixtures.user_output(assets.from_lovelace(10_000_000)) }
  let t = create_tx([seed_in])
  expect [o] = t.outputs
  let keyed = Address { payment_credential: Script(cover_hash), stake_credential: Some(Inline(VerificationKey(user_key))) }
  !cover.mint(fixtures.seed, params(), CreateCoverPool { out_ix: 0 }, cover_hash, Tx { ..t, outputs: [Output { ..o, address: keyed }] })
}

// ------------------------------------------------------- Pyth (D-54)

const pyth_policy: ByteArray =
  #"9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e"

const pyth_withdraw: ByteArray =
  #"8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d"

fn pyth_tx(update: ByteArray, script: ByteArray) -> Transaction {
  let state: Data = PythState { governance: Void, trusted_signers: Void, deprecated_withdraw_scripts: Void, withdraw_script: pyth_withdraw }
  let updates: Data = [update]
  Transaction {
    ..placeholder,
    reference_inputs: [
      Input {
        output_reference: ref(90),
        output: Output {
          address: address.from_script(pyth_policy),
          value: assets.from_asset(pyth_policy, "Pyth State", 1),
          datum: InlineDatum(state),
          reference_script: None,
        },
      },
    ],
    redeemers: [Pair(Withdraw(Script(script)), updates)],
  }
}

fn pyth_params() -> CoverParams {
  CoverParams { ..params(), pyth: Some(PythSource { state_policy: pyth_policy, base_feed_id: 16 }) }
}

/// ADA/USD 0.45000000, stamped 1_000_000 ms (TESTNET FIXTURE message).
const pyth_payload: ByteArray =
  #"75d3c79300ca9a3b00000000030110000000020040a5ae020000000004f8ff"

test pyth_price_read_from_the_verified_update() {
  prices(pyth_tx(pyth.message(pyth_payload), pyth_withdraw), pyth_params(), 0, 1_000_000) == (1_000_000_000_000, 2_222_222_222_222)
}

test stale_pyth_price_rejected() fail {
  prices(pyth_tx(pyth.message(pyth_payload), pyth_withdraw), pyth_params(), 0, 1_600_001) == (1_000_000_000_000, 2_222_222_222_222)
}

test pyth_update_without_pyths_own_script_rejected() fail {
  prices(pyth_tx(pyth.message(pyth_payload), pool_hash_stub), pyth_params(), 0, 1_000_000) == (1_000_000_000_000, 2_222_222_222_222)
}

const pool_hash_stub: ByteArray =
  #"0101010101010101010101010101010101010101010101010101010101010101"
