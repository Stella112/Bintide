import { IFetcher, ISubmitter, UTxO } from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic pieces shared by the BinTide pool (./bintide/pool.ts)
// and the contracts-library Settings bindings (./settings.ts). No Node-only
// dependencies, so it is safe in a browser bundle. The on-chain blueprint is
// bundled at build time from ../blueprint/plutus.json
// (scripts/bundle-blueprint.mjs), so consumers never supply validators.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/**
 * The Settings instance the pool is gated by: the settings NFT (policy id +
 * hex token name) and the address of the UTxO holding it. See
 * `settingsRefFor` in ./settings.ts.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

// Aiken prefixes validator titles with their module name, e.g.
// "pool.pool_policy.mint". Match on the "<validator>.<purpose>" suffix.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * Where the contracts read the chain and send transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both. Give a MeshWallet
 * the same provider object: its UTxO reads are cached for 10 s, and a submit
 * clears that cache.
 */
export type ChainAccess = IFetcher & ISubmitter;

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}
