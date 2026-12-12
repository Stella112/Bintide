# Proposals (not built)

Ideas and prompt items outside the current scope. Nothing here is built, and the README must not claim otherwise. Each item can move into scope only with the team's approval.

## Moved out of tier 1 by the scope cut (decision D-1)

Range Cover moved back into scope in phase 6 (decision D-29). The price observation UTxO was on this list until the team moved it back into scope (decision D-18); the HTTP API, the OpenAPI file and the demo client followed in phase 5 (decision D-23).

| Item | Prompt section | What building it would need |
|---|---|---|
| Pyth on Cardano as the PriceSource (Range Cover itself was built in phase 6, decision D-29, with a TESTNET FIXTURE feed) | 6 | Verifying Pyth's Cardano library and its devnet or preprod behaviour (still UNVERIFIED); then replacing `price_source.read` only |
| Total cover capped per term as well as per pair (D-34) | 6 | A per-term bucket in the cover-pool datum and its tests |
| Fees earned, hold value and time in range read from the chain's history, without the provider supplying the amounts deposited (decision D-26) | 7 | An indexer of each address's deposit and withdrawal transactions |
| Second demo pair (two test tokens) | 3 | A second pool; only useful with the demo client |

## Tier 2 (from the prompt, after all tier 1 gates)

- ADA in bins stays staked, with rewards swept into bin reserves. This would conflict with decision D-6, which allows no stake credential, and so needs a new design.
- Protocol fee through a Settings value, and cover payouts streamed through the contracts-library vesting module.
- Alerts and rebalance preview.
- A dollar-checkout client using a test token.

## Ideas found while designing

- **On-chain pool factory (decision D-24, option b):** pools register with one factory contract, so any app can discover every pool from the chain alone instead of a registry file.

- **Stateless swaps (decision D-3, option b):** drop the pool-state UTxO from swaps so that swaps on different bins do not contend, using reference inputs to prove no skipped liquidity.
- **Two-way bins:** let the active bin quote both directions with a spread, like the order-book exploration's two-way swaps.
- **Observation freshness for cover (DESIGN §13.5):** require the observation the divergence rule reads to be no older than a bound, so settling needs a recent update first.
