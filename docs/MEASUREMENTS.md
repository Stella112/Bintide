# BinTide measurements

Every number here is copied from test output on a Yaci DevKit devnet (yaci-devkit 0.12.0, in the build container described in `DECISIONS.md` D-16). The test is `e2e_measure_bin_cap` in `off-chain/src/bintide/pool.integration.test.ts`; it prints each line below with the prefix `[measure]`. Re-run it with:

```
cd off-chain && INDEXER_URL=http://localhost:8080/api/v1/ npx vitest run src/bintide/pool.integration.test.ts -t e2e_measure_bin_cap
```

## Limits

| Limit | Devnet (read by the test from the devnet) | Preprod (`VERIFIED.md`, from Koios) |
|---|---|---|
| Transaction size | 16,384 bytes | 16,384 bytes |
| Execution memory per transaction | 16,500,000 | 17,500,000 |
| Execution steps per transaction | 10,000,000,000 | 10,000,000,000 |

The devnet memory limit is the lower one, so the bin cap is set against it.

## Swap cost by number of bins (2026-12-12)

A BuyBase swap that empties `k - 1` bins and buys 1 ADA from the `k`th. Every bin holds 3 ADA. Each swap is built (scripts evaluated) and not submitted.

| Bins | Size (bytes) | Memory | Steps | Fee (lovelace) |
|---|---|---|---|---|
| 1 | 1,543 | 862,147 | 295,279,022 | 450,638 |
| 3 | 2,023 | 2,024,105 | 687,321,098 | 567,069 |
| 5 | 2,507 | 3,200,893 | 1,093,065,913 | 685,520 |
| 10 | 3,715 | 6,425,335 | 2,223,248,634 | 1,006,209 |
| 15 | 4,925 | 9,914,917 | 3,477,086,225 | 1,351,199 |
| 20 | 6,063 to 6,135 | 13,521,865 to 14,108,329 | 4,809,313,582 to 5,014,624,596 | 1,705,446 to 1,754,176 |
| 22 | 6,556 | 15,770,545 | 5,632,247,868 | 1,916,220 |
| 23 | 6,797 to 6,869, or does not fit | 15,871,651 to 16,506,443 | 5,684,988,394 to 5,907,228,702 | 1,936,460 to 1,976,791 |
| 24 | does not fit | 16,618,637 to 17,204,743 | 5,964,310,176 to 6,174,859,053 | |

Ranges cover three runs, each with a fresh wallet; the 1 to 15 bin rows are from the first run and the 22 bin row from the third (the phase 2 gate on a fresh clone). Memory differs by up to about 4% between runs: the validators scan the transaction's inputs, and how many inputs the wallet contributes varies. Memory is the binding limit: about 0.7 million units per bin, while size grows only about 242 bytes per bin.

**Result:** the largest swap that fits is 23 bins in two runs and 22 in the third (23 needed 16,506,443, just over the devnet's 16,500,000). The demo pools set `max_bins_per_swap = 20` (decision D-17), and the test fails if the measured largest swap ever drops below 20.

## Bin creation at the ends of the ladder

`ladder(index)` runs only when a bin is created (decision D-4).

| Bin | Size (bytes) | Memory | Steps |
|---|---|---|---|
| index 200 | 1,196 | 513,894 to 568,124 | 185,342,684 to 205,751,232 |
| index -200 | 1,196 | 514,304 to 568,534 | 185,610,168 to 206,018,716 |

## One three-bin swap in the lifecycle test

`e2e_pool_lifecycle`: size 1,698 bytes, memory 2,167,021, steps 734,925,647, fee 564,448 lovelace.

## Price observation (phase 4)

From `e2e_observation_updates` on the Yaci devnet, 2026-12-12 (a scratch run and the phase 4 gate run; the 4-bin rows vary by under 0.5% between them, the table shows the scratch run). The observation script is attached in full to each transaction (3,096 bytes), not used as a reference script.

| Transaction | Bins referenced | Size (bytes) | Memory | Steps | Fee (lovelace) |
|---|---|---|---|---|---|
| Create | 4 | 4,095 | 1,600,073 | 512,331,355 | 469,489 |
| Update | 4 | 4,103 | 1,693,829 | 543,278,381 | 477,482 |
| Update | 21 (the most: every bin within `k_far = 10`) | 4,733 | 8,324,102 to 8,340,356 | 2,496,684,312 to 2,499,944,328 | 1,028,609 to 1,029,782 |

The largest update uses about 50% of the devnet's memory limit (16,500,000) and 25% of its step limit, so `k_far = 10` fits with room to spare.

## Range Cover (phase 6)

From `e2e_cover_payout` on the Yaci devnet, 2026-12-12 (scratch run). The cover script (7,414 bytes) is attached in full to each transaction.

| Transaction | Size (bytes) | Memory | Steps | Fee (lovelace) |
|---|---|---|---|---|
| Create cover pool | 8,234 | 87,960 | 33,769,318 | 529,852 |
| Underwriter deposit | 8,332 | 239,353 | 77,837,994 | 546,076 |
| Buy cover (1 bin) | 8,574 | 644,998 | 220,031,553 | 590,382 |
| Settle (1 bin) | 8,468 | 935,204 | 368,917,628 | 613,198 |

The payout in that run: hold 9,997,500, redeem 9,546,205, shortfall 441,295, deductible 10,000, at 80%: 353,036 lovelace, equal to the value the test computes from the chain's bin and the feed price.

## Devnet reliability (known issue)

On the 1.5-CPU container used for the gates (on a 2-core VPS that also runs other services), the Yaci devnet has failed five times across phases 2 to 5 without any test assertion failing: the indexer (Yaci Store) stopped syncing (at block 7 twice, at block 10 once, at block 4 once), and the faucet returned "Topup failed" (HTTP 500), once leaving a test hung until its timeout, once failing four tests in setup. Since phase 5 the devnet tests retry a refused top-up (6 tries, 5 s apart); only the funding is retried. At the phase 6 gate a new failure appeared: a faucet top-up never answered, and `e2e_shared_bin_limit_orders` hung in setup until its 900 s timeout (run 1 of that gate hung the same way, and run 2 stopped when the indexer stalled at block 7). Since then each top-up attempt also has a 90 s deadline before it is retried. Each time, a clean restart (removing `~/.yaci-cli/local-clusters` and the store logs) and a rerun passed.

**Cause found on 13 Dec 2026.** A probe logging the node's tip and the indexer's latest block every 30 s showed the node forging on (block 2061, slot 3852) while Yaci Store stayed at slot 3599, the last slot before the epoch-6 boundary at 3600, for six minutes. Its log shows the epoch-6 jobs (stake snapshot, DRep distribution, reward calculation in 45 ms) finishing at 04:59:12, and no block fetched after. It is intermittent: the long staking test crossed about six boundaries without it. Killing the store and starting it again with the same command resumed it from its cursor: the next probe had it at the node's tip (block 2182). A second, rarer start-up variant: the store's cursor stays at slot 0 from the start (`devnet-test.sh` already fails clearly on that one: the indexer never catches up within 150 s).

**Mitigation.** `devnet/scripts/indexer-watchdog.mjs`, started by `devnet-test.sh` once the devnet is ready and stopped at teardown: every 20 s it compares the two, and when the indexer trails by more than 20 blocks on two checks in a row it restarts Yaci Store and prints `indexer-watchdog: ... restarted Yaci Store` to the test output. It changes no test and no timeout. Each restart in a run is visible in that run's log.

