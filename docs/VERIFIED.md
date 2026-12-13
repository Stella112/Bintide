# Verified facts

Every external fact the project relies on: the claim, where it was read, and the tool version. Anything not yet read from a primary source is marked **UNVERIFIED** and is not used until it is.

## Hackathon

| Claim | Source | Version / date |
|---|---|---|
| Rules take precedence over the hackathon page; requirements and dates as listed in `docs/REQUIREMENTS.md` | https://alwaystrue.io/terms-hackathon, https://alwaystrue.io/hackathon | read 2026-12-12 |
| ContractsLibrary lives at https://github.com/input-output-hk/contracts-library | linked from https://alwaystrue.io/hackathon | read 2026-12-12 |

## cardano-init

| Claim | Source | Version |
|---|---|---|
| Repository is `input-output-hk/cardano-init`, licence Apache-2.0; latest release v0.6.1, published 2026-12-09 | `gh api repos/input-output-hk/cardano-init` and `.../releases/latest` | v0.6.1 |
| Scaffold command form: `cardano-init --name <name> --on-chain <tool> --off-chain <tool> --devnet <tool>` | cardano-init README, "Usage"; `cardano-init help` | v0.6.1 |
| `--contracts-library` (Beta) wires in the contracts-library (a gift card paused through its Settings protocol) and forces aiken + meshjs | `cardano-init help` | v0.6.1 |
| Command used for the first commit: `cardano-init -n bintide --contracts-library -d yaci` | this repo, commit `e294fe1` | v0.6.1 |
| Generated projects start as a git repository with an initial commit | cardano-init README, "Normal workflow" | v0.6.1 |
| The official PowerShell installer does not verify a checksum; the Windows binary was installed by hand after checking `cardano-init-x86_64-pc-windows-msvc.tar.gz` against the release's `sha256.sum` (`2726f09f…23c94`, OK) | release assets of v0.6.1; `cardano-init-installer.ps1` lines 271-349 | v0.6.1 |
| Scaffold network defaults to `preview` (`CARDANO_NETWORK=preview` in `.env`); the rules require preprod | `cardano-init --dry-run` output; `.env` in commit `e294fe1` | v0.6.1 |

## ContractsLibrary (read 2026-12-12)

| Claim | Source | Version |
|---|---|---|
| Repository `input-output-hk/contracts-library`, licence Apache-2.0, `main` at `34747a1` | `gh api repos/input-output-hk/contracts-library` | main @ 34747a1 |
| The order-book swap design is an exploration document ("Status: Exploring (pre-triage)"), with no library code. Its double-satisfaction guard: each continuing output records `prev_input = Some(input_ref)`, so one output cannot settle two orders | `docs/order-book-distributed-swaps/exploration.md` lines 3, 40-49 | main @ 34747a1 |
| Settings: a single NFT-guarded UTxO whose datum is `SettingsDatum { current: Data, next: Option<Data>, next_apply: Option<Int> }`; changes are proposed, then applied after `apply_delay`; other protocols read it as a reference input | `docs/settings/spec.md` §1-2; `lib/contracts_library/settings/types.ak` | aiken lib v0.1.0 |
| `get_settings_datum(tx, policy, name)` reads the Settings datum from a reference input | `lib/contracts_library/settings/utils.ak` line 13; used by the scaffold's `on-chain/lib/protocol_settings.ak` | aiken lib v0.1.0 |
| `authorization.is_authorized(authorizer, extra_signatories, withdrawals)`: a `VerificationKey` credential needs a signature; a `Script` credential needs a withdrawal keyed by that script (withdraw-0) | `lib/contracts_library/authorization.ak` | aiken lib v0.1.0 |
| `withdraw_zero.accept_registration(certificate)`: accepts `RegisterCredential` only, refusing deregistration and delegation | `lib/contracts_library/withdraw_zero.ak` | aiken lib v0.1.0 |
| Library modules in v0.1.0: authorization, dao, event_triggered, settings, smart_wallet, upgradeability, vesting (linear), withdraw_zero | `find` over `on-chain/build/packages/input-output-hk-contracts-library-aiken/lib` | aiken lib v0.1.0 |

