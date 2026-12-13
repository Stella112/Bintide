# Decisions

Each design decision or ambiguity, with the options, the recommendation, and its status. **Open** means it needs the team's answer before code that depends on it is written.

## D-1 Tier 1 scope cut (approved)

- **Context:** the final submission is due 13 Dec 18:00 UTC (`REQUIREMENTS.md`). The prompt's eight phases do not fit in the time left.
- **Decision:** tier 1 is the bin pool with shares and limit orders, real ContractsLibrary use, the SDK (discover pools, quote, build swap / deposit / withdraw / limit order, look up a position), `just frontend` against preprod, a preprod deployment, and Range Cover as two tested pure functions. Everything else from the prompt's tier 1 moves to `PROPOSALS.md`.
- **Status:** approved by the team on 2026-12-12 in the build session.

## D-2 What a bin holds (approved)

- **Options:**
  - (a) Each bin holds one asset only. This cannot work: a fixed-price bin the price passes through must hold both assets while the price sits inside it.
  - (b) Bins above the active bin hold only base, bins below hold only quote, and the active bin may hold both.
  - (c) Any bin may hold both assets at any time.
- **Recommendation: (b).** It matches how the price moves: buying base drains bins upward, leaving quote behind them. It makes "no bin with liquidity at a better price is skipped" checkable with only the bins a swap spends, and it makes a one-sided deposit away from the active bin a limit order with no separate order contract. The side rule is enforced at deposit time (INVARIANTS H-5). (c) would let a deposit sell base below the market, which is a gift to arbitrageurs, and would weaken S-3.

## D-3 A pool-state UTxO, and serialised swaps (approved)

- **Options:**
  - (a) One pool-state UTxO holds the configuration, the active bin index and the bins bitmap. Every swap spends it, so swaps on a pool are serialised: at most one per block.
  - (b) No global state. A swap proves it skipped nothing by reading neighbouring bins as reference inputs. Throughput is higher, but each check is harder and the "current price" is not defined anywhere on-chain.
- **Recommendation: (a) for tier 1.** It is simpler to review and test, and it gives the stale-state test a clear target. Deposits and withdrawals do not spend the pool state, so they are not serialised. (b) goes to `PROPOSALS.md` as a throughput upgrade.

## D-4 Where the ladder price is checked (approved)

- **Options:**
  - (a) Compute `ladder(index)` in every validation.
  - (b) Check each bin's price against a neighbouring bin.
  - (c) Compute `ladder(index)` once, when the bin is created and its beacon minted; afterwards require the price to stay unchanged.
- **Recommendation: (c).** Swaps and deposits then pay nothing for the ladder; only bin creation, which is rare, does. The prompt asks for this choice to be justified with measured execution units: phase 2 measures `ladder` at the extremes of the index range and records the numbers. If creation at the extremes does not fit, the range is narrowed.

## D-5 Double-satisfaction guard (approved)

- **Decision:** every continuing output carries `prev_input = Some(input_ref)`, the guard described in the contracts-library order-book exploration (`docs/order-book-distributed-swaps/exploration.md`, lines 40-49). Each bin output also carries exactly one beacon. Outputs are matched to inputs by an index in the redeemer.
- **Note:** that library document is marked "Exploring (pre-triage)" and has no library code; we use the idea, not code.

## D-6 Stake credential (approved)

- **Decision:** pool UTxOs have no stake credential. Creation requires it, and every continuing output must have exactly the input's address. Nobody, including the pool creator, can add or redirect one. Tier 1 uses no staking (ADA staking from bins is a tier 2 proposal).

## D-7 What the Settings pause does (approved)

- **Options:**
  - (a) Pause blocks swaps, deposits and bin creation, but never withdrawals.
  - (b) Pause blocks everything.
