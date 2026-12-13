# BinTide bin pool: specification

A summary for reviewers. The full design, with every rule and its reason, is [`docs/DESIGN.md`](../docs/DESIGN.md); the checklist of invariants, each with the validator that enforces it and the test that proves it, is [`docs/INVARIANTS.md`](../docs/INVARIANTS.md). If this page and those disagree, they win and this page is wrong.

## Actors

- **Liquidity provider**: deposits into chosen bins and receives that bin's share tokens. A one-sided deposit away from the price is a limit order.
- **Trader**: swaps against the bins, paying each bin's fixed price plus the fee.
- **Pool creator**: spends a seed UTxO to create a pool and fixes its configuration for good.
- **Settings authority**: the key that controls the contracts-library Settings instance; it can pause swaps, deposits and new bins, never withdrawals.
- **Anyone**: can add a bin at an unused ladder index, paying its rent.
- **Underwriter**: deposits ADA into a pool's cover pool for underwriter shares, and takes it out when it does not back active policies.
- **Cover buyer**: locks a position's share tokens in a Range Cover policy (on-chain parametric cover, not insurance) and pays the premium.
- **Feed key (TESTNET FIXTURE)**: signs the external prices cover settles at.
- **Stake operator** (D-40): the key that chooses the stake pool (and vote delegation) of a staked pool's bins; it cannot move their ADA.
- **tGOV holders** (D-42): lock the governance token (TESTNET FIXTURE) in the library DAO and vote on paying from the protocol-fee treasury.

## Assets

All minted by `pool_policy(seed)`, whose policy id is the pool id:

| Asset name | What it is |
|---|---|
| `#"00"` | the pool NFT, held by the pool-state UTxO |
| `#"01" ++ be16(index + 32768)` | the beacon of the bin at `index`, held by that bin's UTxO |
| `#"02" ++ be16(index + 32768)` | share tokens of the bin at `index` |

The demo pair's quote token, tUSD, the prediction tokens and the governance token tGOV are **TESTNET FIXTURES** minted by this repository.

Range Cover's assets are minted by `cover(seed, params)`: `#"43"` the cover-pool NFT, `#"55"` underwriter shares, and `#"50" ++ blake2b_224(tx id ++ be16(index))` one NFT per policy.

## Validators

| Validator | Parameters | Role |
|---|---|---|
| `pool_policy` (mint) | `seed` | mints the pool NFT once, a beacon per new bin, and share tokens alongside a deposit or withdrawal of their bin |
| `pool_spend` (spend) | `pool_id`, `swap_hash`, Settings policy and name, `stake_hash: Option` (D-40) | guards the pool state and every bin: `AddBin` (at the bin address its parameters fix), `Deposit`, `Withdraw`, `Swap` (which only checks that the `swap` script ran) and `Sweep` (only adds lovelace while `stake` runs) |
| `swap` (withdraw-0, publish) | `pool_id`, Settings policy and name | runs once per swap and checks every bin the swap spends, and that the treasury gets the protocol fee (S-9); its publish handler accepts only its own registration |
| `stake` (withdraw, publish) | `pool_id`, `operator` | (D-40) the stake credential of a staked pool's bins; its rewards go only into the bins at or above the price, by ADA share; anyone registers, the operator delegates |
| `treasury` (spend) | the DAO's proposal policy | (D-42) the protocol-fee treasury: spent only when a DAO poll closes with a winner that runs |
| `treasury_payout`, `treasury_keep` (withdraw-0, publish) | proposal policy, treasury hash (and `to`, `lovelace`) | (D-42) the two options of a payout poll: pay `to` and return the rest, or spend nothing |
| `observation` (mint, spend) | `pool_id`, `seed`, `k_near`, `k_far`, `max_window_ms` | the pool's price observation (DESIGN §11): mints its NFT once, and accepts an update only when the new datum equals the time-weighted cumulative price, the active bin's price and the depth of every bin within `k_far`, read from reference inputs inside a validity window of at most `max_window_ms` |

| `cover` (mint, spend) | `seed`; `CoverParams` (pool, observation, feed key, price age, window, Settings instance, reserve, maximum term, divergence, depth floor, grace, sales period, vesting) | Range Cover (DESIGN §13): the cover pool and every policy, told apart by datum; prices come from a TESTNET FIXTURE signed feed through `price_source.read` |

## Datums

- Pool state: `PoolState { config, active_index, bins, prev_input }`, where `bins` is a bitmap of the ladder indices that have a bin.
- Bin: `Bin { index, price_num, total_shares, prev_input }`. Reserves are read from the value, never the datum.
- Observation: `Observation { pool_id, last_update, last_price, cumulative, ask_near, ask_far, bid_near, bid_far }`.
- Cover pool: `CoverPool { total_shares, reserved }`; capital is its lovelace less 2 ADA rent.
- Policy: `Policy { owner, positions: [(index, shares)], entry_base, entry_quote, cap, cover_bps, deductible, term_end, premium, rule_version, state: Active | Held { since } }`.
- Price feed (TESTNET FIXTURE): `PriceFeed { pair_id, base_price, quote_price, timestamp, signature }`, prices in lovelace per unit scaled by 10^12.