## Cardano protocol limits (preprod, read 2026-12-12)

| Claim | Source |
|---|---|
| `maxTxSize = 16384` bytes; `maxTxExecutionUnits = {memory 17,500,000, steps 10,000,000,000}`; `maxValueSize = 5000`; `maxCollateralInputs = 3`; `utxoCostPerByte = 4310`; protocol version 11.0; era Conway (epoch 331) | https://preprod.koios.rest/api/v1/cli_protocol_params and /tip |
| Devnet (Yaci DevKit 0.12.0) protocol parameters: `maxTxSize = 16384`, `maxTxExMem = 16,500,000`, `maxTxExSteps = 10,000,000,000`. The devnet memory limit is 1 million below preprod's, so bin caps are measured against the devnet | read by `e2e_measure_bin_cap` with `provider.fetchProtocolParameters()`, 2026-12-12; `docs/MEASUREMENTS.md` |

## Aiken stdlib v4.0.0 (installed)

| Claim | Source |
|---|---|
| `aiken/math/rational` provides `new`, `from_int`, `mul`, `div`, `compare`, `floor`, `ceil`, `reduce`, `truncate` | `build/packages/aiken-lang-stdlib/lib/aiken/math/rational.ak` lines 34-481 |
| `aiken/math` provides `pow`, `sqrt`, `log` | `build/packages/aiken-lang-stdlib/lib/aiken/math.ak` lines 95, 171, 223 |
| `bytearray.test_bit(self, ix)` reads bit `ix % 8` of byte `ix / 8`, most significant bit first (it indexes the byte, multiplies by `pow2(ix % 8)` mod 256 and compares with `#[128]`). The bins bitmap reads with it and `bitmap.set` writes in the same order; `bitmap_set_matches_test_bit` checks they agree | `build/packages/aiken-lang-stdlib/lib/aiken/primitive/bytearray.ak` line 154 |
| `bytearray.from_int_big_endian(self, size)`, `push`, `take`, `drop`, `concat`, `length`: used for beacon and share names and for `bitmap.set` | same file, lines 23, 185, 205, 171, 216, 127 |
| `list.at`, `zip`, `last`, `filter_map`, `sort`, `range`, `find` | `build/packages/aiken-lang-stdlib/lib/aiken/collection/list.ak` lines 85, 913, 241, 488, 841, 21, 133 |
| `dict.is_empty` | `build/packages/aiken-lang-stdlib/lib/aiken/collection/dict.ak` line 392 |
| `assets.add`, `from_lovelace`, `merge`, `negate`, `flatten`, `tokens`, `quantity_of`; the value type in stdlib v4 is `Assets` (there is no `Value`) | `build/packages/aiken-lang-stdlib/lib/cardano/assets.ak` lines 575, 124, 636, 528, 663, 426, 416 |
| `withdraw_zero.accept_registration(certificate)` accepts `RegisterCredential` only, and refuses every other certificate, deregistration included | `build/packages/input-output-hk-contracts-library-aiken/lib/contracts_library/withdraw_zero.ak` line 22 |

## Toolchain

Primary build environment: a Docker container (`ubuntu:24.04`, `--init`, 3 GB memory, 1.5 CPUs, no published ports) on a Linux x86-64 server. A Windows laptop with WSL was tried first; see "Platform facts".

| Tool | Version | Installed from | Reason |
|---|---|---|---|
| Aiken | v1.1.24+bacbeb3 | `npm install -g @aiken-lang/aikup && aikup install v1.1.24` (as recommended by the cardano-init doctor); aikup binary from https://github.com/aiken-lang/aikup/releases/download/v0.0.11 | on-chain compiler; `on-chain/aiken.toml` pins `compiler = "v1.1.24"` |
| just | 1.59.0 | https://github.com/casey/just/releases/download/1.59.0/just-1.59.0-x86_64-unknown-linux-musl.tar.gz, checked against that release's SHA256SUMS | task runner the scaffold uses |
| Node.js | v26.15.0 | https://nodejs.org/dist/v26.15.0/node-v26.15.0-linux-x64.tar.xz, checked against that release's SHASUMS256.txt | `off-chain/package.json` requires `node >=22` |
| libatomic1 | Ubuntu 24.04 apt | Ubuntu archive | required by the official Node binary; missing from the minimal image |
| Yaci DevKit | @bloxbean/yaci-devkit 0.12.0 | `npm install -g @bloxbean/yaci-devkit@0.12` (as recommended by the cardano-init doctor) | local devnet for end-to-end tests |

