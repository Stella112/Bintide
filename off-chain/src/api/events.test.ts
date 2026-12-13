import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { type PoolSnapshot } from "../bintide/sdk.js";
import { diff, EventHub, sign , textFrame } from "./events.js";

const snap = (over: Partial<PoolSnapshot> = {}): PoolSnapshot => ({
  poolId: "p",
  activeIndex: 0,
  bins: [
    { index: 0, base: 20n, quote: 0n, txHash: "a" },
    { index: 1, base: 20n, quote: 0n, txHash: "a" },
  ],
  policies: [],
  ...over,
});

describe("event diff", () => {
  it("nothing changed, nothing emitted", () => {
    expect(diff(snap(), snap())).toEqual([]);
  });

  it("a swap across two bins is one fill event", () => {
    const after = snap({
      activeIndex: 1,
      bins: [
        { index: 0, base: 0n, quote: 8n, txHash: "b" },
        { index: 1, base: 10n, quote: 4n, txHash: "b" },
      ],
    });
    expect(diff(snap(), after)).toEqual([
      { type: "fill", poolId: "p", txHash: "b", activeIndex: 1, bins: [{ index: 0, base: "0", quote: "8" }, { index: 1, base: "10", quote: "4" }] },
    ]);
  });

  it("a deposit and a new bin are bin changes, one per transaction", () => {
    const after = snap({
      bins: [
        { index: 0, base: 30n, quote: 0n, txHash: "c" },
        { index: 1, base: 20n, quote: 0n, txHash: "a" },
        { index: 2, base: 5n, quote: 0n, txHash: "d" },
      ],
    });
    expect(diff(snap(), after).map((e) => [e.type, "txHash" in e ? e.txHash : ""])).toEqual([
      ["bin-change", "c"],
      ["bin-change", "d"],
    ]);
  });

  it("observation updates and the cover lifecycle", () => {
    const before = snap({ observation: { lastUpdate: 1n, txHash: "o1" }, policies: [{ name: "50x", state: "active", owner: "k", cap: 5n }] });
    const held = snap({ observation: { lastUpdate: 2n, txHash: "o2" }, policies: [{ name: "50x", state: "held", owner: "k", cap: 5n }, { name: "50y", state: "active", owner: "k", cap: 7n }] });
    expect(diff(before, held).map((e) => e.type)).toEqual(["observation", "cover-held", "cover-bought"]);
    expect(diff(held, snap({ observation: { lastUpdate: 2n, txHash: "o2" } })).map((e) => e.type)).toEqual(["cover-closed", "cover-closed"]);
  });
});

describe("webhooks", () => {
  it("the signature is HMAC-SHA256 of the raw body, hex", () => {
    expect(sign("s", "{}")).toBe(createHmac("sha256", "s").update("{}").digest("hex"));
  });

  it("are off unless enabled, and accept only http(s) URLs", () => {
    const off = new EventHub({} as never, 60_000, false);
    expect(() => off.register("https://example.org/hook")).toThrow(/off/);
    const on = new EventHub({ discoverPools: async () => [] } as never, 60_000, true);
    expect(() => on.register("file:///etc/passwd")).toThrow(/http/);
    const r = on.register("https://example.org/hook");
    expect(r.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(on.unregister(r.id)).toBe(true);
    expect(on.unregister(r.id)).toBe(false);
  });
});

describe("websocket frames", () => {
  it("frames short and medium text as a server does", () => {
    expect([...textFrame("hi")]).toEqual([0x81, 2, 104, 105]);
    expect([...textFrame("a".repeat(300)).subarray(0, 4)]).toEqual([0x81, 126, 1, 44]);
  });
});
