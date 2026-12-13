# BinTide design

Status: **approved by the team on 2026-12-12** (phase 1 gate). No validator code is written until this document, `INVARIANTS.md` and the open items in `DECISIONS.md` are approved.

Every external fact used here is recorded in `docs/VERIFIED.md`. Numbers that can only come from measurement (execution units, the bin cap per swap) were marked TO MEASURE in phase 1 and are now filled in from the phase 2 devnet measurements (`docs/MEASUREMENTS.md`).

## 1. What BinTide is

A Cardano liquidity pool where every price level ("bin") is its own UTxO. A bin trades at one fixed price. Liquidity providers choose the exact bins they fund and receive a share token per bin. A deposit of one asset into a bin away from the current price acts as a limit order: when the price crosses that bin, the asset converts and the provider earns the swap fee.

Tier 1 scope after the scope cut (decision D-1): one pool for one pair, ADA / tUSD, where **tUSD is a TESTNET FIXTURE** token minted by this repo. Range Cover is kept as two tested pure functions (payout and premium); its contracts and the other items are in `docs/PROPOSALS.md`. The price observation UTxO was moved back into scope by the team in phase 4 (decision D-18); its design is section 11.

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

Phase 6 (D-29) built the cover contract, cover pool and a TESTNET FIXTURE price source on these functions: see §13. Pyth is not integrated (D-28).

## 8. Credentials (who controls the stake credential)

The pool-state UTxO has **no stake credential**; pool creation requires it. Every continuing output must have **exactly the same address** as the input it continues. Tier 1 used no staking, and new bins used the pool-state address. Since D-40 (section 16) a bin's address comes from `pool_spend`'s parameters: for a staked pool, the pool-state payment credential with the pool's `stake` script as stake credential; for an unstaked pool, the pool-state address as before. So nobody can choose or redirect a bin's stake credential, including the pool creator. Tests: `stake_credential_cannot_be_redirected` (INVARIANTS P-9), the `staked_pool_bin_*` tests (P-10).

## 9. Concurrency and stale state

Every swap spends the pool-state UTxO, so **swaps on one pool are serialised**: at most one per block lands, and a second swap built against the same state fails (decision D-3). Deposits and withdrawals do not spend the pool-state UTxO and only contend for the bin they touch. The SDK rechecks every UTxO a quote depends on before submission and rebuilds against the current state when one has been spent. The test for this is two competing swaps on the devnet.

## 10. Exposure and known limits

- ADA price exposure: the demo pool's base asset is ADA, so a provider's value in tUSD terms moves with the ADA price. The UI states this.
- Pre-release dependencies: contracts-library-aiken v0.1.0 and `@contracts-library/meshjs` 0.2.0 are marked Beta by their authors.
- Serialised swaps (section 9) limit throughput to one swap per block per pool.
- Nothing here has been audited. The cover maths is a model.

## 11. Price observation (phase 4, decisions D-18 to D-22)

**Status: approved by the team on 2026-12-12.** A pool-health signal for this pool only. It is not a universal oracle, and no contract in this repository may use it as the sole price for a payout.

### 11.1 The observation UTxO (one per pool)

At the address of a new validator, `observation`, holding its NFT `#"4f"` ("O") and this datum:

| Field | Meaning |
|---|---|
| `pool_id` | the pool it observes |
| `last_update` | POSIX ms of the last update: the lower bound of that update's validity interval |
| `last_price` | the pool's price at that update, as `price_num` (scale 10^12): the ladder price of the pool's `active_index` |
| `cumulative` | the sum of `last_price * elapsed ms` over every update since creation; a time-weighted average over any two updates is `(cumulative_b - cumulative_a) / (time_b - time_a)` |
| `ask_near`, `ask_far` | base reserves in the bins from `active_index` up to `active_index + k_near` (and `+ k_far`): base a buyer can get within about 1% (and 5%) above the price |
| `bid_near`, `bid_far` | quote reserves in the bins from `active_index - k_near` (and `- k_far`) up to `active_index`: quote a seller can get within about 1% (and 5%) below the price |

### 11.2 The validator

`observation(pool_id, seed, k_near, k_far, max_window_ms)`, one Aiken multi-validator with two handlers:

