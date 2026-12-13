import { describe, expect, it } from "vitest";

import { parsePythUpdate } from "./pyth.js";

// TESTNET FIXTURE: the same payload pyth.ak's tests parse (zero signature).
const payload = "75d3c79300ca9a3b00000000030110000000020040a5ae020000000004f8ff";
const message = "b9011a82" + "00".repeat(96) + "1f00" + payload;

describe("Pyth update (D-54)", () => {
  it("reads the price the contract reads", () => {
    expect(parsePythUpdate(message, 16)).toEqual({ basePrice: 1_000_000_000_000n, quotePrice: 2_222_222_222_222n, timestamp: 1_000_000n });
  });

  it("refuses another feed or a truncated update", () => {
    expect(() => parsePythUpdate(message, 1)).toThrow(/another feed/);
    expect(() => parsePythUpdate(message.slice(0, -2), 16)).toThrow();
  });
});
