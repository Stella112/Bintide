use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// This module only *reads* the Settings UTxO. The Settings validator itself is
// not compiled here and is not in blueprint/plutus.json: it ships precompiled in
// the `@contracts-library/meshjs` npm package, which the off-chain component
// uses to deploy and update it (from the project root):
//
//   just -f off-chain/Justfile settings-init   # launch it (pause_protocol = false)
//   just -f off-chain/Justfile pause           # set pause_protocol = true
//   just -f off-chain/Justfile unpause         # set pause_protocol = false
//
// A BinTide pool is bound to that deployment's settings NFT through the
// `pool_spend` and `swap` validators' parameters.

/// The protocol-wide settings stored in the contracts-library Settings UTxO
/// (its datum's `current` field). A single-field record encodes as
/// `Constr(0, [_])`, the shape the library's `settings_typed` validator
/// requires (the variant this project deploys). To hold more settings, wrap
/// them in that single field (e.g. `ProtocolSettings { params: Params }`), or
/// build your own Settings validator with contracts-library-aiken.
pub type ProtocolSettings {
  params: Params,
}

/// The settings themselves (D-39), inside the single field above.
pub type Params {
  /// While True, swaps, deposits and new bins are refused; withdrawals never.
  pause_protocol: Bool,
  /// Protocol fee on each swap's input, in basis points; capped on chain at
  /// `max_protocol_fee_bps` whatever Settings says.
  protocol_fee_bps: Int,
  /// Who receives the protocol fee (the treasury): outputs whose payment
  /// credential is this.
  fee_to: Credential,
  /// Range Cover's premium weights and cover limits, delayed like the rest.
  cover: CoverTerms,
}

/// The premium formula's weights (DESIGN §13) and the cover limits.
pub type CoverTerms {
  r0: Int,
  kt: Int,
  ku: Int,
  kw: Int,
  kd: Int,
  kv: Int,
  /// The most cover that may be active at once, in lovelace.
  max_total_cover: Int,
  /// Per-term cap (V-12): the most cover sold in one `period_ms`.
  max_cover_per_period: Int,
}

/// The protocol fee can never exceed 1% of a swap's input, whatever Settings
/// holds; a Settings change is also delayed by the Settings validator.
pub const max_protocol_fee_bps: Int = 100

/// The protocol fee rate a swap pays: Settings' rate, kept within 0..=100 bps.
pub fn fee_bps(p: Params) -> Int {
  if p.protocol_fee_bps < 0 {
    0
  } else if p.protocol_fee_bps > max_protocol_fee_bps {
    max_protocol_fee_bps
  } else {
    p.protocol_fee_bps
  }
}

/// Read the settings from the transaction's reference input that holds the
/// settings NFT. Fails if that reference input is missing or malformed.
/// `settings_policy` and `settings_token_name` must come from validator
/// parameters, never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Params {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect ProtocolSettings { params }: ProtocolSettings = datum.current
  params
}