- **mint (create, once):** spends `seed`, mints exactly one NFT, and puts it in one output at its own address, with no stake credential and a datum checked as an update from nothing: `cumulative = 0`, and `last_update`, `last_price` and the depths checked as below.
- **spend (update, by anyone):** the only redeemer is `Update { out_ix }`. The continuing output keeps the address and value (NFT and ADA), and its datum must equal exactly what the rules compute:
  1. **Validity interval (O-2):** both bounds finite, and `upper - lower <= max_window_ms`. `now` is the lower bound, and `now > last_update` (time only moves forward).
  2. **Cumulative (O-1):** `cumulative' = cumulative + last_price * (now - last_update)`, `last_update' = now`.
  3. **Price (O-3):** `last_price' = ladder.price(base_price_num, step_bps, active_index)`, from the pool state, found by the pool NFT among the reference inputs.
  4. **Depth (O-4):** for every index in `[active - k_far, active + k_far]` whose bit is set in the pool's `bins` bitmap, exactly that bin must be among the reference inputs, found by this pool's beacon. A missing bin rejects the update; a bin of another pool carries another pool's beacon and cannot stand in for one. The four depths are the sums of reserves read from the bins' values, never their datums.
- **No admin, no pause:** nobody can change the parameters, move the UTxO elsewhere or delete it, and Settings does not gate it. It only reads the pool.

### 11.3 What the time-weighted price means, and its limits

The cumulative value integrates the **sampled** price: between two updates it assumes the price recorded at the first one. Swaps do not update the observation (they would all contend for it; decision D-19), so the average is only as fine as the updates are frequent. Anyone can update it for the transaction fee: about 0.48 to 1.03 ADA as measured (§11.5). The UI shows the time of the last update and flags it as stale after a set age.

Manipulation: moving `active_index` costs a real swap at the bins' fixed prices plus the fee, and the change is weighted by how long it lasts until the next update, which anyone can make right after.

### 11.4 Parameters for the demo pool (decision D-20)

`k_near = 2` and `k_far = 10` bins. With `step_bps = 50` these reach +1.0025% and -0.99% (2 bins), and +5.11% and -4.87% (10 bins), from the active bin's price; the UI states these exact figures, not a round 1% and 5%. `max_window_ms = 300000` (5 minutes; decision D-21).

### 11.5 Transactions

| Transaction | Spends | Mints | Reference inputs | Creates |
|---|---|---|---|---|
| Create observation | the seed | the observation NFT | pool state, bins within `k_far` | the observation UTxO |
| Update | the observation UTxO | | pool state, bins within `k_far` | the observation UTxO with the new datum |

At most `2 * k_far + 1 = 21` bins are referenced. Measured on the devnet (`MEASUREMENTS.md`): an update referencing all 21 costs 8,324,102 memory, 2,496,684,312 steps, 4,733 bytes and a fee of 1,028,609 lovelace; one referencing 4 bins costs 477,482 lovelace.

## 12. SDK and HTTP API (phase 5, decisions D-23 to D-27)

### 12.1 The public actions

`BinTide` in `off-chain/src/bintide/sdk.ts`, exported from the package entry `bintide-off-chain`. Everything else in the package is internal to other apps.

| Action | SDK | HTTP |
|---|---|---|
| 1. Discover pools for a pair | `discoverPools(pair?)` | `GET /pools` |
| 2. Quote a swap, a deposit or a limit order | `quoteSwap` (exact-in or exact-out), `quoteDeposit`, `quoteLimitOrder` | `GET /quote` |
| 3. Build a transaction from a quote | `buildSwap`, `buildDeposit`, `buildLimitOrder`, `buildAddBin`, `buildWithdraw` | `POST /build/swap`, `/build/deposit`, `/build/limit` |
| 4. Look up a position | `getPosition(id)`, `getPositions(owner)`, `simulatePosition` | `GET /positions/{owner}` |
| 5. Buy cover | `quoteCover(positionId, termMs, cap, options?)`, `buildCoveredPosition(quote)`, `getCoverPool(pair)`; the position view lists its cover | `GET /cover/quote`, `POST /build/cover`, `GET /cover/pool/{pair}` |
| Depth and price signals | `getPoolDepth(pair, size?)`, `getPrice(pair)` | `GET /depth/{pair}`, `GET /price/{pair}` |

Every build returns an unsigned transaction. A build's payer is a wallet or a plain address; the HTTP API takes an address and returns the transaction's CBOR for the client's wallet to sign. The server holds no keys.

### 12.2 Quotes

A swap quote carries: amounts in and out, the fee, `minReceived` and `maxPaid`, the number of bins used and each leg, the new price, the UTxOs it depends on (pool state, then each bin), its validity window, and when it cannot be filled in full, `fillable: false` with a plain `failure` reason. Exact-out walks the bins in the same order as exact-in and drains each before the next, so only the last leg is partial; each leg pays `minInFor`, the same inequality the validator checks.

### 12.3 Stale state (D-27)

