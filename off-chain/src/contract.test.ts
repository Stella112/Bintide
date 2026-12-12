import { describe, expect, it } from "vitest";

import { bundledBlueprint, findValidator, hasBundledBlueprint, type SettingsRef } from "./contract.js";
import { poolScripts } from "./bintide/pool.js";
import { settingsRefFor } from "./settings.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run once the on-chain component has
// been built. Script derivation is pure: no wallet or network.
const bundled = hasBundledBlueprint();

const SEED = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: { ...SEED, outputIndex },
      authKeyHash: "00000000000000000000000000000000000000000000000000000000",
      applyDelay: 0,
    },
    0,
  );
}

describe("BinTide scripts", () => {
  it.runIf(bundled)("bundles the three BinTide validators", () => {
    for (const v of ["pool_policy.mint", "pool_spend.spend", "swap.withdraw"]) {
      expect(findValidator(bundledBlueprint!, v).length).toBeGreaterThan(0);
    }
  });

  it.runIf(bundled)("derives 28-byte hashes for the pool id and both scripts", () => {
    const s = poolScripts(SEED, settingsRef(0));
    for (const h of [s.poolId, s.spendHash, s.swapHash]) expect(h).toMatch(/^[0-9a-f]{56}$/);
    expect(new Set([s.poolId, s.spendHash, s.swapHash]).size).toBe(3);
  });

  it.runIf(bundled)("binds the pool to its seed and to the Settings instance", () => {
    const a = poolScripts(SEED, settingsRef(0));
    const otherSeed = poolScripts({ ...SEED, outputIndex: 1 }, settingsRef(0));
    const otherSettings = poolScripts(SEED, settingsRef(1));
    // A new seed is a new pool.
    expect(otherSeed.poolId).not.toBe(a.poolId);
    // The Settings instance is a parameter of the spend and swap scripts, not of the policy.
    expect(otherSettings.poolId).toBe(a.poolId);
    expect(otherSettings.spendHash).not.toBe(a.spendHash);
    expect(otherSettings.swapHash).not.toBe(a.swapHash);
  });
});