## Scaffold dependencies (pinned by cardano-init)

| Dependency | Version | Where pinned |
|---|---|---|
| aiken-lang/stdlib | v4.0.0 | `on-chain/aiken.toml` |
| input-output-hk/contracts-library-aiken | v0.1.0 (marked Beta: pre-release, not audited) | `on-chain/aiken.toml` |
| @contracts-library/meshjs | 0.2.0 | `off-chain/package.json` |
| @meshsdk/core | 2.0.1 | `off-chain/package.json` |

## Platform facts

| Claim | Source |
|---|---|
| Yaci DevKit supports Linux x64 and macOS arm64, not Windows | `devnet/scripts/devnet-test.sh` header; `npm view @bloxbean/yaci-devkit@0.12 optionalDependencies` lists only `-linux-x64` and `-macos-arm64` |
| The devnet integration test skips (and passes) when yaci-devkit is not installed, unless `CARDANO_INIT_REQUIRE_DEVNET=1` is set. Every gate run in this repo sets it | `devnet/scripts/devnet-test.sh` |
| The devnet readiness probe waits at most 150 s. On WSL capped at 3 GB the devnet took about 7 minutes to reach "Yaci Store syncing to chain tip", so the test cannot pass there; in the server container it became ready within the limit | gate runs on 2026-12-12 |
| The scaffold's off-chain integration test (GiftCard + Settings on a Yaci devnet) took 374 s in the server container | gate run on 2026-12-12 |
| With `sleep infinity` as PID 1, devnet processes stay as zombies after teardown; the container runs with `--init` to reap them | `ps` inside the container after the gate run |

## aiken-lang/fuzz v3.0.0 (added 2026-12-12, test-only)

| Claim | Source |
|---|---|
| Release v3.0.0 (2026-09-26) is the latest; licence Apache-2.0; built for compiler v1.1.24 and stdlib v4, the versions this project pins. Added so S-7 can be tested as a property; no validator imports it | https://github.com/aiken-lang/fuzz releases and `aiken.toml` at tag v3.0.0, read with `gh api` |
| `fuzz.bool`, `int_between` (both bounds inclusive), `and_then`, `map`, `label_when` | `build/packages/aiken-lang-fuzz/lib/aiken/fuzz.ak` lines 17, 205, 623, 875, 1311 |
| `aiken check --max-success <n>` sets the number of cases per property test (default 100) | `aiken check --help`, Aiken v1.1.24 |

## MeshJS 2.0.1 (installed, `off-chain/node_modules/@meshsdk/*/dist/index.d.ts`)