## Transactions

| Transaction | Spends | Mints | Creates |
|---|---|---|---|
| Deploy scripts | wallet UTxOs | | three reference-script outputs at the pool address, with no datum, so they can never be spent |
| Create pool | the seed | the pool NFT | the pool state; registers the `swap` stake credential |
| Add bin | the pool state | one beacon | the pool state with the bin's bit set; the bin, holding its rent and beacon, at the ladder price |
| Deposit | one bin (pool state and Settings as reference inputs) | its shares | the bin with more reserves |
| Withdraw | one bin (pool state as a reference input) | burns its shares | the bin with at most the proportional reserves taken out |
| Swap | the pool state and the bins crossed, with a 0-ADA withdrawal from `swap` | | each bin at the same price with new reserves; the pool state with the new active index |
| Create observation | its seed (pool state and bins within `k_far` as reference inputs) | the observation NFT | the observation, `cumulative = 0` |
| Update observation (anyone) | the observation (pool state and bins within `k_far` as reference inputs) | | the observation with the new reading |
| Create cover pool | its seed | the cover-pool NFT | the cover pool, empty |
| Underwriter deposit / withdraw | the cover pool | underwriter shares (+ / -) | the cover pool with more / less capital; a withdrawal leaves at least `reserved` |
| Buy cover | the cover pool and the buyer's shares (pool state and covered bins as reference inputs) | one policy NFT | the cover pool with the premium and `reserved + cap`; the policy, locking the shares, its entry checked against the bins |
| Settle (owner any time, anyone after the term) | the policy and the cover pool (pool state, covered bins, feed, observation as reference inputs) | burns the policy NFT | the cover pool less the payout, `reserved - cap`; the owner's output with the payout and the shares |
| Swap with a protocol fee | as Swap | | as Swap, plus an output to Settings' `fee_to` with the fee in the input asset |
| Sweep rewards (anyone) | the bins at or above the price, a withdrawal of the whole reward from `stake` | | each bin with its share of the reward added |
| Lock shares (D-41) | the team's share tokens | | a library vesting output releasing them over the schedule |
| DAO stake, propose, vote, tally | library DAO actions (`@contracts-library/meshjs`) | position, proposal and vote NFTs | as the library specifies |
| Close a payout poll (anyone) | the proposal and every treasury UTxO, with the winner's withdrawal | burns the proposal NFT | `to`'s output; the treasury's change at its own address |
| Hold | the policy (feed and observation as reference inputs) | | the policy as `Held { since }`, while the divergence or depth rule blocks settlement |

## Invariants

See [`docs/INVARIANTS.md`](../docs/INVARIANTS.md) (pool P-1 to P-10, swaps S-1 to S-9, shares H-1 to H-8, staking K-1 to K-5, treasury T-1 to T-4, observation O-1 to O-6, cover V-1 to V-11 and C-1, C-2) and the test status in [`docs/SECURITY.md`](../docs/SECURITY.md).

## Changes of 13 Dec 2026 (D-43 to D-47)

- `Bin` datum gains `swept_epoch` (last field); `pool_spend` gains `epoch_origin_ms` and `epoch_ms`. In a staked ADA pool an ADA deposit's validity must end in an epoch already swept (K-7); a sweep stamps the epoch (K-8) and may carry a zero reward (K-2 changed).
- `Observation` datum gains `vol_bps`; `CoverParams` gains `kv`; buying cover references the observation and pays `kv * vol_bps / 100` more premium (D-44).
- New validator `cover_stake`; `CoverAction` gains `SweepRewards { pool_out }` (K-6, D-45).
- `treasury` gains parameters `observation_hash`, `rebate`, `min_interval_ms` and a no-vote feed-rebate spend (T-5, D-43); new DAO effect `treasury_ladder` (T-6, D-47).
- Transactions: `UpdateFeed` (observation update plus rebate), `ProposeLadder`/`ExecuteLadder`, `SweepCoverRewards`; the demo deploy sets the fee to the treasury by a Settings proposal after the DAO exists.

## Later changes (D-49 to D-54)

- `discovery` (mint): one beacon per pair announcement, locked at its own script (D-50). Datum `Announcement { base, quote, pool_id, seed, operator, refs }`.
- `depth_guard(observation_hash, max_window_ms)` (withdraw 0): redeemer `DepthFloor { pool_id, min_ask_near, min_bid_near, max_age_ms }`; fails the transaction below the floor (D-51).
- `CoverParams` no longer holds the premium weights or cover limits: it names the Settings instance, and adds `reserve_bps` and `max_term_ms`. Settings' record gains `cover: CoverTerms { r0, kt, ku, kw, kd, kv, max_total_cover, max_cover_per_period }` (D-52). Buying cover references the Settings UTxO.
- A zero-reward sweep may re-stamp swept bins beside a stale one (D-49).
- `CoverParams` ends with `pyth: Option<PythSource { state_policy, base_feed_id }>`. With it, settle and hold read ADA/USD from the Pyth update verified by Pyth's withdraw script in the same transaction (D-54); without it, the TESTNET FIXTURE feed.
