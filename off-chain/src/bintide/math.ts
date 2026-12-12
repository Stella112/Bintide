// BinTide pool maths, mirroring the on-chain checks in docs/DESIGN.md exactly.
// Pure and integer-only (bigint): no wallet, no network.

/** The single fixed-point scale: a price is `num / PRICE_SCALE` quote per base. */
export const PRICE_SCALE = 1_000_000_000_000n;
const BPS = 10_000n;

/** Price numerator of the bin at `index` (the on-chain `ladder.price`). */
export function ladderPrice(basePriceNum: bigint, stepBps: bigint, index: number): bigint {
  const up = BPS + stepBps;
  if (index >= 0) {
    const i = BigInt(index);
    return (basePriceNum * up ** i) / BPS ** i;
  }
  const i = BigInt(-index);
  return (basePriceNum * BPS ** i) / up ** i;
}

/** The swap fee on `dIn`, rounded up (the pool's favour). */
export function feeOn(dIn: bigint, feeBps: bigint): bigint {
  return (dIn * feeBps + BPS - 1n) / BPS;
}

/** Ceiling division for non-negative bigints. */
function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/**
 * The least amount of the input asset that pays for `dOut` of the output asset
 * at `priceNum`, fee included. Matches the on-chain inequality exactly:
 * BuyBase: dOut * price <= (dIn - fee) * SCALE; SellBase: dOut * SCALE <= (dIn - fee) * price.
 */
export function minInFor(dOut: bigint, priceNum: bigint, feeBps: bigint, buyBase: boolean): bigint {
  if (dOut === 0n) return 0n;
  const net = buyBase ? ceilDiv(dOut * priceNum, PRICE_SCALE) : ceilDiv(dOut * PRICE_SCALE, priceNum);
  // Smallest dIn with dIn - ceil(dIn * f / BPS) >= net. Start from the
  // estimate and step: the fee function is monotone.
  let dIn = ceilDiv(net * BPS, BPS - feeBps);
  while (dIn > 0n && dIn - 1n - feeOn(dIn - 1n, feeBps) >= net) dIn -= 1n;
  while (dIn - feeOn(dIn, feeBps) < net) dIn += 1n;
  return dIn;
}

/** The most output a payment of `dIn` buys at `priceNum` (rounded down). */
export function maxOutFor(dIn: bigint, priceNum: bigint, feeBps: bigint, buyBase: boolean): bigint {
  const net = dIn - feeOn(dIn, feeBps);
  if (net <= 0n) return 0n;
  return buyBase ? (net * PRICE_SCALE) / priceNum : (net * priceNum) / PRICE_SCALE;
}

/** Value of reserves at a bin's price, in scaled quote units. */
export function binValue(x: bigint, y: bigint, priceNum: bigint): bigint {
  return x * priceNum + y * PRICE_SCALE;
}

/**
 * Shares a deposit mints, and the bin's new total (on-chain `Deposit`).
 * Returns null when the deposit would be rejected.
 */
export function depositShares(args: {
  totalShares: bigint;
  x0: bigint;
  y0: bigint;
  dx: bigint;
  dy: bigint;
  priceNum: bigint;
  minFirstDeposit: bigint;
  lockedShares: bigint;
}): { minted: bigint; newTotal: bigint } | null {
  const { totalShares, x0, y0, dx, dy, priceNum, minFirstDeposit, lockedShares } = args;
  if (dx < 0n || dy < 0n) return null;
  const dv = binValue(dx, dy, priceNum);
  if (dv <= 0n) return null;
  if (totalShares === 0n) {
    if (dv < minFirstDeposit) return null;
    const s = dv / PRICE_SCALE;
    const minted = s - lockedShares;
    return minted > 0n ? { minted, newTotal: s } : null;
  }
  const v0 = binValue(x0, y0, priceNum);
  if (v0 <= 0n) return null;
  const s = (totalShares * dv) / v0;
  return s > 0n ? { minted: s, newTotal: totalShares + s } : null;
}

/** The most a withdrawal of `shares` may take (on-chain `Withdraw`). */
export function withdrawAmounts(x: bigint, y: bigint, shares: bigint, totalShares: bigint) {
  return { dx: (x * shares) / totalShares, dy: (y * shares) / totalShares };
}

// ------------------------------------------------------------------ bitmap
// Bit `pos` is bit `pos % 8` of byte `pos / 8`, most significant bit first,
// as the on-chain `bitmap` module and the stdlib's `test_bit`.

export function emptyBitmap(bits: number): string {
  return "00".repeat(Math.ceil(bits / 8));
}

export function bitIsSet(hex: string, pos: number): boolean {
  const byte = parseInt(hex.slice((pos >> 3) * 2, (pos >> 3) * 2 + 2), 16);
  return ((byte >> (7 - (pos & 7))) & 1) === 1;
}

export function setBit(hex: string, pos: number): string {
  if (bitIsSet(hex, pos)) throw new Error(`bin bit ${pos} is already set`);
  const i = pos >> 3;
  const byte = parseInt(hex.slice(i * 2, i * 2 + 2), 16) | (0x80 >> (pos & 7));
  return hex.slice(0, i * 2) + byte.toString(16).padStart(2, "0") + hex.slice(i * 2 + 2);
}

// ------------------------------------------------------------- asset names

export const POOL_NFT_NAME = "00";
const INDEX_OFFSET = 32768;

function encodeName(prefix: string, index: number): string {
  return prefix + (index + INDEX_OFFSET).toString(16).padStart(4, "0");
}

export const beaconName = (index: number) => encodeName("01", index);
export const shareName = (index: number) => encodeName("02", index);

/** The bin index of a share or beacon name, or null. */
export function nameIndex(nameHex: string, prefix: "01" | "02"): number | null {
  if (nameHex.length !== 6 || !nameHex.startsWith(prefix)) return null;
  return parseInt(nameHex.slice(2), 16) - INDEX_OFFSET;
}
