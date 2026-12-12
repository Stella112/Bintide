# Proposals (not built)

Ideas and prompt items outside the current scope. Nothing here is built, and the README must not claim otherwise. Each item can move into scope only with the team's approval.

## Moved out of tier 1 by the scope cut (decision D-1)

| Item | Prompt section | What building it would need |
|---|---|---|
| Price observation UTxO (time-weighted price, depth at ±1% and ±5%) | 3, 5 | An observation validator, an update transaction referencing bins, and the three rejection tests from the phase 4 gate |
| Range Cover contracts: policy lifecycle, locked shares, cover pool, underwriter shares, capacity and withdrawal limits | 3, 6 | Three validators plus the cover checklist in prompt section 9 |
| PriceSource interface with Pyth on Cardano, freshness check, divergence check and the Held state | 6 | Verifying Pyth's Cardano library and its devnet or preprod behaviour (still UNVERIFIED), or a labelled TESTNET FIXTURE signed feed |
| HTTP API and generated OpenAPI file | 7 | A server wrapping the SDK's public actions |
| `simulatePosition` with price scenarios, and the full position risk view | 7 | SDK maths for redemption and hold value across scenarios |
| External-style prediction-market demo client, plus the import-boundary lint rule | 3, 7 | A second package using only the SDK's public exports |
| Second demo pair (two test tokens) | 3 | A second pool; only useful with the demo client |

## Tier 2 (from the prompt, after all tier 1 gates)

- ADA in bins stays staked, with rewards swept into bin reserves. This would conflict with decision D-6, which allows no stake credential, and so needs a new design.
- Protocol fee through a Settings value, and cover payouts streamed through the contracts-library vesting module.
- Alerts and rebalance preview.
- A dollar-checkout client using a test token.

## Ideas found while designing

- **Stateless swaps (decision D-3, option b):** drop the pool-state UTxO from swaps so that swaps on different bins do not contend, using reference inputs to prove no skipped liquidity.
- **Two-way bins:** let the active bin quote both directions with a spread, like the order-book exploration's two-way swaps.
