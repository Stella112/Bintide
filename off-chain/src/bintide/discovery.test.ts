import { describe, expect, it } from "vitest";

import { pairName } from "./discovery.js";

const ADA = { policy: "", name: "" };
const TUSD = { policy: "a0".repeat(28), name: "74555344" };

describe("pair beacon (D-50)", () => {
  it("names a pair as the validator does, and order matters", () => {
    expect(pairName(ADA, TUSD)).toMatch(/^[0-9a-f]{64}$/);
    expect(pairName(ADA, TUSD)).not.toBe(pairName(TUSD, ADA));
    // The same constant is asserted on chain (discovery.ak, pair_name_matches_the_sdk).
    expect(pairName(ADA, TUSD)).toBe("be2294297f5b4cdce6e1a8e9b4d68fab0b62d6db7ee9e44ef1163aa7941b2f72");
  });
});
