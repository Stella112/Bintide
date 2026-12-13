//// BinTide on-chain types. See docs/DESIGN.md §4 (UTxOs) and §6 (transactions).

use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// An asset: a policy id and an asset name. ADA is `Asset { policy: "", name: "" }`.
pub type Asset {
  policy: PolicyId,
  name: AssetName,
}

/// Pool configuration. Fixed when the pool is created and never changed
/// (INVARIANTS P-6).
pub type PoolConfig {
  /// Base asset X (the demo pool uses ADA).
  base: Asset,
  /// Quote asset Y (the demo pool uses tUSD, a TESTNET FIXTURE).
  quote: Asset,
  /// Price of bin 0, as `base_price_num / PRICE_SCALE` quote units per base unit.
  base_price_num: Int,
  /// Geometric step between neighbouring bins, in basis points.
  step_bps: Int,
  /// Swap fee taken from the input, in basis points.
  fee_bps: Int,
  /// Lowest ladder index a bin may have.
  min_index: Int,
  /// Highest ladder index a bin may have.
  max_index: Int,
  /// Smallest first deposit into a bin, in scaled value units (DESIGN §2).
  min_first_deposit: Int,
  /// Shares locked forever by each bin's first deposit (INVARIANTS H-3).
  locked_shares: Int,
  /// Most bins one swap may spend (INVARIANTS S-4).
  max_bins_per_swap: Int,
  /// Lovelace each bin keeps for min-UTxO. Never counted as reserve.
  bin_rent: Int,
}

/// The datum of every UTxO at the pool address.
pub type PoolDatum {
  /// The single pool-state UTxO, identified by the pool NFT.
  PoolState {
    config: PoolConfig,
    /// The bin the current price sits in.
    active_index: Int,
    /// One bit per ladder index from `min_index`: set means the bin exists.
    bins: ByteArray,
    /// The input this UTxO continues (double-satisfaction guard, DESIGN §6.4).
    prev_input: Option<OutputReference>,
  }
  /// One bin, identified by its beacon token.
  Bin {
    index: Int,
    /// `ladder(index)`, written when the bin is created and never changed.
    price_num: Int,
    /// Outstanding share tokens plus the locked first-deposit shares.
    total_shares: Int,
    prev_input: Option<OutputReference>,
    /// D-46: the epoch of the bin's last reward sweep (0 for a new bin). In
    /// a staking pool, ADA may be deposited only into a bin swept in the
    /// current epoch, so a deposit first shares in the next epoch's sweep.
    swept_epoch: Int,
  }
}

/// Redeemer of the `pool_policy` minting policy.
pub type PolicyRedeemer {
  /// Mint the pool NFT once, spending the seed UTxO.
  CreatePool { pool_out_ix: Int }
  /// Mint the beacon of a new bin (the pool-state spend checks the rest).
  CreateBin { index: Int }
  /// Mint or burn share tokens of bins spent in this transaction.
  Shares
}

/// Redeemer of the `pool_spend` spending validator.
pub type SpendRedeemer {
  /// Part of a swap; the `swap` withdraw-0 script validates it.
  Swap
  /// Pool-state only: add the bin at `index`.
  AddBin { index: Int, pool_out_ix: Int, bin_out_ix: Int }
  /// Bin only: add liquidity and mint shares.
  Deposit { out_ix: Int }
  /// Bin only: burn shares and take liquidity out. Always allowed.
  Withdraw { out_ix: Int }
  /// Bin only: staking rewards swept in (D-40); the `stake` script, which
  /// must run, decides how much each bin gets.
  Sweep { out_ix: Int }
}

/// Which way a swap moves the price.
pub type Direction {
  /// The taker pays quote and takes base; the price moves up.
  BuyBase
  /// The taker pays base and takes quote; the price moves down.
  SellBase
}

/// Redeemer of the `swap` withdraw-0 script.
pub type SwapRedeemer {
  direction: Direction,
  /// Output index of the pool-state continuing output.
  pool_out_ix: Int,
  /// Output index of each bin's continuing output, in swap order.
  bin_out_ixs: List<Int>,
}

