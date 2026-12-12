# BinTide design

Status: **approved by the team on 2026-12-12** (phase 1 gate). No validator code is written until this document, `INVARIANTS.md` and the open items in `DECISIONS.md` are approved.

Every external fact used here is recorded in `docs/VERIFIED.md`. Numbers that can only come from measurement (execution units, the bin cap per swap) were marked TO MEASURE in phase 1 and are now filled in from the phase 2 devnet measurements (`docs/MEASUREMENTS.md`).

## 1. What BinTide is

A Cardano liquidity pool where every price level ("bin") is its own UTxO. A bin trades at one fixed price. Liquidity providers choose the exact bins they fund and receive a share token per bin. A deposit of one asset into a bin away from the current price acts as a limit order: when the price crosses that bin, the asset converts and the provider earns the swap fee.

Tier 1 scope after the scope cut (decision D-1): one pool for one pair, ADA / tUSD, where **tUSD is a TESTNET FIXTURE** token minted by this repo. Range Cover is kept as two tested pure functions (payout and premium); its contracts, the price observation UTxO and the other items are in `docs/PROPOSALS.md`.

## 2. Units and notation

- **Base asset** `X` and **quote asset** `Y`. In the demo pool, `X` = ADA (lovelace) and `Y` = tUSD (TESTNET FIXTURE).
- **Price** of a bin is quote units per base unit, stored as a fraction `num / PRICE_SCALE` with `PRICE_SCALE = 1_000_000_000_000` (10^12), the single named fixed-point scale. Integer arithmetic only.
- **Value** of a bin at its own price, in scaled quote units: `V = x * num + y * PRICE_SCALE`, where `x` and `y` are the bin's base and quote reserves. Multiplying instead of dividing keeps every check exact.
- `bps` means basis points, 1/10,000.

## 3. On-chain components

Three Aiken validators. Each is small enough to review on its own; the invariants each one enforces are listed in `INVARIANTS.md` with the test that will prove them.

| Validator | Kind | Parameters | Purpose |
|---|---|---|---|
| `pool_policy` | minting policy | `seed: OutputReference` | One-shot: mints the pool NFT once. Mints a bin's beacon when the bin is created. Allows share tokens to be minted or burned only when the matching bin is spent. Its policy id is the **pool id**. |
| `pool_spend` | spending validator | `pool_id`, `swap_hash`, `settings_policy`, `settings_name` | Guards the pool-state UTxO and every bin UTxO (one script address for both). Bin creation (on the pool-state side), deposits and withdrawals are validated here. Swaps are delegated to the `swap` script. |
| `swap` | withdraw-0 stake validator | `pool_id`, `settings_policy`, `settings_name` | Validates a whole swap once, however many bins it touches. Accepts its own stake registration only (library `withdraw_zero.accept_registration`). |

Parameter order breaks the dependency cycle: `pool_policy(seed)` gives `pool_id`; `swap(pool_id, …)` gives `swap_hash`; `pool_spend(pool_id, swap_hash, …)` gives the script address. `pool_policy` never needs the address: when a bin is created it requires the bin's output address to equal the address of the pool-state UTxO, which it finds by the pool NFT.

### 3.1 ContractsLibrary use

All three uses are from `input-output-hk/contracts-library-aiken` v0.1.0, pinned by the scaffold:

