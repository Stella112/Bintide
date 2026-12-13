# BinTide demo run

Written by `just -f off-chain/Justfile write-docs` from `off-chain/demo-run.json`, the output of `just -f off-chain/Justfile demo-run` on preprod, from the wallet `addr_test1qplxp9g2r40ycx03uprgaxtfdj7l4r39q32yvytae7q4g4tnd4zdtdmjhce056q6h85zx0qsm5garjq0kj8mkl7jqltqtr9fa2`. Each transaction was built through the SDK's public actions (the prediction-market trade through the demo client), signed by that wallet and confirmed on chain before the next step.

tUSD, tYES and the price feed are TESTNET FIXTUREs. Range Cover is on-chain parametric cover: it pays a formula; it is not insurance and is not audited.

| # | Step | Transaction | What happened |
|---|---|---|---|
| 1 | swap | `89b8bc8e2c07caa54788b9fc5a832eaf958631d609a10fe2dfa0f809498f0685` | paid 20 tUSD (TESTNET FIXTURE), received 49.653221 ADA across 3 bins, fee 0.060002 tUSD |
| 2 | observation update | `4b0dc74f73587c13d53c686237ed1f36aa3837542167e6c67d3f3a31af2dfe0b` | time-weighted price observation, last price 0.40401 tUSD per ADA |
| 3 | limit order | `4c46f507eba871e84d48781f9cb72389dff09321426a25f293ff7c4565a41983` | 5 ADA offered in bin 2 (price 0.40401 tUSD per ADA) |
| 4 | publish fixture price | `eff6cd179d71043d7cb76b2b3c9015d8858147c7c36ec7b8ce3d3b33eadcc48b` | TESTNET FIXTURE signed price 0.40401 tUSD per ADA (the pool's observed price) |
| 5 | buy cover | `9e093f612a696ff4cb6706fecf0a49e909167eeebd4c557d53970a05ec9e6e39` | cap 5 ADA, 80% of the shortfall, 7 days, premium 0.152 ADA, bins 0 to 2 |
| 6 | settle cover | `6b686084be37d3e8b71b51eea30ce0d8d469b43dd7f7442966607fd92f42eb81` | hold value 64.843053 ADA, redemption 64.843053 ADA, payout 0 ADA (the formula's result) |
| 7 | buy cover (left active) | `20888afa28afb39b626dc000b30562fe7c06339d6aa718dd0345d97a0c68de46` | cap 5 ADA, 7 days, premium 0.127 ADA, bins 3 to 5 |
| 8 | prediction market: buy YES | `d646d9d6cfc47adeeb9fcdfabfc2a2a805a1b1ab5f870527a2f71b87c30001a9` | 6 tUSD for 11.785452 tYES (TESTNET FIXTUREs) |
| 9 | token unlock schedule | `06037808092f74224cf62dad9d65a087e7d185468f1745ef792cf2aead00b2b8` | 5 tYES (TESTNET FIXTURE) in the library's vesting; probability 50% -> 55% |