/// The price observation datum (DESIGN §11.1).
pub type Observation {
  pool_id: PolicyId,
  last_update: Int,
  last_price: Int,
  cumulative: Int,
  ask_near: Int,
  ask_far: Int,
  bid_near: Int,
  bid_far: Int,
  /// Measured volatility (D-44): a moving average of the price's move per
  /// update, in bps (`observe.vol_next`). The premium model reads it.
  vol_bps: Int,
}

/// Mint redeemer: create the observation into output `out_ix`.
pub type CreateObservation {
  CreateObservation { out_ix: Int }
}

/// Spend redeemer: update the observation into output `out_ix`.
pub type UpdateObservation {
  Update { out_ix: Int }
}

// ------------------------------------------------------------ Range Cover

/// One covered bin of a policy: its index and the shares locked.
pub type CoveredBin {
  index: Int,
  shares: Int,
}

pub type PolicyState {
  Active
  Held { since: Int }
}

/// Datums at the `cover` script address (DESIGN §13).
pub type CoverDatum {
  /// The cover pool: underwriter capital is its lovelace less the rent.
  /// `period` and `sold`: the sales period of the last purchase (now /
  /// period_ms) and the cover sold in it, for the per-term cap.
  CoverPool { total_shares: Int, reserved: Int, period: Int, sold: Int }
  Policy {
    owner: ByteArray,
    positions: List<CoveredBin>,
    entry_base: Int,
    entry_quote: Int,
    cap: Int,
    cover_bps: Int,
    deductible: Int,
    term_end: Int,
    premium: Int,
    rule_version: Int,
    state: PolicyState,
  }
}

pub type CoverMint {
  CreateCoverPool { out_ix: Int }
  /// Underwriter shares and policy NFTs: allowed only while the cover pool is
  /// spent, whose spend path fixes exactly what is minted.
  CoverDelegated
}

pub type CoverAction {
  UnderwriterDeposit { pool_out: Int }
  UnderwriterWithdraw { pool_out: Int }
  Underwrite { pool_out: Int, policy_out: Int }
  SettlePolicy { pool_out: Int, owner_out: Int, feed_ix: Int }
  HoldPolicy { policy_out: Int, feed_ix: Int }
  /// D-45: staking rewards of the cover pool's ADA swept into its capital;
  /// the `cover_stake` script, which must run, checks the amount.
  SweepRewards { pool_out: Int }
}

/// The cover contract's fixed parameters (decisions D-28 to D-33).
pub type CoverParams {
  pool_id: PolicyId,
  observation_hash: ByteArray,
  feed_key: ByteArray,
  max_price_age_ms: Int,
  max_window_ms: Int,
  /// The Settings instance that holds the premium weights and cover limits.
  settings_policy: PolicyId,
  settings_name: ByteArray,
  /// The share of capital held back: never counted to back cover, and not
  /// withdrawable while it keeps the backing above the liabilities.
  reserve_bps: Int,
  /// The longest a policy may run (the demo: 30 days, one premium each).
  max_term_ms: Int,
  divergence_bps: Int,
  depth_floor: Int,
  grace_ms: Int,
  /// Per-term cap: at most Settings' `max_cover_per_period` of cover sold in
  /// each period of `period_ms` (0: no per-term cap).
  period_ms: Int,
  /// Streamed payouts: a payout of at least `vest_min` goes to the contracts
  /// library's linear vesting script (`vesting_hash`), releasing to the owner
  /// over `vest_ms` (0: paid directly, as before).
  vesting_hash: ByteArray,
  vest_ms: Int,
  vest_min: Int,
  /// D-54: Pyth as the price source; `None` reads the TESTNET FIXTURE feed.
  pyth: Option<PythSource>,
}

/// Where Pyth's state is, and the ADA/USD feed id. Only for pools whose base
/// asset is ADA; the quote asset (the tUSD TESTNET FIXTURE) counts as one dollar.
pub type PythSource {
  state_policy: PolicyId,
  base_feed_id: Int,
}