`buildSwap` rechecks that every UTxO a quote depends on is still at the pool address, and throws `StaleQuoteError` if one is gone. `executeSwap` builds, signs, rechecks just before submission, and submits; when the quote is stale or the ledger rejects the transaction because its inputs are spent, it quotes again and rebuilds, provided the new quote still meets the original's `minReceived` and `maxPaid`. With `allowPartial`, a rebuild may fill less than the full amount but never below `minReceived`. Devnet test: `e2e_competing_swaps_rebuild`.

### 12.4 Positions (D-26)

A position is one pool's share tokens at one address, id `<pool id>:<owner>`. The view lists each bin held with its shares and the reserves they redeem, the redemption value at the active price, whether it is in range, the observation's age, and each warning on its own line (out of range, stale observation, missing entry). There is no single safety score.

### 12.5 Demo client (D-25)

`off-chain/demo-client/market.ts`, a prediction market: a pool of a YES token (TESTNET FIXTURE) against tUSD (TESTNET FIXTURE), where each bin's price is a probability level. It discovers its market, reads the odds, quotes and builds trades, quotes a limit order backing YES, and looks up a market maker's position, importing only `bintide-off-chain`.

## 13. Range Cover: on-chain parametric cover (phase 6, decisions D-28 to D-33)

**Status: approved by the team on 2026-12-12, including shipping with the TESTNET FIXTURE price feed (D-28).** On-chain parametric cover pays from a formula the contract computes. It is not insurance, it is not audited, and nothing here is called safe.

### 13.1 Price source (D-28)

One interface, `PriceSource`: the price of the pool's base and quote assets in **lovelace per unit, scaled by 10^12**, with a timestamp (POSIX ms), for one pair.

Pyth on Cardano is still UNVERIFIED (`VERIFIED.md`), and a local devnet has no Pyth state, so tier 1 ships a **TESTNET FIXTURE signed feed**: a UTxO with an inline datum `{ pair_id, base_price, quote_price, timestamp, signature }`, where `signature` is an Ed25519 signature by the feed key (a cover-pool parameter) over the bytes `pair_id ++ be16(base_price) ++ be16(quote_price) ++ be8(timestamp)`. The cover contracts read it as a reference input through one function, `price_source.read`; replacing it with Pyth changes that function only. The feed is labelled TESTNET FIXTURE in code, README and UI.

Checks, in the cover contracts (not in the feed):

- **Signature:** verified with the feed key.
- **Pair:** `pair_id` must equal the pool's id, so a price for another pair is rejected.
- **Freshness:** `timestamp >= lower bound of the validity interval - max_price_age_ms`, and the interval must be bounded and at most `max_window_ms` wide. A fresh signature on an old price is rejected.

### 13.2 The cover pool (one per BinTide pool)

A UTxO at the `cover_pool` validator holding the pool NFT `#"43"` ("C") and all underwriter capital, in ADA. Datum: `{ total_shares, reserved, term_cover }`, where `reserved` is the sum of the caps of active policies. Parameters: `pool_id`, the feed key, `max_price_age_ms`, `max_window_ms`, `max_total_cover` (cap on `reserved`), the observation script hash, the premium constants, `divergence_bps`, `depth_floor`, `grace_ms`.

| Action | Rule |
|---|---|
| Deposit (anyone) | Adds ADA; mints underwriter shares `#"55"` ("U") `= floor(amount * total_shares / capital)` (first deposit: `amount`, with 1,000 locked as in the bins). |
| Withdraw (share holder) | Burns shares for `floor(shares * capital / total_shares)`; refused if `capital after < reserved` (capital backing active policies cannot leave). |
| Underwrite (with a policy purchase) | Adds the premium, `reserved += cap`; refused if `reserved > max_total_cover` or `reserved > capital`. |
| Settle (with a policy settlement) | Pays the payout to the policy's owner, `reserved -= cap`. The cover pool cannot refuse it: no underwriter or admin key is checked, and Settings' pause does not apply. |

### 13.3 The policy (one UTxO per policy)

At the `cover_policy` validator, holding the policy NFT and the covered share tokens, which are locked there for the policy's life. Datum:

| Field | Meaning |
|---|---|
| `owner` | payment key hash that receives the shares and the payout |
| `positions` | the covered bins: `[(index, shares)]` |
| `entry_base`, `entry_quote` | the amounts the position started from (hold value) |
| `cap`, `cover_bps`, `deductible` | in lovelace and basis points |
| `term_end` | POSIX ms |
| `premium`, `rule_version` | paid premium; the pricing rule's version (1) |
| `state` | `Active` or `Held { since }` |

