# BinTide security tests

Every risk from the build prompt's checklist (section 9), the test meant to prove the contract handles it, and that test's status. Tests are written as attempts to break the contract: each attack has a passing control that differs from it in one thing. Status is from the last full run, recorded at the bottom.

**Passing** means the named test exists and passed. **Open** means there is no passing test, and the risk is reported as open. Nothing here has been audited.

Where tests live:

- Aiken: `on-chain/validators/pool.ak`, `on-chain/validators/swap.ak`, `on-chain/lib/bintide/*.ak`
- TypeScript: `off-chain/src/bintide/math.test.ts`
- Devnet end-to-end: `off-chain/src/bintide/pool.integration.test.ts`

Invariant IDs refer to `docs/INVARIANTS.md`.

## Pool and bins

| Risk | Invariant | Test(s) | Status |
|---|---|---|---|
| A swap that gives the pool less than the fixed-price amount, by any rounding path, is rejected | S-2 | `swap_underpays_first_bin_by_one_unit_rejected`, `swap_underpays_last_bin_by_one_unit_rejected`, `sell_base_underpays_by_one_unit_rejected`, `swap_fee_rounding_one_unit_short_by_one_rejected`, `swap_largest_amounts_short_by_one_rejected`, `swap_fee_stays_in_bin` | Passing |
| A bin datum that disagrees with the value in its UTxO is rejected | P-4, P-5 | `bin_output_changed_price_rejected`, `swap_changes_shares_rejected`, `utxo_without_beacon_not_accepted_as_bin`. Reserves are read from the value only; the datum holds none. | Passing |
| One input cannot satisfy two outputs, and two inputs cannot share one output | P-7 | `double_satisfaction_two_bins_one_output_rejected`, `double_satisfaction_wrong_prev_input_rejected`, `swap_wrong_prev_input_rejected` | Passing |
| A swap that skips a bin with liquidity at a better price is rejected | S-3 | `swap_skipping_bin_with_liquidity_rejected`, `swap_skipping_existing_bin_rejected`, `swap_not_starting_at_active_rejected`, `swap_starting_below_active_rejected`; control `swap_over_missing_index_accepted` | Passing |
| A swap using more bins than the configured cap is rejected | S-4 | `swap_over_bin_cap_rejected`; control `swap_at_bin_cap_accepted`; the cap comes from `e2e_measure_bin_cap` | Passing |
| Zero, one-unit and the largest amounts neither pass wrongly nor divide by zero | S-7 | `swap_zero_amount_rejected`, `swap_fee_rounding_one_unit_accepted`, `swap_fee_rounding_one_unit_short_by_one_rejected`, `swap_largest_amounts_accepted` (10^15 lovelace), `deposit_zero_shares_rejected`, `withdraw_rounding_one_share` | Passing |
| | S-7 | Property tests `swap_never_loses_value` (a bin's value at its price never falls in an accepted trade) and `swap_minimum_payment_is_exact` (the least payment is accepted, one unit less is rejected), each over random bins on the whole ladder, both directions and reserves up to 10^15. 100 cases each in `just test`; also run once with `--max-success 5000`: 10,000 cases, 0 counterexamples | Passing |
| A bin cannot be created at a price off the ladder | P-3 | `create_bin_wrong_price_rejected`; ladder vectors `ladder_extremes_vectors`, `ladder_one_step_up_and_down` (Aiken) and `ladder_matches_sdk_vectors` (TypeScript), both checked against values computed with Python | Passing |
| A fake bin with a copied beacon cannot be used; only the pool's policy creates beacons | P-2, P-5 | `fake_beacon_from_other_policy_rejected`, `mint_beacon_through_shares_redeemer_rejected`, `create_bin_twice_same_index_rejected`, `create_bin_policy_requires_pool_state_spent` | Passing |
| (D-40) A bin cannot be created with no stake credential, or someone else's, in a staked pool | P-10 | `staked_pool_bin_without_stake_credential_rejected`, `staked_pool_bin_with_someone_elses_stake_rejected` | Passing |
| (D-40) Rewards cannot be kept, split unfairly, sent to bins below the price or swept with a bin left out; a sweep cannot change anything but a bin's lovelace | K-2 to K-4, H-8 | `sweep_keeps_part_of_the_reward_rejected`, `sweep_unfair_split_rejected`, `sweep_into_a_bin_below_active_rejected`, `sweep_leaving_out_a_bin_rejected`, `sweep_changing_tusd_rejected`, `sweep_changing_shares_rejected`, `sweep_moving_the_bin_rejected`, `sweep_taking_lovelace_out_rejected` | Passing |
| (D-40) Only the operator can delegate or deregister the bins' stake | K-5 | `delegate_without_operator_rejected`, `deregister_without_operator_rejected` | Passing |
| (D-40) Many bins above the price could make a sweep too big for one transaction, leaving rewards in the reward account until bins are emptied (anyone can add a bin, paying its rent) | K-3 | none: a limit, listed in DESIGN §16 | **Open** |
| (D-42) The protocol-fee treasury cannot be spent without a closed DAO poll, by an imposter poll, or with two polls; a payout cannot take more than voted, keep tokens or move the rest elsewhere; "keep" cannot spend it | T-1 to T-3 | `treasury_spend_without_a_poll_rejected`, `treasury_spend_imposter_poll_rejected`, `treasury_spend_two_polls_rejected`, `payout_taking_more_ada_rejected`, `payout_taking_tokens_rejected`, `payout_change_with_a_stake_credential_rejected`, `keep_spending_the_treasury_rejected` | Passing |
| (D-42) A vote approves a script hash: if holders vote a proposal whose winning option is some other script, that script decides what happens to the treasury | T-1 | none on chain; the SDK recomputes each option's hash and the treasury client refuses to vote for one it cannot recognise | **Open** (by design of the library DAO; listed in DESIGN §17) |
| (D-39) A swap that underpays the protocol fee, pays it to someone else or in the wrong asset is rejected; Settings cannot raise it above 1% | S-9 | `protocol_fee_short_by_one_rejected`, `protocol_fee_missing_rejected`, `protocol_fee_to_another_key_rejected`, `protocol_fee_in_the_wrong_asset_rejected`, `protocol_fee_rate_capped_at_one_percent` | Passing |
| Nobody can redirect or take the stake credential | P-9 | `stake_credential_cannot_be_redirected`, `create_pool_with_stake_credential_rejected`, `swap_bin_output_redirected_rejected`, `bin_output_wrong_address_rejected` | Passing |

## Shares

| Risk | Invariant | Test(s) | Status |
|---|---|---|---|
| Shares are minted or burned only alongside a change to that bin's reserves by the matching value | H-1 | `mint_shares_without_bin_rejected`, `mint_more_shares_than_datum_change_rejected`, `withdraw_without_burn_rejected`, `swap_with_mint_rejected` | Passing |
| The first deposit's locked shares can never be withdrawn; a tiny first deposit then a donation cannot inflate the share price | H-3 | `withdraw_all_tokens_leaves_locked_shares`, `first_deposit_inflation_attack_fails`, `first_deposit_mints_locked_shares_rejected`, `first_deposit_below_minimum_rejected` | Passing |
| A withdrawal returns no more than the proportional value, rounded down | H-4 | `withdraw_more_than_proportional_rejected`, `withdraw_rounding_one_share`, `withdraw_takes_bin_rent_rejected`; control `withdraw_proportional_accepted` | Passing |
| A one-sided deposit on the wrong side of the price is rejected | H-5 | `deposit_wrong_side_rejected`; controls `limit_order_deposit_above_active_accepted`, `deposit_both_assets_at_active_accepted`; on devnet, `e2e_shared_bin_limit_orders` | Passing |
| Providers sharing a bin are paid pro rata, fees included, rounded down, and the locked shares stay in the bin | H-2, H-3, H-4 | devnet `e2e_shared_bin_limit_orders`: provider A put in 10 ADA and withdrew 10,027,401 lovelace, provider B put in 5 ADA and withdrew 5,014,949, and 2,495 lovelace stays behind the 1,000 locked shares, all as computed with Python | Passing |

## Pause (Settings from the contracts library)

| Risk | Invariant | Test(s) | Status |
|---|---|---|---|
| Swaps, deposits and new bins are refused while paused | S-8, H-7 | `swap_while_paused_rejected`, `deposit_while_paused_rejected`, `create_bin_while_paused_rejected`; devnet `e2e_pause_semantics` | Passing |
| A pause never blocks a withdrawal | H-6 | `withdraw_while_paused_accepted`; devnet `e2e_pause_semantics` | Passing |

## Price observation (phase 4)

All tests are in `on-chain/validators/observation.ak`; the devnet path is `e2e_observation_updates`.

| Risk | Invariant | Test(s) | Status |
|---|---|---|---|
| An update with a wrong cumulative value is accepted | O-1 | `update_wrong_cumulative_rejected` | Passing |
| An update with a wide or open-ended validity interval is accepted, or time moves backwards | O-2 | `update_wide_interval_rejected` (1 ms over the window), `update_unbounded_interval_rejected`, `update_time_backwards_rejected` | Passing |
| An update records a price other than the pool's, or runs without the pool state | O-3 | `update_wrong_price_rejected`, `update_without_pool_state_rejected` | Passing |
| An update leaves out a bin, uses another pool's bins, or records wrong depth | O-4 | `update_missing_bin_rejected`, `update_bins_from_other_pool_rejected`, `update_wrong_depth_rejected` | Passing |
| An update takes the observation's ADA, moves it, or retargets it at another pool; a UTxO without the NFT poses as the observation | O-5 | `update_moves_value_rejected`, `update_redirected_rejected`, `update_changes_pool_rejected`, `update_fake_observation_rejected` | Passing |
| A second observation is minted, or one is created without the seed, elsewhere, with a stake credential or a non-zero start | O-6 | `create_observation_*` (6 tests) | Passing |
| The time-weighted price is only as fine as the updates are frequent (DESIGN §11.3, D-19) | | | **Known limit**, stated in the design and shown in the UI |

## Cover, stale state

| Risk | Status |
|---|---|
| Locked shares cannot be withdrawn while a policy is active (V-2) | **Passing:** `locked_shares_cannot_be_withdrawn`, `settle_returns_shares_to_owner` |
| The same shares cannot back two policies (V-3) | **Passing:** `same_shares_two_policies_rejected`, `two_policy_nfts_rejected`, `buy_without_cover_pool_cannot_mint` |
| A payout never exceeds the cap or the formula (V-4) | **Passing:** `payout_above_formula_rejected`, `payout_above_cap_rejected`, `payout_exact_accepted`; devnet `e2e_cover_payout` (payout equals the formula written out in the test) |
| A stale price is rejected even with a valid signature; a wrong-pair price is rejected (V-1) | **Passing:** `price_stale_rejected`, `price_bad_signature_rejected`, `price_wrong_pair_rejected`, `price_unbounded_interval_rejected` |
| Divergence beyond tolerance, or depth below the floor, holds the payout (V-5) | **Passing:** `divergence_holds`, `diverged_settle_rejected`, `low_depth_holds`, `held_settles_when_clear`, `held_payout_before_grace_rejected`, `held_settles_after_grace` |
| A policy cannot be claimed twice; an expired policy follows the stated rule (V-6) | **Passing:** `settle_twice_rejected`, `settle_after_term_by_anyone_pays_owner`, `settle_before_term_by_stranger_rejected` |
| Underwriters cannot withdraw capital backing active policies (V-7) | **Passing:** `withdraw_reserved_capital_rejected`, `withdraw_free_capital_accepted` |
| Cover sold beyond the per-term cap, or a cover-pool datum that understates the cover sold, is rejected (V-12) | **Passing:** `per_term_cap_exceeded_rejected`, `per_term_cap_sold_must_be_recorded` |
| A payout that must vest cannot be paid directly, redirected, sent to another script, shortened or underfunded (V-13) | **Passing:** `payout_paid_directly_when_it_must_vest_rejected`, `payout_vesting_to_someone_else_rejected`, `payout_vesting_at_another_script_rejected`, `payout_vesting_too_short_rejected`, `payout_vesting_short_of_payout_rejected` |
| A premium below the formula, or cover beyond capacity, is rejected (V-8) | **Passing:** `premium_below_formula_rejected`, `cover_over_capacity_rejected` |
| No underwriter or admin action, and no pause, blocks a valid payout (V-9) | **Passing:** `settle_needs_no_underwriter_signature`, `settle_while_paused_accepted` |
| A buyer cannot inflate the entry (hold) value (V-11) | **Passing:** `entry_inflated_rejected` |
| Underwriter shares only with matching capital, rounded down (V-10) | **Passing:** `underwriter_deposit_shares_rounded_down`, `underwriter_first_deposit_locks_shares`, `underwriter_mint_without_deposit_rejected` |
| The observation the divergence rule reads may be old | **Known limit** (DESIGN §13.5): its age is not checked on chain; the SDK shows it |
| Total cover capped per term (V-12, D-38) | **Passing:** `per_term_cap_exceeded_rejected`, `per_term_cap_sold_must_be_recorded`, `per_term_cap_new_period_starts_from_zero`, `per_term_cap_first_sale_of_period_accepted` |
| Two competing swaps on one bin: exactly one lands, the SDK rebuilds the other | **Passing:** devnet `e2e_competing_swaps_rebuild`. The second transaction built on the old state is rejected by the ledger; `buildSwap` refuses the stale quote; `executeSwap` rebuilds it and it lands with the quoted output. |
| Dust bins cannot stop a swap from being built within the limits, or the SDK says why | **Partly open.** Anyone can add an empty bin (paying its 2 ADA rent, kept by the bin for good), and a swap must step through every existing bin, so empty bins use up the 20-bin cap. A swap is never blocked: a long move takes several transactions, and the SDK quote reports `the swap needs more than 20 bins`. There is no test of this report yet. |

| ADA deposited into a staked pool cannot take rewards earned before it (K-7, D-46) | **Passing:** `staked_deposit_before_this_epochs_sweep_rejected`, `staked_deposit_valid_into_the_next_epoch_rejected`, `staked_deposit_without_an_upper_bound_rejected` |
| The feed rebate cannot drain the treasury (T-5, D-43) | **Passing:** the `feed_rebate_*` tests: capped per update, once per interval, only with the named observation |
| A treasury ladder cannot take more than voted, or keep the shares (T-6, D-47) | **Passing:** the `ladder_*` tests |
| The cover pool's rewards cannot leave it, and its stake cannot be redirected (K-6, D-45) | **Passing:** the `cover_sweep_*` and `cover_stake` tests |

## Last run

On a fresh clone of commit `225911d` (13 Dec 2026, gate21): `just build` exit 0; `CARDANO_INIT_REQUIRE_DEVNET=1 just test` exit 0, all Aiken checks pass, off-chain 80 passed and 1 skipped (the long `e2e_staking_rewards`), including all 13 devnet tests (2,450 s). No devnet restart was needed.

Earlier record:

The phase 6 gate, on a fresh clone of commit `b9caf88`:

- `just build`: exit 0.
- `CARDANO_INIT_REQUIRE_DEVNET=1 just test`: exit 0. Aiken 353 checks, 0 errors (47 new in `cover.ak`, 13 in `cover_math.ak`); off-chain 50 of 50 tests, including the 8 devnet tests (`e2e_cover_payout` new in phase 6: payout 353,036 lovelace, equal to the formula computed in the test); the scaffold's devnet smoke test passed.
- Three earlier runs failed in the devnet, not in a test assertion: on `3ef9246` the first run stopped landing transactions in a test's setup and was stopped after 25 minutes; the second stopped when the indexer stalled at block 7; the third passed 7 of 8 devnet tests and timed out in `e2e_shared_bin_limit_orders` when a faucet top-up never answered. That led to commit `b9caf88` (each top-up attempt has a 90 s deadline before it is retried; no assertion changed). The fourth run passed.