- **Recommendation: (a).** A pause that blocks withdrawals would let whoever holds the Settings key freeze providers' funds. Under (a), the worst a pause can do is stop new activity; every provider can always leave.
- **Also needed:** who holds the Settings `propose_auth` and `apply_auth` credentials on preprod. Recommendation: one team key for both, with a 10-minute `apply_delay`, stated in the README. The key is created and held by the team; the assistant never sees it.

## D-8 Swap validation through a withdraw-0 script (approved)

- **Decision:** a single `swap` script runs once per swap as a withdraw-0 and checks every bin. Each bin's spend only checks that it ran, using the library's `authorization.is_authorized`. Its `publish` handler is the library's `withdraw_zero.accept_registration`. This keeps a multi-bin swap to one full check instead of one per bin.
- **Cost to note:** the swap script's stake credential must be registered once on preprod, which pays the stake deposit; the deposit is never refunded, by the library's design.

## D-9 Exact-input and exact-output swaps (approved)

- **Decision:** both are quote modes in the SDK. On-chain the pool checks only that it is paid fairly (INVARIANTS S-2). The taker is protected because they sign the exact transaction, and a changed bin invalidates it.

## D-10 First-deposit lock (approved)

- **Decision:** a bin's first deposit counts `locked_shares` into `total_shares` without minting them, so they can never be withdrawn. It also needs `dV >= min_first_deposit`, and every deposit must mint at least one share.
- **Proposed demo values:** `locked_shares = 1000`; `min_first_deposit` is the value of 10 tUSD. Phase 3 tests the inflation attack against these values.

## D-11 Premium model formula (approved)

- **Proposal:**

  ```
  premium = ceil(cap * rate_bps / 10000)
  rate_bps = R0 + Kt * term_days + Ku * utilisation_bps / 100 + Kw * 100 / width_bins + Kd * 100 / (1 + distance_bins)
  ```

  The rate rises with term and utilisation, and falls as the range widens and as it sits further from the current price. `R0`, `Kt`, `Ku`, `Kw` and `Kd` are named constants, and the function is called a **model**, not an actuarial rate.
- **Needs:** the team's agreement on the direction of each term, and on demo values for the constants.

## D-12 Fixed-point scale and demo pool parameters (approved)

- **Decision:** `PRICE_SCALE = 10^12`.
- **Proposed demo parameters for ADA / tUSD:**
  - `step_bps = 50`, so each bin is 0.5% above the previous one;
  - `fee_bps = 30`;
  - index range `[-200, 200]`, about 0.37x to 2.7x of the base price;
  - `bin_rent = 2 ADA`;
  - `max_bins_per_swap` comes from the phase 2 measurement.

  All are fixed at creation and printed in the README.

## D-13 Network and keys (approved)

