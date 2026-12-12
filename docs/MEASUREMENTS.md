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
| 20 | 6,063 to 6,135 | 13,521,865 to 13,824,333 | 4,809,313,582 to 4,913,375,258 | 1,705,446 to 1,733,569 |
| 23 | 6,797 to 6,869 | 15,871,651 to 16,318,117 | 5,684,988,394 to 5,843,119,685 | 1,936,460 to 1,976,791 |
| 24 | does not fit | 16,618,637 to 17,204,743 | 5,964,310,176 to 6,174,859,053 | |

Ranges are two runs with fresh wallets; the 1 to 15 bin rows are from the first run. Memory is the binding limit: about 0.7 million units per bin, while size grows only about 242 bytes per bin.

**Result:** 23 bins is the largest swap that fits; 24 needs more memory than the devnet allows. The demo pools set `max_bins_per_swap = 20` (decision D-17), and the test fails if the measured largest swap ever drops below 20.

## Bin creation at the ends of the ladder

`ladder(index)` runs only when a bin is created (decision D-4).

| Bin | Size (bytes) | Memory | Steps |
|---|---|---|---|
| index 200 | 1,196 | 513,894 | 185,342,684 |
| index -200 | 1,196 | 514,304 | 185,610,168 |

## One three-bin swap in the lifecycle test

`e2e_pool_lifecycle`: size 1,698 bytes, memory 2,167,021, steps 734,925,647, fee 564,448 lovelace.
