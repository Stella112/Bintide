# BinTide bin pool: specification

A summary for reviewers. The full design, with every rule and its reason, is [`docs/DESIGN.md`](../docs/DESIGN.md); the checklist of invariants, each with the validator that enforces it and the test that proves it, is [`docs/INVARIANTS.md`](../docs/INVARIANTS.md). If this page and those disagree, they win and this page is wrong.

## Actors

- **Liquidity provider**: deposits into chosen bins and receives that bin's share tokens. A one-sided deposit away from the price is a limit order.
- **Trader**: swaps against the bins, paying each bin's fixed price plus the fee.
- **Pool creator**: spends a seed UTxO to create a pool and fixes its configuration for good.
- **Settings authority**: the key that controls the contracts-library Settings instance; it can pause swaps, deposits and new bins, never withdrawals.
- **Anyone**: can add a bin at an unused ladder index, paying its rent.

## Assets

All minted by `pool_policy(seed)`, whose policy id is the pool id:

| Asset name | What it is |
|---|---|
| `#"00"` | the pool NFT, held by the pool-state UTxO |
| `#"01" ++ be16(index + 32768)` | the beacon of the bin at `index`, held by that bin's UTxO |
| `#"02" ++ be16(index + 32768)` | share tokens of the bin at `index` |

The demo pair's quote token, tUSD, is a **TESTNET FIXTURE** minted by this repository.

## Validators

| Validator | Parameters | Role |
|---|---|---|
| `pool_policy` (mint) | `seed` | mints the pool NFT once, a beacon per new bin, and share tokens alongside a deposit or withdrawal of their bin |
| `pool_spend` (spend) | `pool_id`, `swap_hash`, Settings policy and name | guards the pool state and every bin: `AddBin`, `Deposit`, `Withdraw`, and `Swap` (which only checks that the `swap` script ran) |
| `swap` (withdraw-0, publish) | `pool_id`, Settings policy and name | runs once per swap and checks every bin the swap spends; its publish handler accepts only its own registration |
| `observation` (mint, spend) | `pool_id`, `seed`, `k_near`, `k_far`, `max_window_ms` | the pool's price observation (DESIGN §11): mints its NFT once, and accepts an update only when the new datum equals the time-weighted cumulative price, the active bin's price and the depth of every bin within `k_far`, read from reference inputs inside a validity window of at most `max_window_ms` |

## Datums

- Pool state: `PoolState { config, active_index, bins, prev_input }`, where `bins` is a bitmap of the ladder indices that have a bin.
- Bin: `Bin { index, price_num, total_shares, prev_input }`. Reserves are read from the value, never the datum.
- Observation: `Observation { pool_id, last_update, last_price, cumulative, ask_near, ask_far, bid_near, bid_far }`.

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

## Invariants

See [`docs/INVARIANTS.md`](../docs/INVARIANTS.md) (pool P-1 to P-9, swaps S-1 to S-8, shares H-1 to H-7) and the test status in [`docs/SECURITY.md`](../docs/SECURITY.md).
