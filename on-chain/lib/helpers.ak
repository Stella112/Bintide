use cardano/address
use cardano/assets.{add, from_lovelace, zero}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}
use contracts_library/settings/types.{SettingsDatum}
use cardano/address.{VerificationKey}
use protocol_settings.{CoverTerms, Params, ProtocolSettings}

pub const test_token_name = "hello world"

pub const test_policy_id =
  #"00000000000000000000000000000000000000000000000000000000"

pub const test_settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const test_settings_token_name = "settings"

pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn mock_input(output_reference: OutputReference) -> Input {
  Input {
    output_reference,
    output: Output {
      // A minimal payment address backed by a dummy verification-key hash.
      address: address.from_verification_key(
        #"00000000000000000000000000000000000000000000000000000000",
      ),
      value: zero,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// The Settings UTxO as a reference input: the settings NFT plus ADA, with
/// `pause_protocol` as the current value.
pub fn mock_settings_input(pause_protocol: Bool) -> Input {
  mock_settings_with_fee(pause_protocol, 0)
}

/// The treasury key the test settings name as `fee_to`.
pub const test_treasury_key =
  #"7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e"

/// The cover terms the test settings hold.
pub const test_cover_terms = CoverTerms {
  r0: 100,
  kt: 5,
  ku: 1,
  kw: 2,
  kd: 1,
  kv: 10,
  max_total_cover: 1_000_000_000,
  max_cover_per_period: 500_000_000,
}

/// The Settings UTxO with a protocol fee of `fee_bps` to `test_treasury_key`.
pub fn mock_settings_with_fee(pause_protocol: Bool, fee_bps: Int) -> Input {
  mock_settings_full(pause_protocol, fee_bps, test_cover_terms)
}

pub fn mock_settings_full(
  pause_protocol: Bool,
  fee_bps: Int,
  cover: CoverTerms,
) -> Input {
  let current: Data =
    ProtocolSettings {
      params: Params {
        pause_protocol,
        protocol_fee_bps: fee_bps,
        fee_to: VerificationKey(test_treasury_key),
        cover,
      },
    }
  Input {
    output_reference: mock_output_reference(9),
    output: Output {
      address: address.from_script(test_settings_policy),
      value: from_lovelace(2_000_000)
        |> add(test_settings_policy, test_settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}

/// A transaction carrying the Settings UTxO as a reference input.
pub fn with_settings(tx: Transaction, pause_protocol: Bool) -> Transaction {
  Transaction { ..tx, reference_inputs: [mock_settings_input(pause_protocol)] }
}