**Buy.** The policy's `entry_base` and `entry_quote` must equal what the locked shares redeem at purchase, computed on chain from the referenced pool state and bins (V-11), so the hold value cannot be inflated. The owner locks the shares in a new policy UTxO, mints one policy NFT (name: the hash of the spent cover-pool UTxO's reference, so it is unique), and pays `premium >= premium(...)` (§7, D-11) into the cover pool through Underwrite. The premium's inputs come from the chain: width and distance from the positions and the pool's active index, utilisation from the cover pool, term from the validity interval.

**Settle (close).** The owner at any time, or anyone after `term_end` (D-30). The transaction references the pool state, every covered bin, the price feed and the observation. It computes:

- `redeem_base`, `redeem_quote`: what the locked shares redeem now, from the bins' values (`withdrawAmounts`);
- `hold_value = entry_base * P_base + entry_quote * P_quote` and `redeem_value` the same for the redemption, in lovelace;
- `payout = min(cap, cover_bps * max(0, hold_value - redeem_value - deductible) / 10000)` (§7).

Then, unless the divergence rule holds it: the payout goes to `owner`, the shares return to `owner`, the policy NFT is burnt (a policy cannot be settled twice), and the cover pool runs Settle.

**Divergence (Held).** If the external price `P_base / P_quote` and the observation's `last_price` differ by more than `divergence_bps`, or the observation's depth `ask_far + bid_far` (in base value) is below `depth_floor`, Settle instead moves the policy to `Held { since: now }`, with no payout and the shares still locked. A held policy settles normally once the condition clears, or after `grace_ms` with the current external price whatever the condition. No person can veto either.

### 13.4 Transactions

| Transaction | Spends | Mints | Reference inputs |
|---|---|---|---|
| Deposit / withdraw capital | cover pool | underwriter shares (+ / -) | |
| Buy cover | cover pool, the owner's share tokens | policy NFT | pool state, price feed |
| Settle | policy, cover pool | burns the policy NFT | pool state, covered bins, price feed, observation |
| Hold | policy | | pool state, covered bins, price feed, observation |
| Publish price (TESTNET FIXTURE) | the previous feed UTxO, if any | | |

### 13.5 As built (phase 6; differences from the approved text above, logged as D-34)

- **One validator, `cover`, not two.** The cover pool and every policy sit at one script address and are told apart by datum (`CoverPool` or `Policy`). Its mint handler mints the cover-pool NFT once (seed), and underwriter shares and policy NFTs only in a transaction that spends the cover pool, whose spend path fixes exactly what is minted. The rules in §13.2 and §13.3 are unchanged.
- **No `term_cover` field.** Total cover is capped per cover pool, which is per pair (`reserved <= max_total_cover`), not per term. A per-term cap is not built.
- **The capacity check counts the premium just paid:** `reserved <= capital + premium`.
- **Hold is its own action.** A Settle that the divergence rule blocks fails; a separate Hold transaction (owner before the term, anyone after) moves the policy to `Held { since }`. A held policy settles once the condition clears or after `grace_ms`.
- **Buy references no price feed**: the premium's inputs (width, distance, utilisation, term) need none. It references the pool state and the covered bins, from which the entry is computed (V-11).
- **Depth is valued in lovelace** at the feed prices: `ask_far` in base plus `bid_far` in quote.
- **Known limit:** the contract does not check the observation's age; the divergence rule reads its `last_price` as it is. The observation is updated permissionlessly, so a settler can update it first, and the SDK shows its age. A freshness bound on the observation is proposed in `PROPOSALS.md`.
- **Policy NFT name:** `"50" ++ blake2b_224(tx id ++ be16(output index))` of the spent cover-pool UTxO.
- **Script size:** 7,414 bytes, attached in full to each cover transaction (no reference script yet).

## 14. Frontend and risk view (phase 7, decisions D-35, D-36)

`just frontend` starts one server: the HTTP API and the pages in `off-chain/web/`, at http://localhost:8787, for the chain in `.env` and the pools in `off-chain/pools.json` (written by `just deploy`). A CIP-30 browser wallet on a test network signs; the server builds unsigned transactions and holds no keys.

| Screen | What it shows | API |
|---|---|---|
| Pool depth | The pool's active price, its time-weighted observation (age, stale flag, depth at the near and far ranges) and the TESTNET FIXTURE external price, as three separate signals with their divergence; liquidity per bin | `/price/{pair}`, `/depth/{pair}` |
| Swap | Quote (amounts, fee, minimum received, bins used, legs, price after, validity) and sign | `/quote`, `/build/swap`, `/submit` |
| Deposit and limit order | Shares minted, role of the bin; a limit order creates its bin first when needed | `/quote`, `/build/deposit`, `/build/limit` |
| Position and cover | Bins, shares and redemption, in-range flag, hold comparison, each warning listed separately, stress scenarios at -30% to +30%, cover status (active or held, cap, expiry) with settle and hold, and buying cover from a quote | `/positions/{owner}`, `/simulate`, `/cover/quote`, `/build/cover`, `/build/settle`, `/build/hold` |
| Cover pool | Underwriter capital, liabilities, utilisation (flagged at 80%), capacity, what can be withdrawn | `/cover/pool/{pair}` |

