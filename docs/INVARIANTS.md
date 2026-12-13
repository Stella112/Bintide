# BinTide invariants

Status: **approved by the team on 2026-12-12** (phase 1 gate); validator review by the Aiken engineer continues alongside phase 2. This is the reviewer's checklist for every validator: each invariant names the validator that enforces it and the test that must prove it. Tests are written as attempts to break the contract. A planned test name is a commitment, not evidence; `docs/SECURITY.md` tracks which tests exist and pass. In phase 2 three planned S-2 tests were each split into an accepted control and a rejected attack, and the names above were updated to match.

Section references are to `docs/DESIGN.md`.

## Pool and bins

| ID | Invariant | Enforced by | Planned test(s) |
|---|---|---|---|
| P-1 | A pool NFT can be minted only once per pool, by spending `seed`. | `pool_policy` | `create_pool_requires_seed`, `create_pool_mints_exactly_one_nft` |
| P-2 | A beacon can be minted only for an index in `[min_index, max_index]` whose bit in `bins` is clear, together with setting that bit. One bin per index, ever. | `pool_policy`, `pool_spend` (pool state) | `create_bin_twice_same_index_rejected`, `create_bin_out_of_range_rejected`, `create_bin_must_set_bit` |
| P-3 | A bin is created with `price_num = ladder(index)`; no bin can exist at a price off the ladder. | `pool_policy` | `create_bin_wrong_price_rejected`, `ladder_matches_sdk_vectors` |
| P-4 | A bin's continuing output keeps the same address, the same single beacon, no other token of `pool_id`, and the same `index` and `price_num`. | `pool_spend` (deposit, withdraw), `swap` | `bin_output_wrong_address_rejected`, `bin_output_extra_pool_token_rejected`, `bin_output_changed_price_rejected` |
| P-5 | Reserves are read from the value, never the datum (the datum holds none). A UTxO at the pool address without the beacon is not a bin. | `pool_spend`, `swap` | `utxo_without_beacon_not_accepted_as_bin`, `fake_beacon_from_other_policy_rejected` |
| P-6 | Pool configuration fields never change after creation; `bins` bits are only ever set, never cleared. | `pool_spend` (pool state), `swap` | `pool_state_config_change_rejected`, `pool_state_bit_clear_rejected` |
| P-7 | Each continuing output records `prev_input = Some(own input reference)`. One output never settles two inputs, and two inputs never share one output. | `pool_spend`, `swap` | `double_satisfaction_two_bins_one_output_rejected`, `double_satisfaction_wrong_prev_input_rejected` |
| P-8 | The pool-state UTxO can be spent only for a swap (validated by `swap`) or a bin creation. | `pool_spend` | `pool_state_spend_other_redeemer_rejected` |
| P-9 | The pool state has no stake credential; no UTxO of the pool can acquire or change one after creation. | `pool_policy` (creation), `pool_spend`, `swap` (address equality) | `stake_credential_cannot_be_redirected`, `create_pool_with_stake_credential_rejected` |
| P-10 | (D-40) A new bin's address is fixed by `pool_spend`'s parameters: the pool state's payment credential, with the pool's `stake` script as stake credential for a staked pool and none otherwise. Nobody, the pool creator included, chooses it. | `pool_spend` (AddBin) | `staked_pool_bin_at_staked_address_accepted`, `staked_pool_bin_without_stake_credential_rejected`, `staked_pool_bin_with_someone_elses_stake_rejected`, `unstaked_pool_bin_at_staked_address_rejected` |

## Swaps

