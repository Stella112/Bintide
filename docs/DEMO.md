# BinTide demo run

Written by `just -f off-chain/Justfile write-docs` from `off-chain/demo-run.json`, the output of `just -f off-chain/Justfile demo-run` on preprod, from the wallet `addr_test1qplxp9g2r40ycx03uprgaxtfdj7l4r39q32yvytae7q4g4tnd4zdtdmjhce056q6h85zx0qsm5garjq0kj8mkl7jqltqtr9fa2`. Each transaction was built through the SDK's public actions (the prediction-market trade through the demo client), signed by that wallet and confirmed on chain before the next step.

tUSD, tYES and the price feed are TESTNET FIXTUREs. Range Cover is on-chain parametric cover: it pays a formula; it is not insurance and is not audited.

| # | Step | Transaction | What happened |
|---|---|---|---|
| 1 | swap | `c3782fe036d4ee471bbf379056fd1462d1b2069fa76a116a46c096924408c6c3` | paid 20 tUSD (TESTNET FIXTURE), received 48.622227 ADA across 1 bins, fee 0.06 tUSD |
| 2 | observation update | `4dfbfbd53cf65dddfe9fa4afb55895197e5be195bef7d47e2dc834ed86686150` | time-weighted price observation, last price 0.410100501251 tUSD per ADA |
| 3 | limit order | `25ba821aa51439b186b4c32032a03afca220ade60ff3908010a7fc29318b51f9` | 5 ADA offered in bin 5 (price 0.410100501251 tUSD per ADA) |
| 4 | publish fixture price | `8231e224c223e1de1eecd7dcd680e8b7d280c2ea7f514866b34b0ed35ed6b331` | TESTNET FIXTURE signed price 0.410100501251 tUSD per ADA (the pool's observed price) |
| 5 | buy cover | `3a7d221221911bf7f3bebcc2f7938c72f84719a235250200fecd35ccf53a3b5d` | cap 5 ADA, 80% of the shortfall, 7 days, premium 0.115 ADA, bins 0 to 2 |
| 6 | settle cover | `77e1209bfe09fbd00a1b482420eea6ff484eaba5bc7a478a0bf37a87434b065d` | hold value 58.98498 ADA, redemption 58.98498 ADA, payout 0 ADA (the formula's result) |
| 7 | buy cover (left active) | `7827b47c59eb92ee4ab4c59b6282859c52648c5a6625504d886c499d45fd4f74` | cap 5 ADA, 7 days, premium 0.1525 ADA, bins 3 to 5 |
| 8 | prediction market: buy YES | `65cbb7c79755201cc71345b872a4cd9436b79073f32f699c8b805d495a346b9a` | 6 tUSD for 11.785452 tYES (TESTNET FIXTUREs); probability 50% -> 55% |