- **Decision:** preprod only (`.env`, commit `d164613`). The preprod provider key is a Demeter key (the scaffold's `DEMETER_API_KEY`), supplied by whoever runs the project and never committed. The team claims the Demeter plan the hackathon offers.

## D-14 Off-chain stack (approved)

- **Decision:** MeshJS (`@meshsdk/core` 2.0.1) for transaction building, as the scaffold uses. Yaci Store serves the devnet and Demeter's Blockfrost-compatible API serves preprod, as the scaffold already wires. The frontend framework is chosen in phase 7 from tools verified then, preferring whatever needs the fewest new dependencies.

## D-15 One bin per ladder index (approved)

- **Decision:** the pool-state UTxO keeps a bitmap of existing bins. Creating a bin spends the pool state and sets its bit, so a second bin at the same index is impossible. The bitmap also lets a swap step over indices that have no bin. The bitwise operations are verified against the installed Aiken stdlib in phase 2 before use.

## D-16 Build environment (recorded)

- **Decision:** builds and the devnet run in a resource-capped Docker container on a Linux server. Yaci DevKit has no Windows build, and the team's Windows laptop could not start the devnet within the scaffold's 150-second readiness limit (`VERIFIED.md`).

## D-17 Bins per swap in the demo pools (recorded, phase 2)

- **Measured** (`docs/MEASUREMENTS.md`): the largest swap that fits is 22 or 23 bins, depending on the run. Execution memory is the binding limit, at about 0.7 million units per bin, against the devnet's 16.5 million.
- **Decision:** `max_bins_per_swap = 20` in the demo pools, about 15% under the devnet memory limit at 20 bins (13.5 to 14.1 million in three runs). The margin covers bins that hold both assets, larger values and wallets with more inputs. `e2e_measure_bin_cap` fails if the measured largest swap drops below 20.
- **Consequence:** one swap moves the price at most 20 existing bins. With `step_bps = 50` that is about 10%. A larger trade is split across transactions; the SDK quote says so (`the swap needs more than 20 bins`).

## D-18 Price observation back in scope (approved)

- **Context:** D-1 moved the price observation UTxO to `PROPOSALS.md` to fit the deadline.
- **Decision:** the team brought it back into tier 1 on 2026-12-12 ("build phase 4"). Its design is `DESIGN.md` §11 and it must pass the phase 4 gate. The cost is less time for the SDK, the frontend and the preprod deployment before 13 Dec 18:00 UTC.

## D-19 What the observation records, and when (approved)

- **Options:** (a) swaps update the observation, so the average is exact but every swap also contends for the observation UTxO and pays for its checks; (b) anyone updates it on their own schedule, so the average uses sampled prices.
- **Recommendation: (b).** Swaps are already serialised on the pool state (D-3); adding a second shared UTxO and its checks to every swap costs bins per swap (memory binds at about 0.7 million per bin, D-17). The limit is stated in DESIGN §11.3 and shown in the UI.
- **Price source:** the ladder price of the pool's `active_index`, computed from the pool state's config. It needs no bin reference and cannot be faked by a bin datum.
- **Time:** the validity interval's lower bound, since a transaction cannot be included before it.

## D-20 Depth by bin count (approved)

- **Decision:** depth is measured over `k_near = 2` and `k_far = 10` bins either side of the active bin. With 50 bps steps those are +1.0025% / -0.99% and +5.11% / -4.87%. Counting bins avoids a price comparison per bin on-chain, and the exact percentages are shown, never rounded to 1% and 5%.

## D-21 Validity window (approved)

- **Decision:** `max_window_ms = 300000` (5 minutes): narrow enough that `now` is the lower bound to within 5 minutes, wide enough for a wallet to sign. Both bounds must be finite.

## D-22 No admin and no pause on the observation (approved)

- **Decision:** the observation can only be updated by the rule in DESIGN §11.2. Nobody can change its parameters or remove it, and Settings does not gate it, because it only reads the pool and moves no funds.

## D-23 Phase 5 at full scope (approved)

- **Context:** D-1 moved the HTTP API, the OpenAPI file and the demo client to `PROPOSALS.md`.
- **Decision:** the team asked on 2026-12-12 for phase 5 "as planned, no limiting": the five public actions, the HTTP API with a generated OpenAPI file, the stale-UTxO rebuild and the demo client skeleton are all built. The one exception is action 5, cover: Range Cover is phase 6, so `quoteCover` and `GET /cover/quote` answer "not built" (HTTP 501) until then.

## D-24 How pools are discovered (decided in phase 5)

- **Context:** every pool's scripts are parameterised by its own seed, so pools share no address or policy that a chain query could find them by.
- **Options:** (a) a registry of deployed pools, each checked on chain; (b) a factory contract that every pool registers with on chain.
- **Decision: (a).** The registry (`pools.json`, written at deployment) records each pool's seed, Settings reference and reference scripts. `discoverPools` reads each one on chain and returns those it finds, so a stale entry is skipped, never shown as live. (b) is in `PROPOSALS.md`.

## D-25 Where the demo client lives, and its import rule (decided in phase 5)

- **Decision:** `off-chain/demo-client/`, a separate module inside the off-chain component, because the scaffold's golden rule 5 forbids one top-level component importing another's source. It imports the SDK only by its package name, `bintide-off-chain` (in tests resolved to the package entry `src/index.ts`, so it sees the public exports and nothing else). `demo-client/boundary.test.ts` fails on any other import, and `demo-client/tsconfig.json` type-checks it against the entry.

## D-26 What a position is, and what the SDK cannot know (decided in phase 5)

- **Decision:** a position is the share tokens of one pool held at one address; its id is `<pool id>:<owner address>`. Its redemption value is read from the chain. Fees earned and hold value need the amounts deposited, which the chain does not record against an address: the SDK takes them as an optional `entry` and otherwise says so in a warning. Time in range is not tracked. `simulatePosition` is a model: each bin converts fully at its own price when the price crosses it, and future fees are ignored.

## D-27 What slippage means for a bin swap (decided in phase 5)

- **Decision:** a swap transaction is exact: it spends the UTxOs it was quoted on, so if any changed it cannot land, and it can never fill worse than its quote. Slippage applies only when the SDK rebuilds against moved state: the rebuilt quote must still give at least `minReceived` (exact-in) or cost at most `maxPaid` (exact-out). A quote's `validUntil` becomes the transaction's upper validity bound.

## D-28 Price source for cover: a TESTNET FIXTURE signed feed (approved)

- **Context:** Pyth on Cardano is UNVERIFIED in this session, and a local devnet has no Pyth state to test against.
- **Decision:** one `PriceSource` interface (DESIGN §13.1), implemented in tier 1 by a key-signed feed labelled TESTNET FIXTURE. The cover contracts call one function to read it, so Pyth can replace it without changing their logic. Shipping with the fixture needs the team's approval (build prompt §6).

## D-29 Full Range Cover in scope (approved)

- **Decision:** the team chose the full phase 6 scope on 2026-12-12: cover pool, policy lifecycle, price source, freshness and divergence checks. This reverses the Range Cover part of D-1.

## D-30 Who may settle, and when loss is measured (approved)

- **Decision:** the owner may settle at any time (closing the position); after `term_end` anyone may settle, and the payout and shares still go to the owner, so an expired policy cannot be left open to wait for a better price. Loss is measured at settlement, with the price then. A settlement long after `term_end` therefore uses a later price than the term end; the UI states this, and the SDK settles expired policies when it sees them.

## D-31 Premium constants for the demo (approved)

- **Decision:** with D-11's formula, `R0 = 100`, `Kt = 5` per day, `Ku = 1`, `Kw = 2`, `Kd = 1`, so the terms are `5 * term_days`, `utilisation_bps / 100`, `200 / width_bins` and `100 / (1 + distance_bins)`, all in bps of the cap. (Corrected during phase 6: an earlier draft gave `Kw = 200`, `Kd = 100`, which did not match its own worked example.) A 10-bin range at the price for 7 days at 50% utilisation costs `100 + 35 + 50 + 20 + 100 = 305` bps of the cap. A model, not an actuarial rate.

## D-32 Payout asset and units (approved)

- **Decision:** ADA, as the build prompt sets for tier 1. Hold and redemption values are in lovelace, from the feed's lovelace prices. The ADA-price exposure: with base ADA, a provider's loss in ADA terms differs from their loss in dollar terms; DESIGN §10 already states the pool's exposure and the UI shows stress scenarios (`simulatePosition`).

## D-33 Divergence and depth thresholds for the demo (approved)

- **Decision:** `divergence_bps = 500` (5%), `depth_floor` = 10 ADA of value within `k_far` bins, `grace_ms` = 24 hours (1 hour in devnet tests). The external price and the pool's observation are compared as two separate signals; neither is treated as the sole price.

## D-34 Range Cover as built differs from the approved text in five places (phase 6; needs the team's review)

- **Context:** implementing DESIGN §13 showed simpler or tighter ways to meet the same invariants. None loosens a rule; one leaves part of the prompt's "capped per pair and per term" unbuilt.
- **Changes:** (1) one `cover` validator instead of `cover_pool` and `cover_policy`; (2) `term_cover` dropped, so total cover is capped per pair, not per term; (3) the capacity check is `reserved <= capital + premium`; (4) Hold is a separate action instead of a blocked Settle; (5) the entry amounts are checked on chain at purchase (V-11, a tightening). Details in DESIGN §13.5.
- **Options for (2):** keep the per-pair cap only (recommended for tier 1: the demo has one term length in practice); or add a per-term bucket to the cover-pool datum, which costs a datum change and more tests.
- **Recommendation:** accept (1), (3), (4), (5); accept (2) as a stated gap in the README.

## D-35 Frontend: static pages served by the API server, signed by a CIP-30 wallet (phase 7)

- **Context:** the scaffold has no frontend component; the prompt asks for one command, and to prefer tools already in the project.
- **Decision:** plain HTML, CSS and JavaScript in `off-chain/web/`, with no framework and no build step, served by the existing HTTP API server (`node:http`) on one port. `just frontend` starts it. Transactions are built by the API unsigned; the user's browser wallet signs through CIP-30 (`signTx(tx, true)` returns a witness set) and `POST /submit` adds the witnesses and submits. The server never holds a key. No dependency is added.
- **Why not a framework:** a bundler and a framework would add dependencies and a build step for five screens; the API already does the work.
- **Top-level recipe:** `just frontend` delegates to the off-chain component's recipe. It is long-running, so it is not part of `build` or `test`, and it is not a `dev` aggregate (AGENTS.md rule 4).

## D-36 Where TESTNET FIXTURE prices live, and the feed key file (phase 7)

- **Found while testing:** prices published to the deployer's wallet address were spent by that wallet's next transaction (coin selection), so the external price disappeared.
- **Decision:** prices are published to the enterprise address of the feed key itself (`feedAddress` in `cover.ts`); only the feed key could spend there, and no wallet does. `just deploy` generates the feed key into `feed-key.pem` (mode 600, gitignored by `*.pem`) when it does not exist; it is a test signing key for the fixture feed, never a wallet key, and is never printed. `just feed [price]` publishes a new price with it.

## D-37 Scope widened to the project description (13 Dec 2026)

- **Decision (the user's):** build what the project description lists beyond tier 1, keeping what works. Off-chain items first, as they leave the deployed contracts unchanged; then contract features as additions beside the current validators.
- **Live updates:** server-sent events (`GET /events`), not WebSockets: Node has no WebSocket server built in and no dependency is added; SSE pushes the same events over plain HTTP. Webhooks (`POST /webhooks`) sign each payload with HMAC-SHA256 under a secret returned once. They are off unless `BINTIDE_WEBHOOKS=on`, because the server would POST to any URL it is given (a request-forgery risk on a shared host); registrations are kept in memory.
- **The flat-pool comparison** is a model (constant product, full range, the same value and fee) beside BinTide's executable quote.
- **Checkout** pays the recipient inside the swap transaction; the pool validators do not see the recipient output. The description's card-gateway fee figures came from search excerpts the team did not open, so the page does not show them (truth rule 2); the naira off-ramp cost is shown as not measured.
- **The lender client** values collateral at the external price (the TESTNET FIXTURE feed here) and caps lending by the pool's bids within 5%; it never uses the pool's own price alone.
- **The Aiken helper library** (`on-chain/lib/bintide/interface.ak`) is a library, not a validator: it changes no deployed script hash. `swapped_at_least` trusts bin beacons because only the pool's validators create them and keep them at the pool address.

## D-38 Per-term cover cap and streamed payouts (13 Dec 2026)

- **Per-term cap (build prompt §6, "capped per pair and per term"):** the cover pool's datum gains `period` and `sold`; each purchase computes its period as `now / period_ms` and adds its cap to `sold`, starting from zero in a new period. Demo: 500 ADA per 7 days. `period_ms = 0` turns it off.
- **Streamed payouts (tier 2 in the build prompt):** a positive payout of at least `vest_min` goes to the contracts library's linear vesting script, unparameterised, so its hash is a cover parameter (`VESTING_HASH`, checked in a unit test against the library's own address). The datum makes the owner both beneficiary and locker, so nobody else can ever take it. The policy's shares still return to the owner at settlement. Demo: payouts of 100 ADA or more vest over 7 days; smaller ones are paid directly, as before.
- **Minimum ADA:** a small payout is below a vesting output's minimum ADA (0.35 ADA payout vs 1.37 ADA needed, measured on devnet), so the settling transaction's payer tops the output up to 2 ADA; the schedule still releases exactly the payout, and the top-up goes to the owner at the end. The contract checks only "at least the payout".
- **No validator other than `cover` changed;** the pool, swap, observation and settings scripts are unchanged. The cover script hash changes with its new parameters; nothing is deployed on preprod yet.
- **Test wait:** the devnet tests' faucet-funding wait is now 300 s (was 60 s). Yaci Store logs "not at the tip after 60s" at start-up and catches up later; three runs in this session failed in that wait before any BinTide transaction. No assertion changed.

## D-39 Protocol fee through Settings (13 Dec 2026)

- **Decision (the user's: "build both"):** a protocol fee on each swap's input, set in the contracts-library Settings instance with a treasury credential, capped at 1% on chain. Design in DESIGN §15.
- **Alternatives not taken:** a share of the bins' fee accrued inside each bin (needs a new bin datum and changes every pool path); a single fee-collector UTxO (every swap would contend for it).
- **Changed:** `protocol_settings` (new record shape), `swap` (S-9), off-chain Settings encoding, swap builder, SDK quote (`protocolFee`). Existing tests use a zero fee and are unchanged.

## D-40 Staking the bins' ADA (13 Dec 2026)

- **Decision (the user's: "build both"):** a new `stake` validator and a `Sweep` path in `pool_spend`; bins of a staked pool carry the stake script. Design in DESIGN §16.
- **Why the pool state stays unstaked:** `pool_policy` cannot know the stake script's hash (it depends on the pool id, the policy's own hash), so creation keeps P-9 and the bin address is fixed in `pool_spend`, which can take the stake hash as a parameter.
- **Measured:** the four reference scripts together are 16,863 bytes, over the 16,384 limit, so the stake script is deployed in its own transaction.
- **Changed:** `pool_spend` (new parameter and redeemer; existing tests pass with `None`), new `stake.ak`, `pool.ts` (bin address, sweep, delegate), SDK spent-check now reads the bin address too (found by the devnet test).

## D-41 Launch client: share tokens locked in the library's vesting (13 Dec 2026)

- **Decision:** no new validator. A launch is one-sided deposits of the new token into bins above the price (a sale ladder, INVARIANTS H-5); the team locks the share tokens it gets in the contracts library's linear vesting, beneficiary and locker both the team's key, so the liquidity can only leave on the stated schedule. SDK: `buildShareLock`, `shareLocks`; demo client `demo-client/launch.ts` (public exports only).
- **Limit:** the vesting script lets the beneficiary claim what has vested and lets the locker recover the rest after `recoveryTime` (set to the end); a buyer must read the schedule, which `Launch.verify` shows.

## D-42 Protocol treasury governed by the library DAO (13 Dec 2026)

- **Conflict found:** the project description's treasury uses the contracts library's DAO module, which needs a staked governance token; the build prompt lists "a governance or reward token" as out of scope, always.
- **Options put to the user:** a library smart wallet held by the team (recommended, no token); the full DAO with a TESTNET FIXTURE governance token; the deploying key as now.
- **Decision (the user's: "Full DAO"):** tGOV, a TESTNET FIXTURE minted by the deploy, staked in the library DAO; `fee_to` is this repo's `treasury` script; payouts through `treasury_payout` and `treasury_keep` effects. Design in DESIGN §17, invariants T-1 to T-4.
- **Changed:** new `on-chain/validators/treasury.ak` (20 tests), `off-chain/src/bintide/dao.ts`, `demo-client/treasury.ts`, demo deploy (mints tGOV, launches the DAO, sends the fee to the treasury).

## D-43 Feed rebate from the treasury (13 Dec 2026)

- **Decision (the user's: "build 3–9", item 3):** whoever updates the pool's price observation may take a capped rebate from the protocol treasury, at most once per interval, with no vote. Demo: 0.5 ADA, at most every 10 minutes. Invariant T-5. The treasury script gains the parameters `observation_hash`, `rebate`, `min_interval_ms`.
- **Ordering it forced:** the treasury needs the observation's hash, the observation needs the pool, the pool reads Settings. The demo deploy launches Settings with no fee, then the pool, observation and cover, then the DAO, then sets `fee_to` = treasury through a Settings propose/apply.

## D-44 Volatility in the cover premium (13 Dec 2026)

- **Decision (item 6):** the observation keeps `vol_bps`, an exponentially weighted mean of each update's absolute price move in bps (`(7*old + move)/8`); the premium model adds `kv * vol_bps / 100`. Buying cover now references the observation. It is a model, not an actuarial rate.

## D-45 Cover-pool ADA staked (13 Dec 2026)

- **Decision (item 5):** new `cover_stake` validator; a cover pool may carry it as stake credential, and `SweepRewards` puts all rewards into the cover pool (K-6). Delegation needs the operator's signature.

## D-46 Deposits count from the next epoch (13 Dec 2026)

- **Decision (item 4):** bins carry `swept_epoch`; in a staked ADA pool, an ADA deposit must land in an epoch already swept (K-7), and a zero-reward sweep may stamp a bin (K-8). This changes K-2 (a zero sweep is now accepted, moving nothing). The SDK raises `SweepNeeded` and the deploy and tests sweep first.

## D-47 Treasury ladder (13 Dec 2026)

- **Decision (item 7):** a new DAO effect `treasury_ladder` lets a winning vote place up to `amount` of a treasury asset into named bins of a pool, as one-sided deposits, with the shares back to the treasury (T-6). It is a sell ladder the DAO decides; nobody can run it without a vote.

## D-48 Checkout cost and swap statistics (13 Dec 2026)

- **Item 8:** the checkout quote refuses when the observation's depth on the side consumed is below a floor (default twice the amount) or the observation is stale, and shows the full on-chain cost. The card-gateway comparison defaults to Paystack Nigeria's published local-card terms (1.5% + NGN 100, waived under NGN 2,500, capped at NGN 2,000, T+1 settlement), read from paystack.com/pricing on 13 Dec 2026 (VERIFIED.md); the invoice is entered in naira for that line, since BinTide does not convert naira.
- **Item 9:** the API counts swaps it built, found stale, rebuilt and failed (`GET /stats/{pair}`, dashboard card). Counted by the server since it started, not read from the chain.

## D-49 Known limit of D-46, found on preprod (13 Dec 2026)

- **Found:** the preprod demo run asked for an ADA deposit into a bin created after the deploy's reward sweep. The new bin has no stamp (`swept_epoch` 0), so the SDK asked for a sweep; the sweep must include every bin at or above the active bin (K-3), and a zero-reward sweep is refused for a bin already stamped in the epoch (K-8). So a bin created in the middle of an epoch cannot take ADA until the next epoch, which is 5 days on preprod and 10 minutes on the devnet. The devnet tests never saw it because its epochs are short.
- **Not changed:** the fix is on chain (let a zero-reward sweep keep the stamp of bins already stamped, as long as some bin in it is stale, or the reward is positive), which would mean a redeploy; it is left for after the submission. Deposits into bins that the epoch's sweep already stamped, and one-sided deposits of the quote asset, are not affected.
- **Demo:** the preprod demo's limit order uses the lowest bin above the price that this epoch's sweep already stamped.

**Fixed the same day.** A zero-reward sweep is now accepted when some bin it spends from the pool was last swept before the current epoch, so it may re-stamp the others beside it (`has_stale_bin`; tests `zero_sweep_restamps_beside_a_stale_bin_accepted`, `zero_sweep_of_only_swept_bins_rejected`). K-8 is updated.

## D-50 Discovery by pair beacon (13 Dec 2026)

- **Decision:** a new script, `discovery`, mints one beacon per announcement, named `blake2b_256(serialise((base, quote)))` and locked at that script for ever. Its datum names the pool id, seed, stake operator and reference scripts. The SDK finds a pair's pools by asking who holds that token, re-derives each pool from the seed and the Settings instance it trusts, and keeps it only if the pool NFT sits at the derived address with that pair.
- **Limit:** anyone may announce, so the chain check is the SDK's, not the minting policy's. The Settings instance and the epoch clock are still configuration. `off-chain/pools.json` remains the source for cover and observation.

## D-51 Depth floor enforced on chain (13 Dec 2026)

- **Decision:** a withdraw-zero script, `depth_guard`, refuses the whole transaction unless the pool's price observation is recent and shows at least the depth asked for within 1% on each side named. A checkout on a pool with a registered guard carries it, with the floor the quote was checked against.
- **Limit:** it protects the payer who includes it; the pool's swap validator does not require it.

## D-52 Cover terms in Settings, reserve, monthly term (13 Dec 2026)

- **Decision:** the premium weights and the two cover limits moved from the cover script's parameters into the contracts library's Settings record, so changes are delayed like the fee. A share of capital (10% in the demo) is held back: it backs no cover and cannot be withdrawn past the liabilities. A policy runs at most 30 days, one premium each, and every payout streams to its owner over 30 days (below the minimum ADA of a vesting output, the settler tops it up). The preprod Settings delay is 10 minutes.
- **Why:** the project description asks for delayed premium and limit changes, held-back reserves, monthly premiums and 30-day streaming.

## D-53 Unlock-aware liquidity (13 Dec 2026)

- **Decision:** a small launch-token feature, off chain only, on the contracts library's vesting: lock the pool's base token, show every schedule holding it (claimable, still locked, unlocking in 7 and 30 days) beside what the bids could buy now, claim what has been released, and plan a ladder of sell limit orders. No new contract.
- **Limits:** vesting shows when supply becomes transferable. It does not stop anyone selling, promises no price, and only counts tokens locked in this vesting script. It is not offered for ADA.

## D-54 Pyth as a selectable price source (13 Dec 2026)

- **Decision:** a cover policy's parameters may name Pyth (`pyth: { state_policy, base_feed_id }`). Settle and hold then read the ADA/USD price from the signed update that Pyth's own withdraw script verifies in the same transaction, require it to be no older than the policy's maximum price age, and turn it into the fixture feed's units, counting the tUSD TESTNET FIXTURE as one dollar. Without it, the TESTNET FIXTURE signed feed is read, which is what devnet uses. No Aiken dependency is added.
- **Not run on chain:** the project's Pyth key was refused ADA/USD on 13 Dec 2026 (`403 Not entitled: feed 16`), so this path is covered by unit tests over a hand-made payload only. No live signed update has been parsed. The deploy script uses Pyth only if the key returns an ADA/USD price at deploy time.
- **Limits:** only for a pool whose base asset is ADA. A real dollar token would need its own feed.

## D-55: hosted app, MCP endpoint, Markets and Vesting screens

- **Date:** 13 Dec 2026, asked for by the team.
- **Decision:** the app and API are hosted on Vercel as one function, holding only a Demeter preprod key. `POST /mcp` exposes the route table as MCP tools (stateless, `@modelcontextprotocol/sdk`): nothing signs or submits. The dashboard gets a Markets screen (odds and trades of the YES TESTNET FIXTURE; no outcome resolution) and a Vesting screen over the existing token-lock and claim routes. No contract changed.