| ID | Invariant | Enforced by | Planned test(s) |
|---|---|---|---|
| S-1 | A `Swap` spend of a pool UTxO is valid only if the `swap` script ran (withdraw-0 credential present). | `pool_spend` via `authorization.is_authorized` | `swap_without_withdraw_zero_rejected` |
| S-2 | Per bin, the pool receives at least the fixed-price amount after the fee: BuyBase `d_out * price_num <= (d_in - f) * PRICE_SCALE`; SellBase `d_out * PRICE_SCALE <= (d_in - f) * price_num`; `f = ceil(d_in * fee_bps / 10000)`. | `swap` | `swap_underpays_first_bin_by_one_unit_rejected`, `swap_underpays_last_bin_by_one_unit_rejected`, `sell_base_underpays_by_one_unit_rejected`, `swap_fee_rounding_one_unit_accepted`, `swap_fee_rounding_one_unit_short_by_one_rejected`, `swap_largest_amounts_accepted`, `swap_largest_amounts_short_by_one_rejected`, `swap_fee_stays_in_bin` |
| S-3 | A swap starts at `active_index`, spends every existing bin up to its last bin in its direction, and every bin but the last ends with none of the taken asset. No bin with liquidity at a better price is skipped. | `swap` | `swap_skipping_bin_with_liquidity_rejected`, `swap_not_starting_at_active_rejected`, `swap_over_missing_index_accepted` |
| S-4 | A swap uses at most `max_bins_per_swap` bins. | `swap` | `swap_over_bin_cap_rejected` |
| S-5 | After a swap, `active_index` equals the last bin spent, and nothing else in the pool state changes. | `swap` | `swap_wrong_new_active_rejected` |
| S-6 | A bin's value changes only in base and quote during a swap; min-UTxO `bin_rent` is never paid out. | `swap` | `swap_takes_bin_rent_rejected`, `swap_changes_other_asset_rejected` |
| S-7 | Zero amounts, one-unit amounts and the largest amounts neither pass wrongly nor divide by zero. | `swap`, `pool_spend` | `swap_zero_amount_rejected`, property tests `swap_never_loses_value`, `swap_minimum_payment_is_exact` |
| S-8 | Swaps are refused while Settings `pause_protocol = True`. | `swap` | `swap_while_paused_rejected` |
| S-9 | (D-39) A swap pays the treasury (outputs whose payment credential is Settings' `fee_to`) at least `ceil(paid_in * rate / 10000)` of the input asset, where `paid_in` is what the bins received and `rate` is Settings' `protocol_fee_bps` kept within 0 to 100 (1%). With a rate of 0 nothing is required. | `swap` | `protocol_fee_paid_exactly_accepted`, `protocol_fee_short_by_one_rejected`, `protocol_fee_missing_rejected`, `protocol_fee_to_another_key_rejected`, `protocol_fee_in_the_wrong_asset_rejected`, `protocol_fee_split_over_outputs_accepted`, `protocol_fee_rate_capped_at_one_percent`, `protocol_fee_sell_side_in_lovelace_accepted`, `protocol_fee_sell_side_short_rejected`, `protocol_fee_zero_rate_needs_nothing` |

## Shares, deposits, withdrawals

| ID | Invariant | Enforced by | Planned test(s) |
|---|---|---|---|
| H-1 | Share tokens of bin `i` are minted or burned only in a transaction that spends bin `i`, and `total_shares` changes by exactly the amount minted or burned (plus `locked_shares` on a bin's first deposit). | `pool_policy`, `pool_spend` | `mint_shares_without_bin_rejected`, `mint_more_shares_than_datum_change_rejected` |
| H-2 | Deposit shares are `floor(total_shares * dV / V)`, at least 1; the first deposit gives `floor(dV / PRICE_SCALE) - locked_shares > 0` tokens and needs `dV >= min_first_deposit`. | `pool_spend` | `deposit_shares_rounded_down`, `deposit_zero_shares_rejected`, `first_deposit_below_minimum_rejected` |
| H-3 | The locked first-deposit shares are never minted, so they can never be withdrawn; a tiny first deposit followed by a donation cannot inflate the share price. | `pool_spend` | `withdraw_all_tokens_leaves_locked_shares`, `first_deposit_inflation_attack_fails` |
| H-4 | A withdrawal returns at most `floor(x * s / total_shares)` base and `floor(y * s / total_shares)` quote. | `pool_spend` | `withdraw_more_than_proportional_rejected`, `withdraw_rounding_one_share` |
| H-5 | Side rule: above `active_index` only base may be deposited, below only quote, at the active bin either. | `pool_spend` (pool state as reference input) | `deposit_wrong_side_rejected`, `limit_order_deposit_above_active_accepted` |
| H-6 | Withdrawals never read Settings, so a pause can never block one. | `pool_spend` | `withdraw_while_paused_accepted` |
| H-7 | Deposits and bin creation are refused while paused. | `pool_spend`, `pool_policy` | `deposit_while_paused_rejected`, `create_bin_while_paused_rejected` |
| H-8 | (D-40) A sweep only adds lovelace to a bin (same address, same datum but `prev_input`, every other asset unchanged), and only while the pool's `stake` script runs. | `pool_spend` (Sweep) | `sweep_adds_lovelace_accepted`, `sweep_without_the_stake_script_rejected`, `sweep_taking_lovelace_out_rejected`, `sweep_changing_tusd_rejected`, `sweep_changing_shares_rejected`, `sweep_moving_the_bin_rejected`, `sweep_on_an_unstaked_pool_rejected` |
| T-1 | (D-42) A treasury UTxO is spent only in a transaction that closes exactly one proposal of the DAO with `EndProposal { winner: Some(w) }` and runs `w` as a withdrawal. | `treasury` | `treasury_spend_in_an_executed_poll_accepted`, `treasury_spend_without_a_poll_rejected`, `treasury_spend_poll_closed_without_winner_rejected`, `treasury_spend_winner_not_run_rejected`, `treasury_spend_poll_not_closing_rejected`, `treasury_spend_imposter_poll_rejected`, `treasury_spend_two_polls_rejected` |
| T-2 | The payout effect runs only as the winner; it pays `to` at least `lovelace` (more than 0) and returns everything else the treasury inputs held to the treasury's own address, with no stake credential. | `treasury_payout` | `payout_pays_and_returns_the_rest_accepted`, `payout_short_by_one_rejected`, `payout_taking_more_ada_rejected`, `payout_taking_tokens_rejected`, `payout_change_with_a_stake_credential_rejected`, `payout_when_keep_won_rejected`, `payout_outside_a_poll_rejected`, `payout_of_zero_rejected` |
| T-3 | When "keep" wins, no treasury input may be spent in the closing transaction. | `treasury_keep` | `keep_without_treasury_inputs_accepted`, `keep_spending_the_treasury_rejected`, `keep_when_payout_won_rejected` |
| T-4 | Anyone may register an effect's reward account; no other certificate. | `treasury_payout`, `treasury_keep` | `effect_registration_by_anyone_accepted`, `effect_deregistration_rejected` |
| K-1 | (D-40) Only a pool whose base asset is ADA sweeps rewards. | `stake` | `sweep_of_a_non_ada_pool_rejected` |
| K-2 | A sweep moves a reward of zero or more into bins that hold ADA; a zero sweep moves no lovelace (it only stamps the epoch, K-8). Changed by D-46: a zero sweep was rejected before. | `stake` | `sweep_of_nothing_accepted_here`, `sweep_of_nothing_taking_lovelace_rejected` |
| K-3 | A sweep includes every existing bin at or above the active bin, and only those (bins below hold only the quote asset). | `stake` | `sweep_leaving_out_a_bin_rejected`, `sweep_into_a_bin_below_active_rejected` |
| K-4 | The bins get the whole reward, each at least `reward * its ADA / all their ADA` (rounded down; the remainder to any of them). | `stake` | `sweep_by_ada_share_accepted`, `sweep_leftover_to_another_bin_accepted`, `sweep_unfair_split_rejected`, `sweep_keeps_part_of_the_reward_rejected` |
| K-5 | Anyone may register the stake credential; delegating, vote delegation and deregistering need the operator's signature. No certificate moves a bin's ADA. | `stake` | `register_by_anyone_accepted`, `delegate_without_operator_rejected`, `delegate_by_operator_accepted`, `deregister_without_operator_rejected` |
| K-6 | (D-45) The cover pool's stake rewards all go into the one cover pool UTxO (`SweepRewards`): the withdrawal is present, lovelace only grows, the datum and every other asset stay, nothing is minted. Registering the cover's stake credential is open; other certificates need the operator. A cover pool may be staked only to a script, never a key. | `cover`, `cover_stake` | `cover_sweep_accepted`, `cover_sweep_without_withdrawal_rejected`, `cover_sweep_changing_shares_rejected`, `cover_sweep_releasing_reserve_rejected`, `cover_sweep_minting_rejected`, `cover_sweep_taking_capital_rejected`, `cover_sweep_unstaked_pool_rejected`, `create_staked_cover_pool_accepted`, `create_cover_pool_staked_to_a_key_rejected`, and the `cover_stake` tests |
| K-7 | (D-46) In a staked ADA pool, a deposit adding ADA needs a finite upper validity bound in an epoch no later than the bin's `swept_epoch`: ADA deposited counts only from the next reward sweep, so it cannot take rewards earned before it. | `pool_spend` | `staked_deposit_after_this_epochs_sweep_accepted`, `staked_deposit_before_this_epochs_sweep_rejected`, `staked_deposit_valid_into_the_next_epoch_rejected`, `staked_deposit_without_an_upper_bound_rejected`, `staked_deposit_keeping_the_stamp_required`, `unstaked_pool_deposit_needs_no_sweep` |
| K-8 | A sweep stamps each bin with the epoch of its lower validity bound, never a later one; a zero-reward sweep is allowed only when some bin of the pool spent in it was not yet stamped this epoch (D-49). | `pool_spend` | `zero_sweep_stamps_a_stale_bin_accepted`, `zero_sweep_twice_in_an_epoch_rejected`, `zero_sweep_restamps_beside_a_stale_bin_accepted`, `zero_sweep_of_only_swept_bins_rejected`, `sweep_stamping_a_later_epoch_rejected` |
| T-5 | (D-43) Without a vote, a treasury UTxO may give at most `rebate` lovelace to a transaction that updates the named price observation (its NFT stays under `observation_hash`) at least `min_interval_ms` after the previous update; everything else returns to the treasury. | `treasury` | the `feed_rebate_*` tests |
| T-6 | (D-47) The ladder effect runs only as the winner; at most `amount` of the asset leaves the treasury, the approved bins' reserves of it grow by at least that, and the shares minted and all else return to the treasury. | `treasury_ladder` | the `ladder_*` tests |

## Price observation (phase 4, DESIGN §11; approved 2026-12-12)

| ID | Invariant | Enforced by | Planned test(s) |
|---|---|---|---|
| O-1 | `cumulative' = cumulative + last_price * (now - last_update)` and `last_update' = now`, where `now` is the validity interval's lower bound | `observation` | `update_wrong_cumulative_rejected`, `update_accepted` |
| O-2 | The validity interval has two finite bounds at most `max_window_ms` apart, and `now > last_update` | `observation` | `update_wide_interval_rejected`, `update_widest_interval_accepted`, `update_unbounded_interval_rejected`, `update_time_backwards_rejected` |
| O-3 | `last_price'` is the ladder price of the pool's current `active_index`, read from the pool state found by the pool NFT | `observation` | `update_wrong_price_rejected`, `update_without_pool_state_rejected` |
| O-4 | Every existing bin within `k_far` of the active index is referenced, found by this pool's beacon; the four depths are the sums of their reserves | `observation` | `update_missing_bin_rejected`, `update_bins_from_other_pool_rejected`, `update_ignores_bins_beyond_k_far`, `update_wrong_depth_rejected` |
| O-5 | The observation continues at the same address with the same value; the datum's `pool_id` never changes | `observation` | `update_moves_value_rejected`, `update_redirected_rejected`, `update_changes_pool_rejected`, `update_fake_observation_rejected` |
| O-6 | The NFT is minted once, by spending `seed`, into one output at the validator's own address with no stake credential and `cumulative = 0` | `observation` (mint) | `create_observation_accepted`, `create_observation_without_seed_rejected`, `create_observation_nonzero_cumulative_rejected`, `create_observation_two_nfts_rejected`, `create_observation_with_stake_credential_rejected`, `create_observation_elsewhere_rejected` |

## Range Cover contracts (phase 6, DESIGN §13; approved 2026-12-12)

| ID | Invariant | Enforced by | Planned test(s) |
|---|---|---|---|
| V-1 | A price is used only with a valid feed signature, for this pool's pair, no older than `max_price_age_ms` before the validity interval's start, in a bounded interval at most `max_window_ms` wide | `price_source.read` | `price_stale_rejected` (valid signature, old price), `price_bad_signature_rejected`, `price_wrong_pair_rejected`, `price_unbounded_interval_rejected` |
| V-2 | Covered shares stay locked in the policy UTxO until it settles; only Settle releases them, to the owner | `cover_policy` | `locked_shares_cannot_be_withdrawn`, `settle_returns_shares_to_owner` |
| V-3 | Shares back at most one policy: they are physically locked in one UTxO, and the NFT is minted once per cover-pool spend | `cover_policy` mint | `same_shares_two_policies_rejected`, `two_policy_nfts_rejected` |
| V-4 | `payout == min(cap, cover_bps * max(0, hold - redeem - deductible) / 10000)`, with values computed on chain from bins and the price | `cover_policy` | `payout_above_formula_rejected`, `payout_above_cap_rejected`, `payout_exact_accepted` |
| V-5 | Divergence beyond `divergence_bps`, or depth below `depth_floor`, moves the policy to Held with no payout; it settles when the condition clears or after `grace_ms` | `cover_policy` | `divergence_holds`, `low_depth_holds`, `held_settles_after_grace`, `held_settles_when_clear`, `held_payout_before_grace_rejected` |
| V-6 | Settlement burns the policy NFT, so a policy settles once; after `term_end` anyone may settle it, with the payout still going to the owner | `cover_policy` | `settle_twice_rejected`, `settle_after_term_by_anyone_pays_owner`, `settle_before_term_by_stranger_rejected` |
| V-7 | Underwriters cannot withdraw capital that backs active policies: `capital after >= reserved` | `cover_pool` | `withdraw_reserved_capital_rejected`, `withdraw_free_capital_accepted` |
| V-8 | A purchase pays at least the premium formula's result, and keeps `reserved <= capital` and `reserved <= max_total_cover` | `cover_pool`, `cover_policy` | `premium_below_formula_rejected`, `cover_over_capacity_rejected` |
| V-9 | No underwriter or admin key, and no pause, can block a valid settlement | `cover_pool` | `settle_needs_no_underwriter_signature`, `settle_while_paused_accepted` |
| V-12 | Per-term cap: the cover sold in one period of `period_ms` never exceeds `max_cover_per_period`; the cover pool's datum records the period and the amount sold, and a purchase that understates it is rejected | `cover` | `per_term_cap_exceeded_rejected`, `per_term_cap_sold_must_be_recorded`, `per_term_cap_new_period_starts_from_zero`, `per_term_cap_first_sale_of_period_accepted` |
| V-13 | Streamed payouts: a positive payout of at least `vest_min` must go to the contracts library's linear vesting script, releasing exactly the payout to the owner from the settlement time over `vest_ms`, with the owner as locker; paying it directly, to someone else, at another script, over a shorter schedule or short of the payout is rejected | `cover` | `payout_streamed_through_vesting_accepted`, `payout_paid_directly_when_it_must_vest_rejected`, `payout_vesting_to_someone_else_rejected`, `payout_vesting_at_another_script_rejected`, `payout_vesting_too_short_rejected`, `payout_vesting_short_of_payout_rejected`, `payout_below_vest_min_paid_directly` |
| V-11 | A policy's `entry_base` and `entry_quote` equal what its locked shares redeem at purchase, computed on chain from the bins, so a buyer cannot state an inflated starting value (found while implementing; strictly tightens the approved design) | `cover` | `entry_inflated_rejected`, `buy_accepted` |
| V-10 | Underwriter shares are minted and burnt only with the matching change in capital, rounded in the pool's favour | `cover_pool` | `underwriter_deposit_shares_rounded_down`, `underwriter_mint_without_deposit_rejected` |
| V-14 | (D-52) The premium weights, total cover cap and per-period cap are read from the Settings UTxO; a purchase without it, or under its formula, is rejected | `cover` | `premium_weights_come_from_settings`, `buy_without_settings_rejected`, `cover_over_capacity_rejected` |
| V-15 | (D-52) The held-back share of capital neither backs cover nor leaves past the liabilities | `cover` | `held_back_reserve_limits_cover` |
| V-16 | (D-52) A policy runs no longer than the maximum term | `cover` | `term_longer_than_the_maximum_rejected` |
| V-17 | (D-54) A Pyth-priced policy reads the price only from the update that the withdraw script named in the Pyth state is run with in the same transaction; a stale update, another feed or a missing script is rejected. Unit tests only, over a hand-made payload | `cover`, `pyth` | `pyth_price_read_from_the_verified_update`, `stale_pyth_price_rejected`, `pyth_update_without_pyths_own_script_rejected`, `another_feed_rejected` |
| B-1 | (D-50) A pair beacon is minted one at a time, named by the pair, into its own script, only beside a pool state holding that pair; it never moves or burns | `discovery` | `announce_accepted`, `name_not_the_pair_rejected`, `pair_the_pool_does_not_hold_rejected`, `without_the_pool_state_rejected`, `beacon_kept_elsewhere_rejected`, `two_beacons_rejected`, `burn_rejected` |
| G-1 | (D-51) A transaction carrying the depth guard fails unless the pool's observation is recent and meets both floors | `depth_guard` | `depth_met_accepted`, `thin_bid_side_rejected`, `thin_ask_side_rejected`, `stale_observation_rejected`, `another_pools_observation_rejected` |
| M-1 | Property: a deposit never lowers the value behind a share, and one share over the proportional amount is refused | `pool_spend` | `deposit_never_lowers_share_value` |
| M-2 | Property: a bin's value at its price never falls across any sequence of swaps | `swap` | `bin_value_is_conserved_across_any_sequence_of_swaps` |

## Range Cover pure functions (tier 1 scope)

| ID | Invariant | Enforced by | Planned test(s) |
|---|---|---|---|
| C-1 | `payout <= cap` and `payout <=` the formula result, rounded down. | `cover_math.payout` | `payout_no_loss`, `payout_loss_below_deductible`, `payout_loss_above_cap`, `payout_fees_exceed_loss`, `payout_rounding_one_unit` |
| C-2 | `premium` is a pure integer function of range width, term, distance and utilisation, monotonic in each as stated in decision D-11. | `cover_math.premium` | `premium_worked_example`, `premium_monotonic_*` (4), `premium_rounding_up`; off-chain mirror `cover.test.ts` |

## End-to-end (devnet)

| ID | Path | Planned test |
|---|---|---|
| E-1 | Create pool, create bins, deposit, multi-bin swap, withdraw with fees earned | `e2e_pool_lifecycle` |
| E-2 | Two competing swaps against the same pool state: exactly one lands, and the SDK rebuilds and lands the other | `e2e_competing_swaps_rebuild` |
| E-3 | Largest swap that fits the transaction and execution limits, used to set `max_bins_per_swap` | `e2e_measure_bin_cap` |
| E-4 | Pause blocks swaps and deposits but not withdrawals | `e2e_pause_semantics` |
| E-5 | Two providers share a limit order above the price, a third order sits below it; a buy fills the shared bin in part, a sell crosses it back and fills the order below; each provider withdraws their proportional share with the fees earned, and the locked shares stay | `e2e_shared_bin_limit_orders` |
| E-6 | Create an observation, swap to move the price, update it twice; each cumulative value equals the formula computed independently in the test | `e2e_observation_updates` |
| E-7 | Two swaps quoted on one state: the second transaction built from it is rejected by the ledger; the SDK refuses to build from the stale quote, then rebuilds it against the new state and it lands with the quoted output | `e2e_competing_swaps_rebuild` |
| E-8 | The demo client, importing only the SDK's public entry, discovers its market, reads the odds, quotes, builds and submits a trade, and looks up a position | `e2e_demo_client` |
| E-9 | Underwrite, buy cover on a position, move the price with a swap, settle; the payout equals the formula computed independently in the test, and (D-38) it vests to the owner at the contracts library's vesting script, the schedule releasing exactly the payout over one day | `e2e_cover_payout` |
| E-12 | Settings with a 30 bps protocol fee to a treasury key and a staked pool: bins at the staked address, stake script registered and delegated to the devnet's stake pool; a buy pays the treasury exactly 30_000 tUSD and a sell 15_000 lovelace (in a 1 ADA output); a sweep with no rewards is refused | `e2e_protocol_fee_and_staking` |
| E-13 | Long (`BINTIDE_LONG_E2E=1`): delegated bins earn devnet rewards; the sweep gives every bin at or above the active bin at least its ADA share and the bins the whole reward | `e2e_staking_rewards` |
| E-14 | (D-41) The launch client puts a tYES ladder in bins 1 and 2, locks the shares in the library's vesting for 30 days; the buyer's check finds the lock with every share still locked and the team's wallet without them | `e2e_launch_client` |
| E-15 | (D-42) Demo deployment with short DAO stages and a 30 bps fee: a buy and a sell pay their fee to the treasury script; spending it without a poll fails; the treasury client locks tGOV in two positions, proposes paying 2 ADA to a new key, accepts, votes "pay" with 600 tGOV, ends voting, tallies and closes: the key gets exactly 2 ADA and the treasury keeps the rest, tUSD included | `e2e_dao_treasury` |
| E-16 | (D-43, D-47) Demo deployment, rebate 0.5 ADA per 60 s: a feed update after the interval takes exactly 0.5 ADA from the treasury with no vote, and none is offered straight after; a DAO vote ladders 4 tUSD of the treasury into the two bins below the price: the treasury loses exactly 4 tUSD, the bins gain exactly 4 tUSD, and the treasury holds their share tokens | `e2e_treasury_feed_and_ladder` |
| E-17 | (D-45) Long (BINTIDE_LONG_E2E=1): the demo cover pool, delegated to the devnet pool, earns rewards; the sweep puts the whole reward into the cover pool and empties the reward account | `e2e_cover_staking_rewards` |
| E-18 | (D-50, D-51) Demo deployment: with no registry, the SDK finds the ADA/tUSD pool from its pair beacon; a checkout carrying the depth guard pays; the same checkout with a floor above the observed depth is refused | `e2e_discovery_and_depth_floor` |
| E-11 | The checkout pays a second address exactly the invoice in one swap; the flat-pool comparison, alerts and rebalance preview answer over HTTP; the lender client values collateral at the fixture price, caps it by depth and liquidates into the bins; the event watcher reports both swaps as fills | `e2e_extensions` |
| E-10 | The frontend smoke test: deploy the demo with the deployment script, start the server `just frontend` starts, check the page's screens and TESTNET FIXTURE labels, then swap, look up the position, buy cover and settle it through the page's own HTTP calls, signing as a CIP-30 wallet | `e2e_frontend_smoke` |

## Out of tier 1 scope (see `PROPOSALS.md`)

The prompt's checklist items for the cover pool, price freshness and divergence have no invariant here, because those contracts are not built in tier 1. They are reported as **open** in the README, not as passing.
