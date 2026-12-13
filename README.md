# BinTide

A Cardano liquidity pool where every price level (bin) is its own UTxO, with on-chain parametric cover and a risk view bound to each liquidity position, and one SDK so other apps can plug in. Built for the Cardano DevX Hackathon (alwaystrue and IOG), 10 to 13 December 2026, on preprod.

**Team:** Stellamaris (solo entry).

**Overview page:** https://bintide.vercel.app. **Hosted app (preprod dashboard):** https://bintide-app.vercel.app. **MCP for AI agents:** https://bintide-app.vercel.app/mcp (unsigned transactions only). **Developer documentation:** https://bintide.vercel.app/docs (API and SDK). Both are static, from [`site/`](site/index.html); the app itself is started with `just frontend`.

Nothing here is audited. Range Cover is on-chain parametric cover: not insurance. Every test token and the price feed are **TESTNET FIXTURE**s, labelled in code, docs and on screen.

## At a glance

| | |
|---|---|
| **Try it** | [Open the app](https://bintide-app.vercel.app) (preprod, connect a CIP-30 wallet) · [Read the overview](https://bintide.vercel.app) · [Developer docs](https://bintide.vercel.app/docs) |
| **The problem** | Liquidity providers carry range risk alone, can't see where they stand, and every app rebuilds its own market. |
| **What BinTide does** | Each price level is its own UTxO with its own share tokens, so a position is an asset other contracts can read. Providers pick exact prices, can buy cover bound to their shares that pays by formula, and apps plug in through one SDK, HTTP API or MCP server. |
| **Proof it works** | Deployed on preprod (addresses below); 300 contract tests, 79 unit tests, devnet end-to-end tests, 32 of 32 live feature checks and a real swap through the hosted app: [`docs/TESTING.md`](docs/TESTING.md). |
| **How it makes money** | A 0.05% protocol fee on swaps to a DAO-voted treasury ([Business model](#business-model)). |

![The BinTide dashboard on preprod: pool price, time-weighted observation, TESTNET FIXTURE external price, and the swap form](docs/img/dashboard.png)

<details><summary>Overview site and developer docs</summary>

![The overview site](docs/img/landing.png)

![The developer documentation](docs/img/docs.png)

</details>

## Five-minute tour

No wallet needed for steps 1 to 4.

1. **See the pool.** [Pool details](https://bintide-app.vercel.app/#pool): each bar is one bin, one UTxO at its own price. Orange bins sell ADA, green bins buy it, yellow is the current price.
2. **Preview a swap.** [Swap](https://bintide-app.vercel.app/#swap): enter 10 and click **Preview swap**. You see what you get, the least you will accept, the fee, the price impact, the bins used and the quote's expiry.
3. **Look at the cover pool.** [Cover pool](https://bintide-app.vercel.app/#solvency): underwriter capital, liabilities, utilisation and what underwriters can withdraw now.
4. **Read the odds.** [Markets](https://bintide-app.vercel.app/#markets): a YES token priced in tUSD reads as a probability.
5. **Sign one (optional).** Install Lace or Eternl, switch it to preprod, get test ADA from the Cardano testnet faucet, connect, and swap 1 ADA.
6. **Check it on chain.** Every address below can be opened in a preprod explorer; [`docs/DEMO.md`](docs/DEMO.md) lists the demo transactions.

| Pool details | Cover pool | Markets |
|---|---|---|
| ![Liquidity by bin](docs/img/pool.png) | ![Cover pool solvency](docs/img/solvency.png) | ![Markets](docs/img/markets.png) |

## What it does

- **Bin pool** (`on-chain/validators/pool.ak`, `swap.ak`). Each bin is a UTxO at a fixed price on a geometric ladder, found by a beacon token. Swaps cross bins in order at each bin's fixed price; the fee stays in the bin. Deposits mint per-bin share tokens; a one-sided deposit away from the price is a limit order. Because bins are separate UTxOs, swaps in different price ranges do not contend for one pool UTxO.
- **Price observation** (`observation.ak`). A per-pair time-weighted price and depth at 1% and 5%, updated by anyone from the bins as reference inputs. It describes this pool only.
- **Range Cover** (`cover.ak`). Cover bound to one position's locked share tokens. The payout is `min(cap, pct x max(0, hold value - redemption value - deductible))`, at a signed external price with a freshness check; a divergence or thin depth holds it, and no one can veto it. Underwriters' capital backing policies cannot leave, and a share of it (10% in the demo) is held back. Premium weights and cover limits live in Settings, so changes are delayed (D-52). A policy runs at most 30 days, and every payout streams to its owner over 30 days through the contracts library's vesting.
- **Discovery and depth floor** (D-50, D-51). Pools are found on chain from a pair beacon (`discovery.ak`); a checkout can carry `depth_guard.ak`, which refuses the whole payment if the pool's observed depth is below the floor quoted.
- **Unlock-aware liquidity** (D-53). For a launch token: its vesting unlock schedule beside what the bids can buy now, lock and claim, and a planned ladder of sell limit orders. Vesting does not stop anyone selling.
- **Protocol fee and treasury** (D-39, D-42). A fee set in the contracts library's Settings (capped at 1% on chain) goes to a `treasury` script that only a vote of the contracts library's DAO can spend (`treasury.ak`). tGOV, the governance token, is a TESTNET FIXTURE.
- **Staked bins** (D-40, `stake.ak`). The ADA in a pool's bins is delegated; anyone sweeps the rewards into the bins that hold ADA, each by its share, so those LPs earn them.
- **SDK, HTTP API and frontend** (`off-chain/`). Discover pools, quote, build, look up positions, buy cover; executable depth, stale-UTxO rebuild, a position view (redemption value, fees, hold value, scenarios, cover status, separate warnings), alerts, rebalance preview, flat-pool comparison, checkout (price in naira at a rate you type; pays from the pool's base asset), live events over server-sent events or websockets. OpenAPI in `off-chain/openapi.json`.
- **Dashboard, hosted and local:** swap, liquidity, position, Markets (odds and trades of a YES TESTNET FIXTURE), Vesting (lock and claim), checkout, pool and cover-pool views.
- **MCP endpoint** (`POST /mcp`, D-55): the API as tools for AI agents. It returns unsigned transactions only.
- **External-style clients** (`off-chain/demo-client/`), each importing only the SDK's public entry (enforced by `boundary.test.ts`): a prediction market (each bin a probability level), a lender (collateral value and liquidation depth), a token launch (sale ladder with shares locked in vesting), and a treasury client (DAO proposals and votes).

## How to run it

You need [just](https://just.systems), Node.js 22 or later and [Aiken](https://aiken-lang.org) 1.1.24.

```bash
just build        # Aiken validators -> blueprint/plutus.json -> SDK, API and frontend
just test         # Aiken unit tests, SDK unit tests, then the devnet end-to-end tests (Yaci DevKit)
just frontend     # http://localhost:8787, for the chain in .env and the pools in off-chain/pools.json
```

To run the app against preprod: copy `off-chain/.env.example` to `off-chain/.env.local`, set `DEMETER_API_KEY` to a Demeter preprod key, check that the root `.env` says `CARDANO_NETWORK=preprod` with `INDEXER_URL` blank, then run `just frontend`. Reading pools and building transactions needs no wallet secret.

The root `.env` holds connection variables only (no secrets); `off-chain/.env.example` lists the secrets that go in the untracked `off-chain/.env.local`. The frontend and API take a Demeter preprod key (`DEMETER_API_KEY`) or a local devnet (`INDEXER_URL`).

Test results for every feature, and how to rerun them: [`docs/TESTING.md`](docs/TESTING.md).

## How the criteria are met

| Criterion | Where to look |
|---|---|
| Technical execution | Every validator rule has a numbered invariant and a named test: [`docs/INVARIANTS.md`](docs/INVARIANTS.md). Swap cost and the 20-bin cap are measured, not guessed: [`docs/MEASUREMENTS.md`](docs/MEASUREMENTS.md). |
| Innovation | Per-bin UTxOs and per-bin share tokens make each position a composable asset; cover binds to the exact shares and pays from a formula; staking rewards and the treasury are distributed by contract, not by a keeper. Design and its reasons: [`docs/DESIGN.md`](docs/DESIGN.md). |
| Completion | The devnet end-to-end tests (E-1 to E-18 in INVARIANTS) run the whole lifecycle; the preprod deployment and demo run are below and in [`docs/DEMO.md`](docs/DEMO.md). |
| Security | [`docs/SECURITY.md`](docs/SECURITY.md) maps each risk to the test that tries to break it, with the open items listed. Double satisfaction, rounding, stale prices, fake beacons, stake-credential redirection and treasury theft all have rejection tests. |
| Tools | Scaffolded with `cardano-init` (first commit). Contracts library: Settings (pause, protocol fee), `authorization`, `withdraw_zero`, vesting (cover payouts, launch locks), DAO (stake, proposal, vote, `am_i_the_winner`). |

## Business model

BinTide earns nothing today: it runs on a test network with test tokens. The design's one source of protocol revenue is a fee on every swap's input, paid to a treasury that only a DAO vote can spend. It is 5 basis points (0.05%) in the demo, capped at 1% by contract, on top of the pool's own fee (0.30% in the demo), which goes to liquidity providers.

Arithmetic at 0.05%, not a forecast:

| Daily swap volume | To the treasury per year |
|---|---|
| $100,000 | about $18,000 |
| $1,000,000 | about $183,000 |
| $10,000,000 | about $1.8 million |

Range Cover premiums go to the underwriters who put up the capital and carry the risk, not to the treasury.

What is not solved: no real governance token is designed (tGOV is a TESTNET FIXTURE), so how the team is funded would be for the DAO to decide; and the fee needs volume, which needs liquidity first. The intended routes, launch tokens and merchant checkout, have no users yet. A treasury share of cover premiums is a possible addition and is not built.

## Not done, and limits

- **Cover prices come from a signed TESTNET FIXTURE feed, not from Pyth.** The Pyth path is written (D-54: the contract reads the update Pyth's own script verifies) and unit-tested, but has never run on chain or parsed a live update: the project's Pyth key is not entitled to ADA/USD. The deploy script uses Pyth only if the key returns that price.
- The prediction market is a venue for outcome tokens only: no NO token, no outcome resolution, no payouts.
- The hosted app is a public demo with one Demeter preprod key, limited per visitor by `BINTIDE_RATE_LIMIT` requests a minute (each serverless instance counts on its own). Wallet signing in the browser has had no automated test.
- `npm audit` (13 Dec 2026) reports issues in dependencies of MeshJS and the test runner; they are not upgraded, to keep the pinned versions that were tested.
- One asset per bin away from the current price, as described; there is no depeg cover demo, since no stable pair is deployed.
- Open security items are listed in [`docs/SECURITY.md`](docs/SECURITY.md): a very large number of bins above the price could make a reward sweep too big for one transaction; a DAO vote approves a script hash, so holders must check unrecognised options (the SDK flags them); dust bins use up the per-swap bin cap (a swap is never blocked, only split).
- Built on 13 Dec 2026 (D-43 to D-48): a feed rebate from the treasury to whoever updates the price observation; volatility in the cover premium; the cover pool's ADA staked, with rewards swept into it; ADA deposited into staked bins counts from the next reward sweep; a DAO-voted treasury sell ladder into bins; a checkout that refuses below a depth floor and shows its full on-chain cost; swap stale/rebuild/fail counts in the API and dashboard. The card-gateway comparison defaults to Paystack Nigeria's list price for local cards (1.5% + NGN 100, capped at NGN 2,000, settled T+1), read from paystack.com/pricing on 13 Dec 2026; BinTide does not convert naira. The swap counts are kept by the API server, not read from the chain.
- Whether a Conway script stake credential must delegate its vote before withdrawing rewards is UNVERIFIED on preprod; on the devnet it withdrew without one ([`docs/VERIFIED.md`](docs/VERIFIED.md)).
- The Yaci devnet on the 1.5-CPU test container has stalled during long full runs ([`docs/MEASUREMENTS.md`](docs/MEASUREMENTS.md), "Devnet reliability").

## Pre-existing components

Not our work, and used as published: the `cardano-init` scaffold (first commit), Aiken stdlib v4.0.0, IOG's contracts library (`input-output-hk/contracts-library-aiken` v0.1.0 and `@contracts-library/meshjs` 0.2.0, whose Settings, vesting and DAO validators ship precompiled), MeshJS 2.0.1, Yaci DevKit. Everything under `on-chain/validators`, `on-chain/lib/bintide`, `off-chain/src/bintide`, `off-chain/src/api`, `off-chain/web` and `off-chain/demo-client` was written during the hackathon. The team's working brief for its coding assistant is [`docs/BUILD_PROMPT.md`](docs/BUILD_PROMPT.md); decisions that changed it are in [`docs/DECISIONS.md`](docs/DECISIONS.md).

## Architecture

```mermaid
flowchart LR
  W[Browser wallet] -->|signs| App[Dashboard]
  Agent[AI agent] -->|MCP| API
  Dev[Your app] -->|HTTP or SDK| API
  App --> API[BinTide API and SDK]
  API -->|unsigned transactions| Chain[(Cardano preprod)]
  subgraph Chain contracts
    Pool[Bin pool: one UTxO per bin, share tokens]
    Obs[Price observation]
    Cover[Range Cover]
    Treasury[DAO treasury]
  end
  Obs -->|reads bins| Pool
  Cover -->|locks shares, reads| Obs
  Pool -->|protocol fee| Treasury
```

The API never holds keys: every build returns a transaction for the user's wallet to sign.

```
bintide/
├── Justfile                    # Task orchestration
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken
├── off-chain/                  # MeshJS (TypeScript)
├── devnet/                     # Yaci DevKit (TypeScript)
├── blueprint/                  # CIP-57 Plutus blueprint (drop or build plutus.json here)
├── spec/                       # Protocol specification (plain Markdown)
└── README.md
```

## Frontend

```bash
just frontend   # http://localhost:8787: pool depth, swap, deposit and limit order, position and cover, cover-pool solvency
```

It serves the pages and the HTTP API from one process, for the chain in `.env` and the pools in `off-chain/pools.json` (written by `just -f off-chain/Justfile deploy`). Connect a CIP-30 wallet set to a test network; the server builds unsigned transactions and never holds a key. tUSD, tYES and the price feed are **TESTNET FIXTURE**s, labelled on screen. Range Cover is on-chain parametric cover: not insurance, not audited.

## Preprod deployment

<!-- deployment:start (written by `just -f off-chain/Justfile write-docs` from off-chain/deployment.json) -->

Copied from `off-chain/deployment.json`, the output of `just -f off-chain/Justfile deploy`. Every transaction of the deployment is listed there. tUSD, tYES and the price feed are TESTNET FIXTUREs minted and signed by this project.

| What | Value |
|---|---|
| Network | preprod |
| Deployed | 2026-12-13T14:10:15.279Z |
| Deploying wallet | `addr_test1qplxp9g2r40ycx03uprgaxtfdj7l4r39q32yvytae7q4g4tnd4zdtdmjhce056q6h85zx0qsm5garjq0kj8mkl7jqltqtr9fa2` |
| Settings (pause flag) address | `addr_test1wrtj5f8ysy4z99nzt27l5cul6h2anrexm38e9epyg0q9ngsluavuu` |
| Settings NFT policy id | `d72a24e4812a2296625abdfa639fd5d5d98f26dc4f92e42443c059a2` |
| Settings launch tx | `46ec26f189d9f3699af96686b24bcb55d1485ad9b10a7ce6dad0c32b4a77f250` |
| tUSD (TESTNET FIXTURE) unit | `cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474555344` |
| tYES (TESTNET FIXTURE) unit | `cd9f3fbbe84e79743ed815e0c3efad9b7ae1b335b7f8819302e5191474594553` |
| Fixture token mint tx | `cdfc68ba5b158e76bc46bdde845ba742cfc09a5640c640d826893a844392f8c9` |
| ADA/tUSD: pool id (beacon and share policy id) | `a253c95f3a925e4c6fbb9442e8d81b220b1d61737e4f19c3d68fbc8c` |
| ADA/tUSD: bin address | `addr_test1wq7ec9fcrak5hyf3gnmssjdt0u5tp9gcausdjz06g7w3pncq4a3jr` |
| ADA/tUSD: swap script hash (withdraw-zero) | `540d83a1af40ec2fc54b858d0ec72766344b66af34ff19ec27ce271a` |
| ADA/tUSD: reference scripts | policy `134f954314299b7b760a193746fcba78a409aa0e0f1eafc03f12bf69ce22e569#0`, spend `134f954314299b7b760a193746fcba78a409aa0e0f1eafc03f12bf69ce22e569#1`, swap `134f954314299b7b760a193746fcba78a409aa0e0f1eafc03f12bf69ce22e569#2` |
| ADA/tUSD: create tx | `14a17a778d1e444ab9de61b6eee654e6cd2e7f1969f44fd3e573b2217f190be7` |
| ADA/tUSD: observation script hash | `e07dbf79e31e29d61f2c1f9aad0f464ba00a7244f4fbac46d4ba1208` |
| ADA/tUSD: observation address | `addr_test1wrs8m0meuv0zn4sl9s0e4tg0ge96qznjgn60htzx6japyzq7ypk4m` |
| ADA/tUSD: Range Cover script hash (cover pool, underwriter share and policy NFT policy id) | `bd5ca17bdeaf2dd1631326f0e226f54edd2c9f9e11bb7cf81cbe8127` |
| ADA/tUSD: Range Cover address | `addr_test1xz74egtmm6hjm5trzvn0pc3x748d6tylncgmkl8crjlgzf70n40p5mg5eshvp4y65ncmnuaye28hxwx957yrprn6sgdspd8jdt` |
| ADA/tUSD: TESTNET FIXTURE price feed public key | `8c0893799e695e1c8a33115090c816cff412924d4a5ee014d39a667f07fb2eac` |
| ADA/tUSD: TESTNET FIXTURE price feed address | `addr_test1vp46lxe7t28ld920ex9qdspwcwryr2ydgfvrqfew6r2vm7g4fptlq` |
| ADA/tUSD: cover pool create and first underwriter deposit txs | `10df3445a2a2c9b9018255f5b75c2dc2fc323effb6c8b2b1af6afccea3bd3262`, `ce961bdae80ffc0261fe29039fadac863779874a2de83784dff87c81a0b9b0d3` |
| tYES/tUSD: pool id (beacon and share policy id) | `13a29b9d435c5ae9a7fc266de25151c10a7961750b02d448ee89cb1d` |
| tYES/tUSD: bin address | `addr_test1wry67dlp0zrxt4za93aexd692jzml89q7emeaevrggy4z9qr3dvpt` |
| tYES/tUSD: swap script hash (withdraw-zero) | `fd435e1015203bf60e6c14019788f886e44231b35b8197f0ed486a0e` |
| tYES/tUSD: reference scripts | policy `b3be033ee1c90d29aec51d72278447cfa2371b8f1117cdf7b75d9e7de1f14904#0`, spend `b3be033ee1c90d29aec51d72278447cfa2371b8f1117cdf7b75d9e7de1f14904#1`, swap `b3be033ee1c90d29aec51d72278447cfa2371b8f1117cdf7b75d9e7de1f14904#2` |
| tYES/tUSD: create tx | `152b9d431b63be0f4cf94572311d70e3b1d22c9347b51b4c995e4c6e44723fc8` |

<!-- deployment:end -->

The demo run on this deployment, with every transaction hash, is in [docs/DEMO.md](docs/DEMO.md).

To deploy your own copy (preprod only; the scripts refuse mainnet):

1. Put a **test** wallet's `MNEMONIC` and a Demeter preprod `DEMETER_API_KEY` in `off-chain/.env.local` (gitignored; see `off-chain/.env.example`), keep `CARDANO_NETWORK=preprod` and `INDEXER_URL` empty in `.env`, and fund the wallet with test ADA from the [Cardano testnet faucet](https://docs.cardano.org/cardano-testnets/tools/faucet). A rehearsal on a devnet used about 470 ADA, most of it locked in the demo pools and 200 ADA of cover capital; fund at least 600.
2. `just -f off-chain/Justfile deploy`: deploys the TESTNET FIXTURE tokens (tUSD, tYES, tGOV), the DAO and its treasury, Settings with the protocol fee, both demo pools (the ADA/tUSD bins staked; set `STAKE_POOL_ID` to delegate them), the price observation and Range Cover; writes `off-chain/pools.json` and `off-chain/deployment.json`. It generates the TESTNET FIXTURE price feed key in `off-chain/feed-key.pem` (gitignored, never printed).
3. `just -f off-chain/Justfile demo-run`: the demo transactions, recorded in `off-chain/demo-run.json`.
4. `just -f off-chain/Justfile write-docs`: copies both files into this table and `docs/DEMO.md`.
5. `just frontend`.

## Development

`build`, `test`, and `clean` run from the top level. Some components also expose a long-running `dev` — a watch mode, a local devnet, or a REPL. Not every component has one (it's optional), so check with `just -f <dir>/Justfile --list` and run it directly, e.g. `just -f <dir>/Justfile dev`.

When a component provisions a local devnet, its `dev` writes the connection details into `.env` and the off-chain component connects to it automatically; with no local devnet it falls back to Demeter's Blockfrost-compatible API (needs `DEMETER_API_KEY`). You never wire this by hand — it follows the presence of `INDEXER_URL` in `.env`.

## On-chain: Aiken

The `on-chain/` directory contains the smart contract logic written in Aiken.

```bash
just build-on-chain
just test-on-chain
```

## Off-chain: MeshJS

The `off-chain/` directory contains the transaction building and submission logic written in TypeScript.

```bash
just build-off-chain
just test-off-chain
```

## contracts-library (beta)

BinTide pools are gated by a **Settings** instance from IOG's [contracts-library](https://github.com/input-output-hk/contracts-library): while its `pause_protocol` flag is `true`, swaps, deposits and new bins are refused, and withdrawals still work (`docs/DECISIONS.md` D-7). The Settings validator ships precompiled in `@contracts-library/meshjs`, so it isn't in `blueprint/plutus.json`. Drive it from the off-chain component:

```bash
just -f off-chain/Justfile settings-init          # launch Settings (unpaused); saves settings.json
just -f off-chain/Justfile pause                  # swaps and deposits now fail; withdrawals work
just -f off-chain/Justfile unpause
```

The library is pre-release and not audited: its behavior and script hashes may change between v0.x versions.

## Devnet: Yaci DevKit

The `devnet/` directory runs a local throwaway chain via Yaci DevKit. `just test-integration` spins it up, runs an integration smoke test, and tears it down; `just -f devnet/Justfile dev` starts a persistent devnet that off-chain components connect to automatically (via `.env`).

```bash
just test-integration
```

## Network

The active network is controlled by a single variable — `CARDANO_NETWORK` in [`.env`](.env) — which every component reads at runtime. BinTide targets **preprod**, as the hackathon rules require (the scaffold was generated for preview and switched after the first commit):

```bash
CARDANO_NETWORK=preprod
```
To target a different network, edit that one line to `preview`, `preprod`, or `mainnet` and re-run your component's `just` task. Public networks also require a [Demeter](https://demeter.run) API key for that network (`DEMETER_API_KEY`) — set it alongside `CARDANO_NETWORK` in `.env`.
