// The checkout's depth floor on chain (D-51): a zero withdrawal from the
// `depth_guard` script makes the whole transaction fail unless the pool's
// price observation is recent and shows at least the depth asked for.

import {
  applyParamsToScript, builtinByteString, certificate, integer, mConStr0, referenceInput, resolveScriptHash, withdrawal,
  type UTxO,
} from "@meshsdk/core";

import { bundledBlueprint, findValidator, LANGUAGE_VERSION } from "../contract.js";

/** The widest validity range the guard accepts, in ms. */
export const GUARD_WINDOW_MS = 300_000;

export function depthGuardScript(observationHash: string): { code: string; hash: string } {
  if (bundledBlueprint === null) throw new Error("No blueprint bundled: run the on-chain build, then the off-chain build.");
  const code = applyParamsToScript(
    findValidator(bundledBlueprint, "depth_guard.withdraw"),
    [builtinByteString(observationHash), integer(GUARD_WINDOW_MS)],
    "JSON",
  );
  return { code, hash: resolveScriptHash(code, LANGUAGE_VERSION) };
}

/** Register the guard's stake credential, once per pool (anyone may). */
export function depthGuardRegistration(observationHash: string) {
  const s = depthGuardScript(observationHash);
  return certificate.stakeRegistration({
    stake: { type: "SCRIPT", value: s.hash },
    witness: { plutus: { code: s.code, version: LANGUAGE_VERSION }, redeemer: { data: mConStr0([]) } },
  });
}

/** What a transaction adds to be refused below the floor. */
export function depthGuardParts(args: {
  observationHash: string;
  observation: UTxO;
  poolId: string;
  minAskNear: bigint;
  minBidNear: bigint;
  maxAgeMs: number;
}) {
  const s = depthGuardScript(args.observationHash);
  return [
    referenceInput({ utxo: args.observation, label: "observation" }),
    withdrawal.plutus({
      amount: 0n,
      script: { code: s.code, version: LANGUAGE_VERSION },
      redeemer: { data: mConStr0([args.poolId, args.minAskNear, args.minBidNear, BigInt(args.maxAgeMs)]) },
    }),
  ];
}
