# Testing

Every result below comes from a command run on 13 Dec 2026. Nothing here is audited.

## How to rerun

| What | Command |
|---|---|
| Contract unit and property tests | `cd on-chain && aiken check` |
| SDK, API and MCP unit tests | `cd off-chain && npx vitest run --exclude '**/*integration*'` |
| Devnet end-to-end tests | `just test` (starts Yaci DevKit) |
| Every feature of a running app | `cd off-chain && node scripts/live-check.mjs [base URL]` |
| One real swap through the app's build and submit routes | `cd off-chain && npx tsx src/app-path-check.ts` (needs a test wallet in `.env.local`) |

## Results

| Suite | Result |
|---|---|
| Aiken (fresh clone of `359a24d`) | 300 of 300 passed (296 unit, 4 property) |
| SDK, API and MCP unit tests (fresh clone) | 79 of 79 passed in 15 files |
| Devnet end-to-end, full run | 12 passed, 3 failed, 2 skipped (long tests, run with `BINTIDE_LONG_E2E=1`) |
| Devnet rerun of the 3 failures | `e2e_dao_treasury` and `e2e_discovery_and_depth_floor` passed. `e2e_treasury_feed_and_ladder` completed its rebate and ladder steps, then hit the run's time limit |
| Live check of the hosted app (https://bintide-app.vercel.app) | 32 of 32 passed, at 2026-12-13T15:50:28.098Z |
| Real swap through the hosted app | Submitted and confirmed on preprod, transaction `2fbce66dd399f3cad6d4857d41d60f59a285afce76b1b0d5610cf9593eee96b1` |

The three failures in the full run were environmental: one indexer error (`XMLHttpRequest is not defined` inside MeshJS's Yaci provider while the devnet's indexer had stalled) and two devnet faucet top-ups that failed ("Topup failed"). The watchdog log shows the indexer stuck and restarted during that run.

## Live check, feature by feature

Reads and unsigned transaction builds only, against the preprod deployment in the README.

| Feature | Request | Result |
|---|---|---|
| Discover pools | `GET /pools` | pass |
| Pool price signals | `GET /price/lovelace-cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474555344` | pass |
| Depth by bin | `GET /depth/lovelace-cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474555344` | pass |
| Swap quote (exact in) | `GET /quote` | pass |
| Swap quote (exact out) | `GET /quote` | pass |
| Deposit quote | `GET /quote` | pass |
| Limit order quote | `GET /quote` | pass |
| Flat-pool comparison | `GET /compare` | pass |
| Swap statistics | `GET /stats/lovelace-cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474555344` | pass |
| Build swap | `POST /build/swap` | pass |
| Build deposit | `POST /build/deposit` | pass |
| Build limit order | `POST /build/limit` | pass |
| Positions of an address | `GET /positions/addr_test1qplxp9g2r40ycx03uprgaxtfdj7l4r39q32yvytae7q4g4tnd4zdtdmjhce056q6h85zx0qsm5garjq0kj8mkl7jqltqtr9fa2` | pass |
| Build withdrawal | `POST /build/withdraw` | pass |
| Price scenarios | `GET /simulate` | pass |
| Alerts | `GET /alerts/addr_test1qplxp9g2r40ycx03uprgaxtfdj7l4r39q32yvytae7q4g4tnd4zdtdmjhce056q6h85zx0qsm5garjq0kj8mkl7jqltqtr9fa2` | pass |
| Rebalance preview | `GET /rebalance` | pass |
| Cover quote | `GET /cover/quote` | pass |
| Build cover purchase | `POST /build/cover` | pass |
| Cover pool solvency | `GET /cover/pool/lovelace-cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474555344` | pass |
| Checkout quote | `GET /checkout/quote` | pass |
| Build checkout | `POST /build/checkout` | pass |
| Markets: YES odds | `GET /price/cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474594553-cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474555344` | pass |
| Markets: buy YES | `POST /build/swap` | pass |
| Vesting schedules | `GET /unlocks/cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474594553-cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474555344` | pass |
| Build vesting lock | `POST /build/token-lock` | pass |
| Build vesting claim | `POST /build/token-claim` | pass |
| OpenAPI description | `GET /openapi.json` | pass |
| MCP: list tools | `POST /mcp` | pass |
| MCP: call get_pools | `POST /mcp` | pass |
| MCP: no signing tool | `POST /mcp` | pass |
| Safety: no secret file served | `GET /.env.local` | pass |

## Price freshness

A rerun of the live check at 16:20 UTC found checkout refusing with "the price observation is stale (73 min old)". That is the intended guard: a checkout needs an observation under 60 minutes old. Anyone can refresh it; `npx tsx src/observe.ts --every=45` (in `off-chain/`) keeps it fresh with the test wallet.

## Try it with a browser wallet

1. Install a CIP-30 wallet (Lace or Eternl), switch it to **preprod**, and get test ADA from the Cardano testnet faucet.
2. Open https://bintide-app.vercel.app, choose the wallet and click **Connect wallet**.
3. On **Swap**, enter 1, choose ADA, click **Preview swap**, then **Sign and swap** and approve in the wallet.

## Not tested

- A browser wallet extension signing in the page. The swap above signs exactly as a CIP-30 wallet's `signTx(tx, true)` does, but from a script.
- Pyth prices: the project's key is not entitled to ADA/USD (README, "Not done").
- Staking rewards on preprod: none have been paid yet; the sweep is tested on the devnet.
