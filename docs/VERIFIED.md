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

## UNVERIFIED

- Pyth on Cardano: interface, the pyth-lazer-cardano library, and behaviour on devnet or preprod. Neither hackathon page mentions Pyth.
- ContractsLibrary module names beyond Settings, its licence, and its order-book swap design.
- Reference projects (Sundae v4, Charli3 dendrite banded pools, Aegis, MuesliSwap concentrated pools): structure and deployment status.
- Cardano protocol limits (16,384-byte transaction size, execution unit limits) on the current preprod and devnet parameters.