| Claim | Source |
|---|---|
| `TxBuilder.build(parts, { payer, canSelect })`; parts `spend.plutus`, `spend.pubKey`, `mint.plutus`, `mint.native`, `output`, `referenceInput`, `withdrawal.plutus`, `certificate.stakeRegistration` | `@meshsdk/transaction` `index.d.ts`: `SpendPlutusParams`, `MintPlutusParams`, `OutputParams`, `WithdrawalPlutusParams` (`amount: bigint`), `StakeRegistrationParams` |
| A Plutus script can be given as `{ reference: utxo }` (a reference script); `output({ scriptRef })` creates one | same file: `PlutusScriptInput`, `ScriptReferenceInput`, `OutputParams.scriptRef` |
| A redeemer's data can be a function of the final transaction; `tx.output(label)` gives the index of the output with that label | same file: `RedeemerInput`, `RedeemerContext` |
| `validity({ from, until })` takes POSIX ms; `from` becomes the first slot starting at or after it, `until` the slot containing it, so the interval a script sees lies within `[from, until]` | `@meshsdk/transaction` `index.d.ts`, the comment on `declare const validity` (line 5921) |
| `integer(n)` builds a JSON-format integer script parameter, used with `applyParamsToScript(..., "JSON")` | `@meshsdk/common` `index.d.ts` line 824 |
| `certificate.stakeRegistration` is the Conway certificate with a deposit (certificate 7), witnessed by `{ plutus, redeemer }`; the deprecated `legacyStakeRegistration` (certificate 0) is not used | same file: `CertificateBuilders` |
| `deserializeDatum` decodes integers as `bigint`, so values above 2^53 keep their precision | checked in the container with a 10^19 field, 2026-12-12 |
| `BuiltTx` exposes `tx` (CBOR hex), `txHash`, `fee` and `exUnits {mem, steps}`; a build whose scripts exceed the transaction's execution limits throws | `BuiltTxData` in the same file; the throw was observed in `e2e_measure_bin_cap` |
| A build's payer may be a wallet, a bech32 or hex address (its UTxOs read through the provider), or a snapshot of address and UTxOs; the HTTP API builds for an address | `@meshsdk/transaction` `index.d.ts`: `type Payer = TxWallet \| string \| PayerSnapshotInput` and its comment |
| `BuiltTx.sign({ signers })` signs with the given signers, else the build's payer when it can sign; `submit()` throws `TxPlanError` `REJECTED` when the ledger refuses the transaction | same file: `SignTxOptions`, and the comments on `sign` and `submit` in `declare class BuiltTx` |

## UNVERIFIED

- Pyth on Cardano: interface, the pyth-lazer-cardano library, and behaviour on devnet or preprod. Neither hackathon page mentions Pyth.
- ContractsLibrary module names beyond Settings, its licence, and its order-book swap design.
- Reference projects (Sundae v4, Charli3 dendrite banded pools, Aegis, MuesliSwap concentrated pools): structure and deployment status.

## Aiken stdlib v4.0.0: validity intervals

| Claim | Source |
|---|---|
| `Transaction.validity_range` is a `ValidityRange = Interval`, with `lower_bound` and `upper_bound` of type `IntervalBound { bound_type, is_inclusive }`, and `IntervalBoundType` is `NegativeInfinity`, `Finite(Int)` or `PositiveInfinity` | `build/packages/aiken-lang-stdlib/lib/cardano/transaction.ak` lines 65, 81; `lib/aiken/interval.ak` lines 103 to 120 |

## Phase 6: Range Cover

