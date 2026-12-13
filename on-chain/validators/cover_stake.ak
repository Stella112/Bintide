//// The cover pool's stake script (decision D-45): the stake credential of the
//// cover pool's address, so underwriters' ADA stays delegated and earns
//// rewards. Rewards can only be withdrawn into the cover pool itself, which
//// raises the value of every underwriter share.
////
//// `cover_stake(cover_hash, operator)`:
//// - publish: anyone may register the credential (they pay the deposit);
////   delegating, vote delegation and deregistering need `operator`'s
////   signature. Choosing a stake pool never moves the capital.
//// - withdraw: the whole reward goes into the one cover pool, the UTxO at
////   `cover_hash` holding its NFT, through its `SweepRewards` spend (K-6).

use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Address, Credential, Inline, Script}
use cardano/assets
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{Input, Output, Transaction, placeholder}
use bintide/fixtures.{ref}

/// The cover pool's NFT, "C" (as in `cover.ak`).
const pool_nft: ByteArray = #"43"

fn is_cover_pool(o: Output, cover_hash: ByteArray) -> Bool {
  o.address.payment_credential == Script(cover_hash) && assets.quantity_of(
    o.value,
    cover_hash,
    pool_nft,
  ) == 1
}

/// K-6: exactly one cover pool is spent and continues, and its lovelace grows
/// by the whole reward.
fn swept(tx: Transaction, cover_hash: ByteArray, reward: Int) -> Bool {
  expect [input] =
    list.filter(tx.inputs, fn(i) { is_cover_pool(i.output, cover_hash) })
  expect [out] = list.filter(tx.outputs, fn(o) { is_cover_pool(o, cover_hash) })
  and {
    reward > 0,
    assets.lovelace_of(out.value) - assets.lovelace_of(input.output.value) == reward,
  }
}

validator cover_stake(cover_hash: ByteArray, operator: ByteArray) {
  withdraw(_redeemer: Data, account: Credential, tx: Transaction) {
    expect Some(reward) = pairs.get_first(tx.withdrawals, account)
    swept(tx, cover_hash, reward)
  }

  publish(_redeemer: Data, certificate: Certificate, tx: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      _ -> list.has(tx.extra_signatories, operator)
    }
  }

  else(_) {
    fail
  }
}

// ===================================================================== TESTS

const cover_hash: ByteArray =
  #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

const own: ByteArray = #"5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"

const operator: ByteArray = #"0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f"

fn pool(lovelace: Int, policy: ByteArray) -> Output {
  Output {
    address: Address { payment_credential: Script(policy), stake_credential: Some(Inline(Script(own))) },
    value: assets.from_lovelace(lovelace) |> assets.add(policy, pool_nft, 1),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn tx(gain: Int, reward: Int, policy: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [Input { output_reference: ref(1), output: pool(10_000_000, policy) }],
    outputs: [pool(10_000_000 + gain, policy)],
    withdrawals: [Pair(Script(own), reward)],
  }
}

fn run(t: Transaction) -> Bool {
  cover_stake.withdraw(cover_hash, operator, Void, Script(own), t)
}

test reward_into_cover_pool_accepted() {
  run(tx(3_000_000, 3_000_000, cover_hash))
}

test reward_partly_kept_rejected() {
  !run(tx(2_999_999, 3_000_000, cover_hash))
}

test reward_into_fake_cover_pool_rejected() fail {
  // A look-alike "C" NFT under another policy is not the cover pool.
  run(tx(3_000_000, 3_000_000, #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"))
}

test zero_reward_rejected() {
  !run(tx(0, 0, cover_hash))
}

test delegate_needs_operator() {
  let cert =
    certificate.DelegateCredential {
      credential: Script(own),
      delegate: certificate.DelegateBlockProduction { stake_pool: #"0102" },
    }
  and {
    !cover_stake.publish(cover_hash, operator, Void, cert, placeholder),
    cover_stake.publish(cover_hash, operator, Void, cert, Transaction { ..placeholder, extra_signatories: [operator] }),
    cover_stake.publish(cover_hash, operator, Void, RegisterCredential { credential: Script(own), deposit: Never }, placeholder),
  }
}