A banner on every screen names the TESTNET FIXTUREs (tUSD, tYES, the price feed), calls Range Cover on-chain parametric cover and says it is not insurance and not audited; fixture assets carry a badge wherever their amounts appear.

## 15. Protocol fee (decision D-39)

- Settings' single value becomes `ProtocolSettings { params: Params { pause_protocol, protocol_fee_bps, fee_to } }`, still the `Constr(0, [_])` shape the library's typed Settings validator accepts. A change goes through Settings' propose and apply, with its delay.
- The `swap` script requires outputs to `fee_to` (payment credential) holding at least `ceil(paid_in * rate / 10000)` of the swap's input asset, `rate` capped at 100 bps on chain whatever Settings says (S-9). The bins' own fee is unchanged and stays in the bins.
- Cost to the trader: the protocol fee, plus the minimum ADA of the fee output (about 1 ADA for an ADA fee, which is paid in full to the treasury; about 1.2 ADA carried with a token fee). This makes very small swaps expensive; with a rate of 0 there is no output.
- Demo: 5 bps to the deploying key.

## 16. Staking the bins' ADA (decision D-40)

- A pool may stake: `pool_spend` gets `stake_hash: Option<ByteArray>`, and the pool's `stake(pool_id, operator)` script is the stake credential of every bin (P-10). The pool state stays unstaked (P-9 unchanged).
- `operator` (a key) chooses the stake pool and the vote delegation; anyone may register the credential; no certificate moves ADA (K-5).
- Rewards are withdrawn only into the bins: every bin at or above the active bin (the bins that can hold ADA), each at least its ADA share, the whole reward (K-1 to K-4); the bins' shares are worth more, so the LPs of those bins get the rewards. Anyone may sweep.
- Limits: only an ADA-base pool sweeps (the tYES/tUSD pool does not stake). Every existing bin at or above the price must be in the sweep, so a very large number of bins there could push it past the transaction limits, and rewards would wait in the reward account (open in SECURITY). Rewards accrue per epoch to the stake at the epoch boundary, not per bin over time: an LP who deposits just before a sweep shares in rewards earned before. Script credentials need no DRep delegation to withdraw under Conway (UNVERIFIED in this repo; the operator can delegate the vote if a network requires it).
- Demo: the ADA/tUSD pool stakes; `STAKE_POOL_ID` in `.env.local` chooses the preprod stake pool at deploy.

## 17. The protocol treasury and its DAO (decision D-42)

- Settings' `fee_to` is the `treasury` script (enterprise address), so the protocol fee of every swap lands there (S-9 compares payment credentials).
- The contracts library's DAO governs it: its stake, proposal and vote validators, precompiled in `@contracts-library/meshjs` and parameterised by the governance token (tGOV, a TESTNET FIXTURE minted by the deploy) and the DAO's own Settings instance, whose value holds the thresholds, stage lengths and validator hashes.
- `treasury` lets a UTxO move only in a transaction that closes exactly one poll with a winner that runs (T-1). Each payout proposal has two options: `treasury_keep` (the treasury stays, T-3) and `treasury_payout(to, lovelace)` (pay `to` that much ADA, return everything else, T-2). The payout runs in the transaction that closes the poll; anyone may build it.
- Effects run as withdraw-0, so their reward accounts are registered: "keep" at DAO launch, each payout when it is proposed (the proposer pays the 2 ADA deposit, which stays locked: no deregistration, T-4).
- Demo thresholds: 100 tGOV to propose and accept, 500 tGOV of votes to execute; stages of 10 minutes each on preprod (90 to 150 seconds in the devnet test). The DAO's Settings can be changed by the deploying key, through Settings' delay.
- Limits: a vote approves a script hash. The two treasury effects are recognised by recomputing their hashes from the claimed terms (`BinTideDao.proposalView`); a proposal listing any other script is flagged UNRECOGNISED and the treasury client will not vote for it, but the chain does not stop holders from voting for it. Payouts are in ADA only; tokens in the treasury stay until a later effect is written for them. A creator's position cannot vote on its own proposal (the library's lock), so the demo uses a second position.