| Claim | Source | Version |
|---|---|---|
| `verify_ed25519_signature(key: VerificationKey, msg: ByteArray, sig: Signature) -> Bool` | `on-chain/build/packages/aiken-lang-stdlib/lib/aiken/crypto.ak` line 130 | stdlib v4.0.0 |
| `blake2b_224` and `blake2b_256` hash a ByteArray | same file, lines 68 and 82 | stdlib v4.0.0 |
| `bytearray.from_int_big_endian(self, size)` left-pads to `size` bytes; `bytearray.concat` joins | `lib/aiken/primitive/bytearray.ak` lines 23 and 216 | stdlib v4.0.0 |
| Node's `crypto.generateKeyPairSync("ed25519")` and `crypto.sign(null, data, key)` make Ed25519 signatures the on-chain check accepts | used by `src/fixture-feed.ts`; checked by the signed fixtures in `validators/cover.ak` tests and by devnet `e2e_cover_payout` | Node 22 (container) |
| Mesh `guard.pubKey({ keyHash })` adds a required signer, visible to scripts as `extra_signatories` | `off-chain/node_modules/@meshsdk/transaction/dist/index.d.ts`, `GuardPart` and `GuardBuilders` (lines 1767 to 1780, 5864 to 5892) | @meshsdk/core 2.0.1 |
| A redeemer function's context has `referenceInput(ref)`: the index among the sorted reference inputs | same file, lines 1430 to 1433 | @meshsdk/core 2.0.1 |
| `conStr0`, `byteString`, `integer` build JSON-format Plutus data for `applyParamsToScript(..., "JSON")` | `@meshsdk/common/dist/index.d.ts` lines 723, 818, 824 | @meshsdk/core 2.0.1 |
| `core.blake2b.hash(hex, bytes)` returns a blake2b digest as hex; it matches Aiken's `blake2b_224` for the policy NFT name | `@meshsdk/core-cst/dist/index.d.ts` line 248; run in the container; confirmed when devnet `e2e_cover_payout` settled the policy by that name | @meshsdk/core 2.0.1 |
| `addWitnesses(tx, ...witnesses)` merges witness sets into a transaction (used by `POST /submit`) | `@meshsdk/transaction/dist/index.d.ts` line 2291; devnet `e2e_frontend_smoke` submitted through it | @meshsdk/core 2.0.1 |
| `MeshWallet.signTx(tx, partialSign, returnFullTx = false)` returns a witness set, as CIP-30 `signTx(tx, true)` does; the smoke test signs this way | `@meshsdk/wallet/dist/index.d.ts` lines 232 and 715; devnet `e2e_frontend_smoke` | @meshsdk/core 2.0.1 |
| `pubKeyAddress(hash)` and `serializeAddressObj(obj, networkId)` give an enterprise address (the fixture feed's address, D-36) | `@meshsdk/common/dist/index.d.ts` line 1100; `@meshsdk/core/dist/index.d.ts` line 166 | @meshsdk/core 2.0.1 |
| A TxBuilder output without lovelace holds the minimum it needs (the cover policy output) | `@meshsdk/transaction/dist/index.d.ts` line 5437 (`OutputParams.value` doc comment); devnet `e2e_frontend_smoke` bought cover on 11 bins | @meshsdk/core 2.0.1 |
| Pyth on Cardano | **UNVERIFIED**: not read in this session; tier 1 uses the TESTNET FIXTURE feed (D-28) | |

## Tier 2: protocol fee, staking, launch, DAO treasury (13 Dec 2026)

| Claim | Source | Version |
|---|---|---|
| `withdrawal.plutus({ amount, script, redeemer })`, `certificate.stakeRegistration({ stake, witness })`, `certificate.stakeDelegation({ stake, pool, witness })` | `off-chain/node_modules/@meshsdk/transaction/dist/index.d.ts` (`WithdrawalBuilders`, `CertificateBuilders`) | @meshsdk/core 2.0.1 |
| `serializeRewardAddress(hash, isScript, networkId)`; `scriptAddress(hash, stakeHash, isScriptStake)` | `@meshsdk/core` and `@meshsdk/common` type declarations | @meshsdk/core 2.0.1 |
| `fetchAccountInfo(reward address).rewards` is the provider's withdrawable amount (Yaci maps `withdrawable_amount`) | `@meshsdk/provider` YaciProvider source | @meshsdk/core 2.0.1 |
| `spend.plutus({ ..., datum: "none" })` spends a script output with no datum (the treasury's fee outputs) | `@meshsdk/transaction/dist/index.d.ts`, `SpendDatumInput` (line 1466) | @meshsdk/core 2.0.1 |
| The four pool reference scripts in one transaction are 16,863 bytes, over the 16,384 limit, so the stake script has its own transaction | measured: Mesh build error on devnet | @meshsdk/core 2.0.1 |
| Library linear vesting: `lockParts`, `requiredRemainder`, `vestingScript`; beneficiary claims what has vested, the locker recovers after `recoveryTime` | `@contracts-library/meshjs/dist/vesting/vesting.d.ts` | @contracts-library/meshjs 0.2.0 |
| Library DAO: stake, proposal and vote validators ship precompiled (`dao/blueprint.ts`), each parameterised by `{ stakeTokenPolicy, stakeTokenName, settingsPolicy, settingsTokenName }`; their settings are a library Settings instance whose `current` is `DaoSettings` | `@contracts-library/meshjs/src/dao/{blueprint,types,datum}.ts`; `lib/contracts_library/dao/utils.ak` `get_dao_settings` | meshjs 0.2.0, aiken lib v0.1.0 |
| Library DAO rules used: create needs stake >= `create` and sets `start_time` to the tx's upper bound, with cosigning stake = the creator's stake; accept needs cosigning stake >= `accept` before the draft ends; vote needs status Voting, stake >= `vote`, no lock on the proposal already, upper bound <= voting end; end-voting after voting end; tally before tally end; `EndProposal { winner }` after tally end, the winner a strict maximum >= `execute`, and its withdrawal present | `lib/contracts_library/dao/proposal/{mint,spend}.ak`, `dao/stake/spend.ak`, `dao/vote/mint.ak` | aiken lib v0.1.0 |
| `am_i_the_winner(proposal_policy, own_hash, tx)`: exactly one input at the proposal script holding a proposal NFT, spent with `EndProposal { winner: Some(own_hash) }` | `lib/contracts_library/dao/proposal/effect.ak` | aiken lib v0.1.0 |
| Conway: does a script stake credential need a DRep vote delegation before it can withdraw rewards? | Not read in any document. **Observed on the Yaci devnet only:** `e2e_staking_rewards` withdrew 50,650,798 lovelace from the `stake` script credential with no vote delegation (13 Dec 2026). **UNVERIFIED on preprod**; the operator can delegate the vote if needed (K-5) | Yaci DevKit devnet |

## Card gateway fees (13 Dec 2026)

- Automated fetches of https://paystack.com/pricing got HTTP 403 (a bot check). After the user cleared the check in the in-app browser, the page was read on 13 Dec 2026 (Nigeria tab). It states: local card transactions "1.5% + NGN 100 capped at NGN 2,000", with the NGN 100 waived for transactions under NGN 2,500; settlement "the next working day (T+1)". Volume discounts exist, so this is the list price. The checkout pre-fills these terms (in naira; BinTide does not convert naira, which is outside this build).

## Pyth Pro on Cardano (read 13 Dec 2026)

| Claim | Source | Version |
|---|---|---|
| Latest price: `POST https://pyth-lazer.dourolabs.app/v1/latest_price`, bearer token; body `priceFeedIds`, `properties`, `formats: ["solana"]`, `channel`, `jsonBinaryEncoding`; the update is `solana.data` | https://pyth-lazer-0.dourolabs.app/docs/openapi.json ; https://docs.pyth.network/pro/use-prices-on-blockchain | read 13 Dec 2026 |
| ADA/USD is feed 16, exponent -8, fastest channel `fixed_rate@200ms` | https://history.pyth-lazer.dourolabs.app/history/v1/symbols?query=ADA | read 13 Dec 2026 |
| Update layout: magic `b9011a82`, signature (64), key (32), u16 LE length, payload; payload magic `75d3c793`, u64 time (us), channel, feed count, feed id (u32), property count, then properties by id (0 price i64, 4 exponent i16). State UTxO holds "Pyth State", datum field 4 is the withdraw script, whose redeemer is the list of updates | `pyth-network/pyth-lazer-cardano`: `lib/pyth/message.ak`, `lib/pyth.ak` | commit 217b591 |
| Preprod Pyth policy `c7d51d897fdfceb7682f4a1a9ef428a027ec0582cadee158429f7e45` | `pyth-network/pyth-crosschain` `contract_manager/src/store/contracts/CardanoLazerContracts.json` | commit 2c820b6 |
| On preprod the state UTxO carries the withdraw script `b13fcd25149dd1caacd53525f4e650aefa8dcd3ead7a8cef6c6b7ae7` (PlutusV3, 2745 bytes) as its reference script | queried through Demeter | 13 Dec 2026 |
| The project's key is refused ADA/USD: `403 Not entitled: feed 16` | the REST call above | 13 Dec 2026 |
| Whether Pyth's withdraw script credential is registered (needed for the withdrawal) | not checked | **UNVERIFIED** |

## MCP SDK (13 Dec 2026)

- `@modelcontextprotocol/sdk` 1.32.2 (installed package): the API's MCP endpoint. `Server.setRequestHandler` in `dist/esm/server/index.d.ts`; stateless `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`) in `dist/esm/server/streamableHttp.d.ts`; `enableJsonResponse` in `webStandardStreamableHttp.d.ts`. Checked by `off-chain/src/api/mcp.test.ts` with the SDK's own client.