1. **Settings** (`contracts_library/settings`, read through the scaffold's `protocol_settings.read`): a `pause_protocol` flag read as a reference input. While it is `True`, swaps, deposits and bin creation are refused. **Withdrawals never read Settings**, so no admin action can lock liquidity providers' funds (decision D-7). The Settings UTxO's own change rule (propose, then apply after `apply_delay`) means a pause is visible on-chain before it takes effect.
2. **Authorization** (`contracts_library/authorization.is_authorized`): `pool_spend` accepts a `Swap` spend only if `Script(swap_hash)` is satisfied, which for a script credential means the `swap` script ran as a withdraw-0 in the same transaction.
3. **Withdraw-0** (`contracts_library/withdraw_zero.accept_registration`): the `swap` script's `publish` handler. It accepts its own registration and refuses deregistration, so no one can deregister it and make every swap fail.

## 4. UTxOs

### 4.1 Pool-state UTxO (one per pool)

- Address: `pool_spend` script payment credential, **no stake credential** (section 8).
- Value: the pool NFT (`pool_id`, asset name `#"00"`) plus min-ADA.
- Datum `PoolState`:

| Field | Meaning |
|---|---|
| `base`, `quote` | the two assets (policy id + asset name; ADA is the empty pair) |
| `base_price_num` | price of bin 0 as `num / PRICE_SCALE` |
| `step_bps` | geometric step between neighbouring bins, in bps |
| `fee_bps` | swap fee taken from the input, in bps |
| `min_index`, `max_index` | the ladder range in which bins may exist |
| `min_first_deposit` | the smallest first deposit into a bin, in scaled value units |
| `locked_shares` | shares locked forever by each bin's first deposit |
| `max_bins_per_swap` | fixed at pool creation; 20 in the demo pools, from the phase 2 measurement (decision D-17) |
| `bin_rent` | lovelace each bin keeps for min-UTxO; not liquidity, never counted as reserve |
| `active_index` | the bin the current price sits in |
| `bins` | a bitmap with one bit per ladder index in `[min_index, max_index]`: bit set means that bin exists |
| `prev_input` | `Option<OutputReference>`: the input this UTxO continues (section 6.4) |

Every field except `active_index`, `bins` and `prev_input` is fixed at creation and can never change. A bit in `bins` can be set (bin creation) but never cleared.

### 4.2 Bin UTxO (one per price level)

- Address: the same as the pool-state UTxO.
- Value: exactly one beacon (`pool_id`, asset name `#"01" ++ index16`) plus its reserves plus `bin_rent` lovelace. No other tokens of `pool_id`.
- Datum `Bin`:

| Field | Meaning |
|---|---|
| `index` | the bin's position on the ladder |
| `price_num` | `ladder(index)`, checked once when the bin is created and never changed after |
| `total_shares` | outstanding share tokens plus the locked first-deposit shares |
| `prev_input` | as above |

- **Reserves come from the value, never from the datum.** `x` = base in the value (minus `bin_rent` when base is ADA); `y` = quote in the value. The datum holds no reserve numbers to disagree with.
- `index16` is `index - min_index` as a 2-byte big-endian integer, so every bin of a pool is found by querying the one policy id `pool_id`, and a bin's beacon and share token are known from its index.

### 4.3 Share tokens

- One token per bin: `pool_id`, asset name `#"02" ++ index16`. Fungible within the bin.
- Held in the provider's own wallet, so a position is simply the set of share tokens an address holds.

## 5. Price ladder

`ladder(i)` for `i >= 0` is `floor(base_price_num * (10000 + step_bps)^i / 10000^i)`; for `i < 0` it is `floor(base_price_num * 10000^|i| / (10000 + step_bps)^|i|)`. The SDK computes the same function with BigInt.

**Where it is checked (decision D-4).** The prompt asks to choose between computing a bin's price from its index in every validation and checking it against a neighbouring bin. This design proposes a third option: compute `ladder(index)` **once**, in `pool_policy` when the bin is created and its beacon minted, and require every later continuing output to carry the same `price_num`. Swaps and deposits then read the price from a datum that only the policy could have written, through a beacon only the policy could have minted. Measured in phase 2: creating the bin at index 200 or -200 costs 514,000 to 569,000 memory units and 185 to 206 million steps for the whole transaction (under 4% of the devnet memory limit), so the range `[-200, 200]` stays (`docs/MEASUREMENTS.md`).

## 6. Transactions

### 6.1 Create pool

Spends `seed`; mints exactly one pool NFT; creates the pool-state UTxO with a valid `PoolState` (positive price and step, `fee_bps < 10000`, `min_index <= active_index <= max_index`, `prev_input = None`). The output address must be a script payment credential with no stake credential.

### 6.2 Create bin (permissionless)

Spends the pool-state UTxO (redeemer `CreateBin { index }`), mints exactly one beacon for `index` in `[min_index, max_index]`, and creates the bin at the pool-state address with `price_num = ladder(index)`, `total_shares = 0`, `prev_input = None`, value = beacon + `bin_rent` lovelace. The bit for `index` must be clear in the input's `bins` and set in the output's, with every other field unchanged. So **each ladder index can have at most one bin, ever**, enforced on-chain (decision D-15). Refused while paused. Bin creation is rare, so spending the pool-state UTxO here costs little.

### 6.3 Swap

One swap moves the price in one direction:

- **BuyBase**: the taker pays quote, takes base, and the price moves up. Bins `a, a+1, …, b` are consumed in order, starting at `a = active_index`.
- **SellBase**: the taker pays base, takes quote, and the price moves down. Bins `a, a-1, …, b`.

The transaction spends the pool-state UTxO and the bins (each `pool_spend` run checks only that `swap` ran) and withdraws 0 from the `swap` script, which checks:

1. Not paused (Settings reference input).
2. The bins spent are exactly the **existing** bins (bit set in `bins`) from `a` to `b` in the swap's direction, none missing, all of this pool, at most `max_bins_per_swap` of them. Indices whose bit is clear have no bin and are stepped over.
3. Every bin except the last ends with zero reserve of the asset being taken. **No bin with liquidity at a better price is skipped.**
4. Per bin, with `d_in` the amount added and `d_out` the amount removed:
   - fee `f = ceil(d_in * fee_bps / 10000)`;
   - BuyBase: `d_out * price_num <= (d_in - f) * PRICE_SCALE`;
   - SellBase: `d_out * PRICE_SCALE <= (d_in - f) * price_num`.

   Rounding always favours the pool; the fee stays in the bin's reserves and so accrues to its shares.
5. Each bin's continuing output: same address, same single beacon, no other tokens of `pool_id`, datum equal except `prev_input = Some(own input reference)`, and no asset changes other than base and quote.
6. The pool-state continuing output: same address and value, datum equal except `active_index = b` and `prev_input`.

"Exact input with a minimum output" and "exact output with a maximum input" are quote modes in the SDK. The pool only needs to be paid fairly. The taker's protection is that they sign the exact transaction: if any bin changed first, its UTxO is gone and the transaction is invalid (section 9).

**Gaps.** The `bins` bitmap proves which indices have no bin, so a swap steps over them. The bitmap operations (Plutus V3 bitwise builtins, through Aiken) are **TO VERIFY (phase 2)** against the installed stdlib before use.

### 6.4 Double-satisfaction guard

From the contracts-library order-book exploration (`docs/order-book-distributed-swaps/exploration.md`, lines 40-49, verified in `VERIFIED.md`): every continuing output records `prev_input = Some(input_ref)` of the UTxO it continues. Output references are unique, so one output can never settle two inputs. Each bin output also carries exactly one beacon of this pool, so two bins cannot share an output either. The redeemer names each input's output index, so matching is by index, not by search.

### 6.5 Deposit (provider adds liquidity to one bin)

Spends one bin with redeemer `Deposit { out_ix }`, reads the pool-state UTxO as a reference input, and mints share tokens. Checks:

- Not paused.
- Side rule (decision D-2): if `index > active_index`, only base may be added; if `index < active_index`, only quote; if equal, either or both. A one-sided deposit away from the active bin is a **limit order**.
- `dV = dx * price_num + dy * PRICE_SCALE > 0`.
- If `total_shares = 0` (first deposit): `dV >= min_first_deposit`; `s = floor(dV / PRICE_SCALE)`; `s - locked_shares > 0` tokens are minted; `total_shares` becomes `s`. The `locked_shares` exist only in `total_shares` and are never minted, so they can never be withdrawn.
- Otherwise `s = floor(total_shares * dV / V)`, with `V > 0` checked first, `s > 0`, and exactly `s` tokens minted.
- Continuing output as in 6.3, step 5, with `total_shares` increased by exactly the amount minted.

### 6.6 Withdraw (always allowed)

Spends one bin with `Withdraw { out_ix }` and burns `s` share tokens. The provider takes at most `floor(x * s / total_shares)` base and `floor(y * s / total_shares)` quote, and `total_shares` drops by exactly `s`. **Settings are not read**, so a pause cannot block a withdrawal.

## 7. Range Cover in tier 1 (pure functions only)

Two pure, integer-only functions in an Aiken library module, mirrored in the SDK, with the unit tests the prompt lists:

- `payout(hold_value, redeem_value, deductible, cover_pct_bps, cap) = min(cap, cover_pct_bps * max(0, hold_value - redeem_value - deductible) / 10000)`, rounded down. Fees are inside `redeem_value`, so they reduce the shortfall.
- `premium(range_width, term, distance, utilisation)`: an explicit integer **model**, not an actuarial rate. Its exact formula is proposed in decision D-11.

No cover contract, cover pool, price source or Pyth integration is built in tier 1 (`PROPOSALS.md`). The UI must not suggest otherwise.

## 8. Credentials (who controls the stake credential)

The pool-state and bin UTxOs have **no stake credential**. Pool creation requires it; every continuing output must have **exactly the same address** as the input it continues; new bins must use the pool-state address. So nobody can redirect a bin's stake credential, including the pool creator. Tier 1 uses no staking. Test: `stake_credential_cannot_be_redirected` (INVARIANTS P-9).

## 9. Concurrency and stale state

Every swap spends the pool-state UTxO, so **swaps on one pool are serialised**: at most one per block lands, and a second swap built against the same state fails (decision D-3). Deposits and withdrawals do not spend the pool-state UTxO and only contend for the bin they touch. The SDK rechecks every UTxO a quote depends on before submission and rebuilds against the current state when one has been spent. The test for this is two competing swaps on the devnet.

## 10. Exposure and known limits

- ADA price exposure: the demo pool's base asset is ADA, so a provider's value in tUSD terms moves with the ADA price. The UI states this.
- Pre-release dependencies: contracts-library-aiken v0.1.0 and `@contracts-library/meshjs` 0.2.0 are marked Beta by their authors.
- Serialised swaps (section 9) limit throughput to one swap per block per pool.
- Nothing here has been audited. The cover maths is a model.
